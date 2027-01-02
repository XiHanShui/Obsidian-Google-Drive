import { Platform, type App } from 'obsidian';
import type { GoogleDriveClient } from '../drive/client';
import type { SyncStore } from '../state/sync-store';
import type { PluginSettings, RemoteNode, SyncState } from '../types';
import { md5 } from '../utils/md5';
import { BOOTSTRAP_SNAPSHOT_NAME, isConfigPath, normalizeVaultPath, syncFilter } from '../utils/path';

const MAGIC_0 = 0x47; // 'G'
const MAGIC_1 = 0x44; // 'D'
const MAGIC_2 = 0x42; // 'B'
const MAGIC_3 = 0x53; // 'S'
const ARCHIVE_VERSION = 1;
const HEADER_BYTES = 9; // 4 magic + 1 version + 4 uint32BE manifest length
const STREAM_CHUNK_BYTES = 256 * 1024;
const MD5_HEX_RE = /^[a-f0-9]{32}$/i;

export const BOOTSTRAP_MAX_FILE_BYTES = 2 * 1024 * 1024;
export const BOOTSTRAP_MAX_TOTAL_BYTES = 64 * 1024 * 1024;
export const BOOTSTRAP_MAX_TOTAL_BYTES_MOBILE = 16 * 1024 * 1024;
export const BOOTSTRAP_MAX_MANIFEST_BYTES = 8 * 1024 * 1024;
export const BOOTSTRAP_MAX_DECOMPRESSED_BYTES =
	BOOTSTRAP_MAX_TOTAL_BYTES + BOOTSTRAP_MAX_MANIFEST_BYTES + 1024;
export const BOOTSTRAP_COOLDOWN_MS = 24 * 60 * 60 * 1000;
export const BOOTSTRAP_CHANGE_THRESHOLD = 50;

export function getBootstrapMaxTotalBytes(): number {
	return Platform?.isDesktopApp ? BOOTSTRAP_MAX_TOTAL_BYTES : BOOTSTRAP_MAX_TOTAL_BYTES_MOBILE;
}

export interface BootstrapManifestEntry {
	path: string;
	id: string;
	parentId: string;
	md5: string;
	size: number;
	modifiedTime: string;
	offset: number;
}

export interface BootstrapManifest {
	version: 1;
	rootFolderId: string;
	changesPageToken: string;
	createdAt: number;
	entries: BootstrapManifestEntry[];
}

export interface BootstrapFileInput {
	path: string;
	id: string;
	parentId: string;
	md5: string;
	modifiedTime: string;
	content: ArrayBuffer;
}

export interface EncodeBootstrapOptions {
	rootFolderId: string;
	changesPageToken: string;
	createdAt?: number;
	files: readonly BootstrapFileInput[];
	maxFileBytes?: number;
	maxTotalBytes?: number;
}

export interface EncodedBootstrapSnapshot {
	archive: ArrayBuffer;
	manifest: BootstrapManifest;
	includedCount: number;
	skippedCount: number;
	rawBytes: number;
	compressedBytes: number;
}

