import { afterEach, describe, expect, it } from 'vitest';
import {
	BOOTSTRAP_COOLDOWN_MS,
	BOOTSTRAP_CHANGE_THRESHOLD,
	BOOTSTRAP_MAX_FILE_BYTES,
	decodeBootstrapSnapshot,
	encodeBootstrapSnapshot,
	extractBootstrapEntry,
	isBootstrapCompressionSupported,
	shouldPublishBootstrapSnapshot,
	type BootstrapFileInput,
} from '../src/sync/bootstrap-snapshot';
import { readSettings } from '../src/state/settings';
import { createEmptySyncState, type SyncState } from '../src/types';
import { md5 } from '../src/utils/md5';
import { BOOTSTRAP_SNAPSHOT_NAME } from '../src/utils/path';

const enc = new TextEncoder();
const dec = new TextDecoder();

function makeFile(path: string, id: string, content: Uint8Array | string, parentId = 'root-1'): BootstrapFileInput {
	const bytes = typeof content === 'string' ? enc.encode(content) : content;
	const buf = bytes.slice().buffer;
	return {
		path,
		id,
		parentId,
		md5: md5(buf),
		modifiedTime: '2026-06-01T12:00:00.000Z',
		content: buf,
	};
}

async function gzipRaw(bytes: Uint8Array): Promise<ArrayBuffer> {
	const cs = new CompressionStream('gzip');
	const writer = cs.writable.getWriter();
	const reader = cs.readable.getReader();
	const writing = writer.write(bytes as unknown as BufferSource).then(() => writer.close());
	const chunks: Uint8Array[] = [];
	let total = 0;
	for (;;) {
		const { value, done } = await reader.read();
		if (done) break;
		chunks.push(value);
		total += value.byteLength;
	}
	await writing;
	const out = new Uint8Array(total);
	let offset = 0;
	for (const c of chunks) {
		out.set(c, offset);
		offset += c.byteLength;
	}
	return out.buffer;
}

async function gunzipRaw(buf: ArrayBuffer): Promise<Uint8Array> {
	const ds = new DecompressionStream('gzip');
	const writer = ds.writable.getWriter();
	const reader = ds.readable.getReader();
	const writing = writer.write(new Uint8Array(buf)).then(() => writer.close());
	const chunks: Uint8Array[] = [];
	let total = 0;
	for (;;) {
		const { value, done } = await reader.read();
		if (done) break;
		chunks.push(value);
		total += value.byteLength;
	}
	await writing;
	const out = new Uint8Array(total);
	let offset = 0;
	for (const c of chunks) {
		out.set(c, offset);
		offset += c.byteLength;
	}
	return out;
}