export interface DecodedBootstrapSnapshot {
	manifest: BootstrapManifest;
	payloadStart: number;
	raw: Uint8Array;
	entriesByPath: Map<string, BootstrapManifestEntry>;
	entriesById: Map<string, BootstrapManifestEntry>;
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder('utf-8', { fatal: true });

export function isBootstrapCompressionSupported(): boolean {
	return (
		typeof CompressionStream === 'function' &&
		typeof DecompressionStream === 'function'
	);
}

async function runGzipChunks(
	inputs: readonly Uint8Array[],
	stream: CompressionStream | DecompressionStream,
	maxOutputBytes?: number,
): Promise<Uint8Array> {
	const writer = stream.writable.getWriter();
	const reader = stream.readable.getReader();

	const writePromise = (async () => {
		for (const input of inputs) {
			for (let offset = 0; offset < input.byteLength; offset += STREAM_CHUNK_BYTES) {
				const end = Math.min(offset + STREAM_CHUNK_BYTES, input.byteLength);
				await writer.write(input.subarray(offset, end) as unknown as BufferSource);
			}
		}
		await writer.close();
	})();

	const chunks: Uint8Array[] = [];
	let total = 0;
	let readError: unknown;
	try {
		for (;;) {
			const { value, done } = await reader.read();
			if (done) break;
			if (!value || value.byteLength === 0) continue;
			total += value.byteLength;
			if (maxOutputBytes !== undefined && total > maxOutputBytes) {
				await reader.cancel().catch(() => {});
				throw new Error('Bootstrap snapshot exceeds maximum unpacked size.');
			}
			chunks.push(value);
		}
	} catch (err) {
		readError = err;
	}

	if (readError) {
		await writePromise.catch(() => {});
		throw readError instanceof Error ? readError : new Error('Bootstrap snapshot stream failed.');
	}
	await writePromise;

	const output = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		output.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return output;
}

export async function encodeBootstrapSnapshot(
	options: EncodeBootstrapOptions,
): Promise<EncodedBootstrapSnapshot> {
	if (!isBootstrapCompressionSupported()) {
		throw new Error('Bootstrap snapshot compression is unsupported in this runtime.');
	}
	if (!options.rootFolderId) {
		throw new Error('Missing rootFolderId for bootstrap snapshot.');
	}

	const maxFileBytes = options.maxFileBytes ?? BOOTSTRAP_MAX_FILE_BYTES;
	const maxTotalBytes = options.maxTotalBytes ?? getBootstrapMaxTotalBytes();
	const sorted = [...options.files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

	const entries: BootstrapManifestEntry[] = [];
	const blobs: Uint8Array[] = [];
	const seenPaths = new Set<string>();
	let totalPayloadBytes = 0;
	let skippedCount = 0;

	for (const file of sorted) {
		const path = normalizeVaultPath(file.path);
		const size = file.content.byteLength;
		if (
			!path ||
			!file.id ||
			seenPaths.has(path) ||
			size > maxFileBytes ||
			totalPayloadBytes + size > maxTotalBytes ||
			!MD5_HEX_RE.test(file.md5) ||
			md5(file.content) !== file.md5
		) {
			skippedCount++;
			continue;
		}
		seenPaths.add(path);
		entries.push({
			path,
			id: file.id,
			parentId: file.parentId,
			md5: file.md5,
			size,
			modifiedTime: file.modifiedTime,
			offset: totalPayloadBytes,
		});
		blobs.push(new Uint8Array(file.content));
		totalPayloadBytes += size;
	}

	const manifest: BootstrapManifest = {
		version: ARCHIVE_VERSION,
		rootFolderId: options.rootFolderId,
		changesPageToken: options.changesPageToken,
		createdAt: options.createdAt ?? Date.now(),
		entries,
	};
	const manifestBytes = textEncoder.encode(JSON.stringify(manifest));
	if (manifestBytes.byteLength > BOOTSTRAP_MAX_MANIFEST_BYTES) {
		throw new Error('Bootstrap snapshot manifest exceeds maximum size.');
	}

	// 分段流式写入 gzip 压缩流，避免再额外分配一整块连续的 64 MiB 原始缓冲区。
	const header = new Uint8Array(HEADER_BYTES);
	header[0] = MAGIC_0;
	header[1] = MAGIC_1;
	header[2] = MAGIC_2;
	header[3] = MAGIC_3;
	header[4] = ARCHIVE_VERSION;
	new DataView(header.buffer).setUint32(5, manifestBytes.byteLength, false);

	const rawBytes = HEADER_BYTES + manifestBytes.byteLength + totalPayloadBytes;
	const compressed = await runGzipChunks([header, manifestBytes, ...blobs], new CompressionStream('gzip'));
	const archive = compressed.buffer.slice(
		compressed.byteOffset,
		compressed.byteOffset + compressed.byteLength,
	) as ArrayBuffer;

	return {
		archive,
		manifest,
		includedCount: entries.length,
		skippedCount,
		rawBytes,
		compressedBytes: archive.byteLength,
	};
}

export async function decodeBootstrapSnapshot(
	compressed: ArrayBuffer,
	expectedRootFolderId?: string,
	maxTotalBytes = getBootstrapMaxTotalBytes(),
): Promise<DecodedBootstrapSnapshot> {
	if (!isBootstrapCompressionSupported()) {
		throw new Error('Bootstrap snapshot decompression is unsupported in this runtime.');
	}
	const maxDecompressedBytes = maxTotalBytes + BOOTSTRAP_MAX_MANIFEST_BYTES + 1024;
	const raw = await runGzipChunks(
		[new Uint8Array(compressed)],
		new DecompressionStream('gzip'),
		maxDecompressedBytes,
	);

	if (raw.byteLength < HEADER_BYTES) {
		throw new Error('Invalid bootstrap snapshot header.');
	}
	if (
		raw[0] !== MAGIC_0 ||
		raw[1] !== MAGIC_1 ||
		raw[2] !== MAGIC_2 ||
		raw[3] !== MAGIC_3
	) {
		throw new Error('Invalid bootstrap snapshot magic header.');
	}
	if (raw[4] !== ARCHIVE_VERSION) {
		throw new Error('Unsupported bootstrap snapshot version.');
	}

	const manifestLen = new DataView(raw.buffer, raw.byteOffset, raw.byteLength).getUint32(5, false);
	if (
		manifestLen === 0 ||
		manifestLen > BOOTSTRAP_MAX_MANIFEST_BYTES ||
		HEADER_BYTES + manifestLen > raw.byteLength
	) {
		throw new Error('Invalid bootstrap snapshot manifest length.');
	}

	const manifestText = textDecoder.decode(raw.subarray(HEADER_BYTES, HEADER_BYTES + manifestLen));
	const parsed = JSON.parse(manifestText) as Partial<BootstrapManifest>;
	if (
		!parsed ||
		typeof parsed !== 'object' ||
		Array.isArray(parsed) ||
		parsed.version !== ARCHIVE_VERSION ||
		typeof parsed.rootFolderId !== 'string' ||
		!parsed.rootFolderId ||
		typeof parsed.changesPageToken !== 'string' ||
		typeof parsed.createdAt !== 'number' ||
		!Number.isFinite(parsed.createdAt) ||
		!Array.isArray(parsed.entries)
	) {
		throw new Error('Invalid bootstrap snapshot manifest.');
	}
	if (expectedRootFolderId && parsed.rootFolderId !== expectedRootFolderId) {
		throw new Error('Bootstrap snapshot root folder mismatch.');
	}

	const payloadStart = HEADER_BYTES + manifestLen;
	const entriesByPath = new Map<string, BootstrapManifestEntry>();
	const entriesById = new Map<string, BootstrapManifestEntry>();
	let expectedOffset = 0;

	for (const rawEntry of parsed.entries) {
		if (!rawEntry || typeof rawEntry !== 'object' || Array.isArray(rawEntry)) {
			throw new Error('Invalid bootstrap snapshot entry.');
		}
		const { path, id, parentId, md5: hash, size, modifiedTime, offset } = rawEntry;
		if (
			typeof path !== 'string' ||
			!path ||
			normalizeVaultPath(path) !== path ||
			entriesByPath.has(path) ||
			typeof id !== 'string' ||
			!id ||
			entriesById.has(id) ||
			typeof parentId !== 'string' ||
			typeof hash !== 'string' ||
			!MD5_HEX_RE.test(hash) ||
			typeof size !== 'number' ||
			!Number.isInteger(size) ||
			size < 0 ||
			size > BOOTSTRAP_MAX_FILE_BYTES ||
			typeof modifiedTime !== 'string' ||
			typeof offset !== 'number' ||
			!Number.isInteger(offset) ||
			offset !== expectedOffset
		) {
			throw new Error('Invalid bootstrap snapshot entry metadata.');
		}
		expectedOffset += size;
		if (expectedOffset > maxTotalBytes || payloadStart + expectedOffset > raw.byteLength) {
			throw new Error('Bootstrap snapshot payload truncated or oversized.');
		}
		const slice = raw.subarray(payloadStart + offset, payloadStart + offset + size);
		if (md5(slice) !== hash) {
			throw new Error('Bootstrap snapshot checksum mismatch: ' + path);
		}
		const entry: BootstrapManifestEntry = {
			path,
			id,
			parentId,
			md5: hash,
			size,
			modifiedTime,
			offset,
		};
		entriesByPath.set(path, entry);
		entriesById.set(id, entry);
	}

	if (payloadStart + expectedOffset !== raw.byteLength) {
		throw new Error('Bootstrap snapshot payload length mismatch.');
	}

	return {
		manifest: {
			version: ARCHIVE_VERSION,
			rootFolderId: parsed.rootFolderId,
			changesPageToken: parsed.changesPageToken,
			createdAt: parsed.createdAt,
			entries: [...entriesByPath.values()],
		},
		payloadStart,
		raw,
		entriesByPath,
		entriesById,
	};
}

export function extractBootstrapEntry(
	decoded: DecodedBootstrapSnapshot,
	entry: BootstrapManifestEntry,
): ArrayBuffer {
	const start = decoded.payloadStart + entry.offset;
	const end = start + entry.size;
	if (start < decoded.payloadStart || end > decoded.raw.byteLength) {
		throw new Error('Bootstrap snapshot entry out of bounds: ' + entry.path);
	}
	const copy = new Uint8Array(entry.size);
	copy.set(decoded.raw.subarray(start, end));
	const content = copy.buffer;
	if (content.byteLength !== entry.size || md5(content) !== entry.md5) {
		throw new Error('Bootstrap snapshot checksum mismatch: ' + entry.path);
	}
	return content;
}

export function findBootstrapSnapshotNode(state: SyncState): RemoteNode | undefined {
	if (!state.rootFolderId) return undefined;
	const trackedId = state.bootstrapSnapshot?.fileId;
	if (trackedId) {
		const tracked = state.remoteNodes[trackedId];
		if (
			tracked &&
			!tracked.trashed &&
			tracked.type === 'file' &&
			tracked.parentId === state.rootFolderId &&
			tracked.name === BOOTSTRAP_SNAPSHOT_NAME
		) {
			return tracked;
		}
	}
	let newest: RemoteNode | undefined;
	for (const id in state.remoteNodes) {
		const node = state.remoteNodes[id];
		if (
			!node ||
			node.trashed ||
			node.type !== 'file' ||
			node.parentId !== state.rootFolderId ||
			node.name !== BOOTSTRAP_SNAPSHOT_NAME
		) {
			continue;
		}
		if (!newest || node.modifiedTime > newest.modifiedTime) newest = node;
	}
	return newest;
}

export function shouldPublishBootstrapSnapshot(
	state: SyncState,
	now: number,
	options: boolean | { force?: boolean; hadVaultChanges?: boolean } = false,
): boolean {
	if (!state.rootFolderId || state.pendingMerge) return false;
	const force = typeof options === 'boolean' ? options : Boolean(options.force);
	const hadVaultChanges = typeof options === 'boolean' ? false : Boolean(options.hadVaultChanges);
	if (force) return true;
	const meta = state.bootstrapSnapshot;
	const existingNode = findBootstrapSnapshotNode(state);
	// 无快照元数据时不在 0 变更的空闲轮询上触发全量打包，须有真实库变更或手动更新。
	if (!meta || !existingNode) return hadVaultChanges;
	if (meta.changesCount >= BOOTSTRAP_CHANGE_THRESHOLD) return true;
	if (now - meta.createdAt >= BOOTSTRAP_COOLDOWN_MS && meta.changesCount > 0) {
		return true;
	}
	return false;
}

export interface PublishBootstrapOptions {
	app: App;
	pluginId: string;
	drive: GoogleDriveClient;
	store: SyncStore;
	settings: PluginSettings;
	state: SyncState;
	check: () => void;
	force?: boolean;
	hadVaultChanges?: boolean;
	now?: number;
}

export interface PublishBootstrapResult {
	updated: boolean;
	reason?: 'unsupported' | 'cooldown' | 'empty';
	includedCount?: number;
	compressedBytes?: number;
}

export async function publishBootstrapSnapshot(
	options: PublishBootstrapOptions,
): Promise<PublishBootstrapResult> {
	const { app, pluginId, drive, store, settings, state, check, force = false, hadVaultChanges = false } = options;
	const now = options.now ?? Date.now();
	if (!isBootstrapCompressionSupported()) {
		store.log('warn', 'Bootstrap snapshot skipped: gzip compression is not supported in this runtime.');
		return { updated: false, reason: 'unsupported' };
	}
	if (!shouldPublishBootstrapSnapshot(state, now, { force, hadVaultChanges })) {
		return { updated: false, reason: 'cooldown' };
	}

	const { vault } = app;
	const { configDir, adapter } = vault;
	const filter = syncFilter(configDir, pluginId, settings);
	const maxTotalBytes = getBootstrapMaxTotalBytes();
	const files: BootstrapFileInput[] = [];
	let totalBytes = 0;

	const sortedEntries = Object.values(state.base).sort((a, b) =>
		a.path < b.path ? -1 : a.path > b.path ? 1 : 0,
	);
	for (const entry of sortedEntries) {
		check();
		if (
			entry.type !== 'file' ||
			!entry.md5 ||
			entry.localSize > BOOTSTRAP_MAX_FILE_BYTES ||
			isConfigPath(entry.path, configDir) ||
			!filter(entry.path, 'file')
		) {
			continue;
		}
		if (totalBytes + entry.localSize > maxTotalBytes) continue;
		const remote = state.remoteNodes[entry.id];
		if (
			!remote ||
			remote.trashed ||
			remote.type !== 'file' ||
			remote.md5 !== entry.md5 ||
			remote.parentId !== entry.parentId
		) {
			continue;
		}

		let content: ArrayBuffer;
		try {
			const file = vault.getFileByPath(entry.path);
			content = file
				? await vault.readBinary(file)
				: await adapter.readBinary(entry.path);
		} catch {
			continue;
		}
		check();
		if (
			content.byteLength !== entry.localSize ||
			content.byteLength > BOOTSTRAP_MAX_FILE_BYTES ||
			totalBytes + content.byteLength > maxTotalBytes ||
			md5(content) !== entry.md5
		) {
			continue;
		}
		files.push({
			path: entry.path,
			id: entry.id,
			parentId: entry.parentId,
			md5: entry.md5,
			modifiedTime: entry.remoteModifiedTime,
			content,
		});
		totalBytes += content.byteLength;
	}

	if (!files.length) {
		return { updated: false, reason: 'empty' };
	}

	check();
	const encoded = await encodeBootstrapSnapshot({
		rootFolderId: state.rootFolderId,
		changesPageToken: state.changesPageToken,
		createdAt: now,
		files,
		maxTotalBytes,
	});
	check();

	let existingId = findBootstrapSnapshotNode(state)?.id ?? state.bootstrapSnapshot?.fileId;
	if (!existingId && typeof drive.findChildByName === 'function') {
		const remoteSnapshot = await drive.findChildByName(state.rootFolderId, BOOTSTRAP_SNAPSHOT_NAME);
		check();
		existingId = remoteSnapshot?.id;
	}
	let node: RemoteNode;
	if (existingId) {
		try {
			const updated = await drive.updateFile(existingId, encoded.archive, 'application/gzip', now);
			node = updated.trashed
				? await drive.uploadFile(BOOTSTRAP_SNAPSHOT_NAME, state.rootFolderId, encoded.archive, 'application/gzip', now)
				: updated;
		} catch (err) {
			if (err && typeof err === 'object' && 'status' in err && (err as { status?: unknown }).status === 404) {
				node = await drive.uploadFile(
					BOOTSTRAP_SNAPSHOT_NAME,
					state.rootFolderId,
					encoded.archive,
					'application/gzip',
					now,
				);
			} else {
				throw err;
			}
		}
	} else {
		node = await drive.uploadFile(
			BOOTSTRAP_SNAPSHOT_NAME,
			state.rootFolderId,
			encoded.archive,
			'application/gzip',
			now,
		);
	}
	check();

	state.remoteNodes[node.id] = node;
	state.bootstrapSnapshot = {
		fileId: node.id,
		createdAt: now,
		changesCount: 0,
		changesPageToken: state.changesPageToken,
	};
	await store.commit(state, check);
	store.log('info', 'Bootstrap snapshot updated.');
	return {
		updated: true,
		includedCount: encoded.includedCount,
		compressedBytes: encoded.compressedBytes,
	};
}

export async function tryDownloadBootstrapSnapshot(options: {
	drive: GoogleDriveClient;
	store: SyncStore;
	state: SyncState;
	check: () => void;
	signal?: AbortSignal;
}): Promise<{ node: RemoteNode; decoded: DecodedBootstrapSnapshot } | undefined> {
	const { drive, store, state, check, signal } = options;
	if (!isBootstrapCompressionSupported()) {
		store.log('warn', 'Bootstrap snapshot skipped: gzip compression is not supported in this runtime.');
		return undefined;
	}
	const node = findBootstrapSnapshotNode(state);
	if (!node) return undefined;

	try {
		check();
		const compressed = await drive.downloadFile(node.id);
		check();
		if (node.md5 && md5(compressed) !== node.md5) {
			throw new Error('Bootstrap snapshot download checksum mismatch.');
		}
		const decoded = await decodeBootstrapSnapshot(compressed, state.rootFolderId);
		check();
		return { node, decoded };
	} catch (err) {
		if (signal?.aborted) throw err;
		store.log('warn', 'Bootstrap snapshot unavailable or invalid; falling back to per-file download.');
		return undefined;
	}
}