describe('bootstrap snapshot codec and policy', () => {
	const origCompression = globalThis.CompressionStream;
	const origDecompression = globalThis.DecompressionStream;

	afterEach(() => {
		globalThis.CompressionStream = origCompression;
		globalThis.DecompressionStream = origDecompression;
	});

	it('defaults enableBootstrapSnapshot to false and coerces invalid values safely', () => {
		expect(readSettings(null).settings.enableBootstrapSnapshot).toBe(false);
		expect(readSettings({}).settings.enableBootstrapSnapshot).toBe(false);
		expect(readSettings({ enableBootstrapSnapshot: true }).settings.enableBootstrapSnapshot).toBe(true);
		const invalid = readSettings({ enableBootstrapSnapshot: 'yes' as unknown as boolean });
		expect(invalid.settings.enableBootstrapSnapshot).toBe(false);
		expect(invalid.needsReview).toBe(false);
	});

	it('round-trips text and binary files deterministically with gzip compression and MD5 verification', async () => {
		expect(isBootstrapCompressionSupported()).toBe(true);

		const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 255, 42]);
		const bigText = '# Heading\n'.repeat(500) + '中文笔记内容\n'.repeat(200);
		const files = [
			makeFile('notes/z.md', 'id-z', bigText, 'dir-notes'),
			makeFile('assets/img.png', 'id-img', pngBytes, 'dir-assets'),
			makeFile('a.md', 'id-a', 'hello world', 'root-1'),
		];

		const encoded = await encodeBootstrapSnapshot({
			rootFolderId: 'root-1',
			changesPageToken: 'tok-42',
			createdAt: 1_700_000_000_000,
			files,
		});

		expect(encoded.includedCount).toBe(3);
		expect(encoded.skippedCount).toBe(0);
		expect(encoded.compressedBytes).toBeLessThan(encoded.rawBytes);
		// Entries must be sorted deterministically by path
		expect(encoded.manifest.entries.map((e) => e.path)).toEqual(['a.md', 'assets/img.png', 'notes/z.md']);

		const decoded = await decodeBootstrapSnapshot(encoded.archive, 'root-1');
		expect(decoded.manifest.version).toBe(1);
		expect(decoded.manifest.rootFolderId).toBe('root-1');
		expect(decoded.manifest.changesPageToken).toBe('tok-42');
		expect(decoded.manifest.createdAt).toBe(1_700_000_000_000);
		expect(decoded.manifest.entries).toHaveLength(3);

		const aContent = extractBootstrapEntry(decoded, decoded.entriesByPath.get('a.md')!);
		expect(dec.decode(aContent)).toBe('hello world');

		const imgContent = extractBootstrapEntry(decoded, decoded.entriesByPath.get('assets/img.png')!);
		expect(new Uint8Array(imgContent)).toEqual(pngBytes);

		const zContent = extractBootstrapEntry(decoded, decoded.entriesByPath.get('notes/z.md')!);
		expect(dec.decode(zContent)).toBe(bigText);
	});

	it('rejects truncated gzip, bad magic, unsupported version, wrong rootFolderId, flipped blob bytes, and trailing garbage', async () => {
		const encoded = await encodeBootstrapSnapshot({
			rootFolderId: 'root-1',
			changesPageToken: 'tok-1',
			createdAt: 1_700_000_000_000,
			files: [makeFile('a.md', 'id-a', 'hello world')],
		});

		// 1. Truncated gzip archive
		const truncated = encoded.archive.slice(0, Math.floor(encoded.archive.byteLength / 2));
		await expect(decodeBootstrapSnapshot(truncated, 'root-1')).rejects.toThrow();

		// 2. Wrong rootFolderId
		await expect(decodeBootstrapSnapshot(encoded.archive, 'root-other')).rejects.toThrow(/root/i);

		const raw = await gunzipRaw(encoded.archive);

		// 3. Bad magic header
		const badMagic = raw.slice();
		badMagic[0] = 0x58; // 'X'
		await expect(decodeBootstrapSnapshot(await gzipRaw(badMagic), 'root-1')).rejects.toThrow(/magic|header/i);

		// 4. Unsupported version
		const badVersion = raw.slice();
		badVersion[4] = 2;
		await expect(decodeBootstrapSnapshot(await gzipRaw(badVersion), 'root-1')).rejects.toThrow(/version/i);

		// 5. Flipped byte in file blob (MD5 mismatch)
		const flippedBlob = raw.slice();
		const lastIdx = flippedBlob.byteLength - 1;
		flippedBlob[lastIdx] = (flippedBlob[lastIdx] ?? 0) ^ 0xff;
		await expect(decodeBootstrapSnapshot(await gzipRaw(flippedBlob), 'root-1')).rejects.toThrow(/checksum|md5/i);

		// 6. Trailing garbage byte after last blob
		const withGarbage = new Uint8Array(raw.byteLength + 1);
		withGarbage.set(raw, 0);
		withGarbage[raw.byteLength] = 0x00;
		await expect(decodeBootstrapSnapshot(await gzipRaw(withGarbage), 'root-1')).rejects.toThrow(/length|size|truncat/i);

		// 7. Corrupted manifest JSON
		const badManifest = raw.slice();
		badManifest[10] = 0x21; // corrupt JSON byte right after header
		await expect(decodeBootstrapSnapshot(await gzipRaw(badManifest), 'root-1')).rejects.toThrow();
	});

	it('excludes files exceeding the per-file cap, total unpacked cap, or with mismatched MD5', async () => {
		const oversized = new Uint8Array(BOOTSTRAP_MAX_FILE_BYTES + 1);
		const normal1 = makeFile('keep-1.md', 'id-1', 'x'.repeat(100));
		const normal2 = makeFile('keep-2.md', 'id-2', 'y'.repeat(100));
		const badMd5: BootstrapFileInput = {
			...makeFile('tampered.md', 'id-bad', 'real-content'),
			md5: '0'.repeat(32),
		};

		const encoded = await encodeBootstrapSnapshot({
			rootFolderId: 'root-1',
			changesPageToken: 'tok-1',
			files: [
				makeFile('too-big.bin', 'id-big', oversized),
				normal1,
				badMd5,
				normal2,
			],
			maxTotalBytes: 150,
		});

		expect(encoded.includedCount).toBe(1);
		expect(encoded.skippedCount).toBe(3);
		expect(encoded.manifest.entries.map((e) => e.path)).toEqual(['keep-1.md']);
	});

	it('detects missing Web CompressionStream/DecompressionStream gracefully', async () => {
		const encoded = await encodeBootstrapSnapshot({
			rootFolderId: 'root-1',
			changesPageToken: 'tok-1',
			files: [makeFile('a.md', 'id-a', 'abc')],
		});

		// Simulate runtime without CompressionStream
		globalThis.CompressionStream = undefined as unknown as typeof CompressionStream;
		expect(isBootstrapCompressionSupported()).toBe(false);
		await expect(
			encodeBootstrapSnapshot({
				rootFolderId: 'root-1',
				changesPageToken: 'tok-1',
				files: [makeFile('a.md', 'id-a', 'abc')],
			}),
		).rejects.toThrow(/unsupported|compression/i);

		// Restore CompressionStream, remove DecompressionStream
		globalThis.CompressionStream = origCompression;
		globalThis.DecompressionStream = undefined as unknown as typeof DecompressionStream;
		expect(isBootstrapCompressionSupported()).toBe(false);
		await expect(decodeBootstrapSnapshot(encoded.archive, 'root-1')).rejects.toThrow(/unsupported|compression/i);
	});

	it('enforces low-frequency publish cooldown (24h or >= 50 changes) and skips pendingMerge', () => {
		const now = 1_700_000_000_000;
		const state: SyncState = {
			...createEmptySyncState(),
			rootFolderId: 'root-1',
			changesPageToken: 'tok-1',
			remoteNodes: {
				'snap-1': {
					id: 'snap-1',
					name: BOOTSTRAP_SNAPSHOT_NAME,
					parentId: 'root-1',
					type: 'file',
					md5: 'abcd',
					modifiedTime: '2026-01-01T00:00:00Z',
					size: 100,
					trashed: false,
				},
			},
		};

		// No previous metadata -> should publish
		expect(shouldPublishBootstrapSnapshot(state, now)).toBe(true);

		// Fresh snapshot within cooldown and <50 changes -> skip
		state.bootstrapSnapshot = {
			fileId: 'snap-1',
			createdAt: now - 1000,
			changesCount: 10,
			changesPageToken: 'tok-1',
		};
		expect(shouldPublishBootstrapSnapshot(state, now)).toBe(false);

		// >= 50 changes -> publish
		state.bootstrapSnapshot.changesCount = BOOTSTRAP_CHANGE_THRESHOLD;
		expect(shouldPublishBootstrapSnapshot(state, now)).toBe(true);

		// >= 24h elapsed with 0 changes and same cursor -> skip
		state.bootstrapSnapshot = {
			fileId: 'snap-1',
			createdAt: now - BOOTSTRAP_COOLDOWN_MS - 1,
			changesCount: 0,
			changesPageToken: 'tok-1',
		};
		expect(shouldPublishBootstrapSnapshot(state, now)).toBe(false);

		// >= 24h elapsed with changes -> publish
		state.bootstrapSnapshot.changesCount = 1;
		expect(shouldPublishBootstrapSnapshot(state, now)).toBe(true);

		// Snapshot node disappeared from Drive -> publish
		state.bootstrapSnapshot = {
			fileId: 'snap-1',
			createdAt: now - 1000,
			changesCount: 0,
			changesPageToken: 'tok-1',
		};
		delete state.remoteNodes['snap-1'];
		expect(shouldPublishBootstrapSnapshot(state, now)).toBe(true);

		// pendingMerge -> never publish even when forced
		state.pendingMerge = true;
		expect(shouldPublishBootstrapSnapshot(state, now, true)).toBe(false);
	});
});
