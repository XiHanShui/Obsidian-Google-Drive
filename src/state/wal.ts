import type { BaseEntry, BootstrapSnapshotMeta, RemoteNode, SyncState } from '../types';
import { baseNameOf } from '../utils/path';
import { defineProp, isConvergedBase, sameJson } from './codec';

export const MAX_WAL_BYTES = 16 * 1024;
export const MAX_WAL_ENTRIES = 64;

const WAL_FLAG_CONVERGED_FILE = 4;
const WAL_FLAG_CONVERGED_FOLDER = 5;

type RecoveryCopy = NonNullable<SyncState['recoveryCopies']>[string];

type WalConvergedUpsert = unknown[];

interface WalRecord {
	r: string;
	q: number;
	t?: string;
	l?: number;
	s?: SyncState['selection'] | null;
	c?: string[] | null;
	k?: Record<string, RecoveryCopy | null>;
	bs?: BootstrapSnapshotMeta | null;
	u?: WalConvergedUpsert[];
	n?: RemoteNode[];
	dn?: string[];
	b?: BaseEntry[];
	db?: string[];
}

export interface WalReplayResult {
	entries: number;
	bytes: number;
	needsCompaction: boolean;
	warn: boolean;
}

const encoder = new TextEncoder();

export function utf8ByteLength(text: string): number {
	return encoder.encode(text).byteLength;
}

export function checksum32(text: string): string {
	let hash = 0x811c9dc5;
	for (let i = 0; i < text.length; i++) {
		hash ^= text.charCodeAt(i);
		hash = Math.imul(hash, 0x01000193);
	}
	return (hash >>> 0).toString(16).padStart(8, '0');
}

function sameRemoteNode(a: RemoteNode | undefined, b: RemoteNode | undefined): boolean {
	if (a === b) return true;
	if (!a || !b) return false;
	return (
		a.id === b.id &&
		a.name === b.name &&
		a.parentId === b.parentId &&
		a.type === b.type &&
		a.md5 === b.md5 &&
		a.modifiedTime === b.modifiedTime &&
		a.size === b.size &&
		a.trashed === b.trashed &&
		a.version === b.version &&
		a.headRevisionId === b.headRevisionId
	);
}

function sameBaseEntry(a: BaseEntry | undefined, b: BaseEntry | undefined): boolean {
	if (a === b) return true;
	if (!a || !b) return false;
	return (
		a.id === b.id &&
		a.parentId === b.parentId &&
		a.type === b.type &&
		a.path === b.path &&
		a.localMtime === b.localMtime &&
		a.localSize === b.localSize &&
		a.md5 === b.md5 &&
		a.remoteModifiedTime === b.remoteModifiedTime &&
		a.verifiedTrash === b.verifiedTrash
	);
}

function formatWalLine(record: WalRecord): string {
	const payload = JSON.stringify(record);
	return `${checksum32(payload)}\t${payload}\n`;
}

export function encodeCursorWalRecord(next: SyncState, snapshotRevision: string, seq: number): string {
	const record: WalRecord = {
		r: snapshotRevision,
		q: seq,
		t: next.changesPageToken,
		l: next.lastSyncAt,
	};
	if (next.selection !== undefined) record.s = next.selection;
	return formatWalLine(record);
}

export function encodeWalRecord(
	prev: SyncState,
	next: SyncState,
	snapshotRevision: string,
	seq: number,
): string {
	const record: WalRecord = { r: snapshotRevision, q: seq };

	if (next.changesPageToken !== prev.changesPageToken) record.t = next.changesPageToken;
	if (next.lastSyncAt !== prev.lastSyncAt) record.l = next.lastSyncAt;
	if (!sameJson(prev.selection, next.selection)) record.s = next.selection ?? null;
	if (!sameJson(prev.configConflicts, next.configConflicts)) record.c = next.configConflicts ?? null;
	if (!sameJson(prev.bootstrapSnapshot, next.bootstrapSnapshot)) record.bs = next.bootstrapSnapshot ?? null;

	const prevCopies = prev.recoveryCopies ?? {};
	const nextCopies = next.recoveryCopies ?? {};
	let copyDelta: Record<string, RecoveryCopy | null> | undefined;
	for (const id in prevCopies) {
		if (!Object.prototype.hasOwnProperty.call(nextCopies, id)) {
			copyDelta ??= {};
			defineProp(copyDelta, id, null);
		}
	}
	for (const id in nextCopies) {
		if (!sameJson(prevCopies[id], nextCopies[id])) {
			copyDelta ??= {};
			defineProp(copyDelta, id, nextCopies[id]!);
		}
	}
	if (copyDelta) record.k = copyDelta;

	const dn: string[] = [];
	for (const id in prev.remoteNodes) {
		if (!Object.prototype.hasOwnProperty.call(next.remoteNodes, id)) dn.push(id);
	}
	const db: string[] = [];
	for (const path in prev.base) {
		if (!Object.prototype.hasOwnProperty.call(next.base, path)) db.push(path);
	}

	const changedNodes = new Set<string>();
	for (const id in next.remoteNodes) {
		if (!sameRemoteNode(prev.remoteNodes[id], next.remoteNodes[id])) changedNodes.add(id);
	}
	const changedBases = new Set<string>();
	for (const path in next.base) {
		if (!sameBaseEntry(prev.base[path], next.base[path])) changedBases.add(path);
	}

	const u: WalConvergedUpsert[] = [];
	for (const path of [...changedBases]) {
		const b = next.base[path]!;
		const n = next.remoteNodes[b.id];
		if (
			n &&
			isConvergedBase(b, path, n) &&
			baseNameOf(path) === n.name &&
			(n.type === 'file' || (n.size === 0 && n.md5 === ''))
		) {
			const parentRef = n.parentId === next.rootFolderId ? 0 : n.parentId;
			const tuple: WalConvergedUpsert =
				n.type === 'folder'
					? [path, n.id, parentRef, WAL_FLAG_CONVERGED_FOLDER, n.modifiedTime, b.localMtime]
					: [path, n.id, parentRef, WAL_FLAG_CONVERGED_FILE, n.size, n.md5, n.modifiedTime, b.localMtime];
			if (n.headRevisionId !== undefined) tuple.push(n.version ?? null, n.headRevisionId);
			else if (n.version !== undefined) tuple.push(n.version);
			u.push(tuple);
			changedBases.delete(path);
			changedNodes.delete(n.id);
		}
	}

	if (dn.length) record.dn = dn;
	if (db.length) record.db = db;
	if (u.length) record.u = u;
	if (changedNodes.size) record.n = [...changedNodes].map((id) => next.remoteNodes[id]!);
	if (changedBases.size) record.b = [...changedBases].map((path) => next.base[path]!);

	return formatWalLine(record);
}

function isValidRemoteNode(node: unknown): node is RemoteNode {
	if (!node || typeof node !== 'object' || Array.isArray(node)) return false;
	const n = node as RemoteNode;
	return (
		typeof n.id === 'string' &&
		n.id.length > 0 &&
		typeof n.name === 'string' &&
		typeof n.parentId === 'string' &&
		(n.type === 'file' || n.type === 'folder') &&
		typeof n.md5 === 'string' &&
		typeof n.modifiedTime === 'string' &&
		typeof n.size === 'number' &&
		Number.isFinite(n.size) &&
		typeof n.trashed === 'boolean' &&
		(n.version === undefined || typeof n.version === 'string') &&
		(n.headRevisionId === undefined || typeof n.headRevisionId === 'string')
	);
}

function isValidBaseEntry(entry: unknown): entry is BaseEntry {
	if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return false;
	const b = entry as BaseEntry;
	return (
		typeof b.id === 'string' &&
		b.id.length > 0 &&
		typeof b.parentId === 'string' &&
		(b.type === 'file' || b.type === 'folder') &&
		typeof b.path === 'string' &&
		b.path.length > 0 &&
		typeof b.localMtime === 'number' &&
		Number.isFinite(b.localMtime) &&
		typeof b.localSize === 'number' &&
		Number.isFinite(b.localSize) &&
		typeof b.md5 === 'string' &&
		typeof b.remoteModifiedTime === 'string' &&
		(b.verifiedTrash === undefined || typeof b.verifiedTrash === 'boolean')
	);
}

function decodeConvergedUpsert(
	raw: unknown,
	rootFolderId: string,
): { path: string; node: RemoteNode; base: BaseEntry } | null {
	if (!Array.isArray(raw) || raw.length < 6) return null;
	const tuple: unknown[] = raw;
	const [path, id, parentRef, flag] = tuple;
	if (
		typeof path !== 'string' ||
		!path ||
		typeof id !== 'string' ||
		!id ||
		(parentRef !== 0 && typeof parentRef !== 'string')
	)
		return null;
	const parentId: string = parentRef === 0 ? rootFolderId : parentRef;
	const name = baseNameOf(path);

	if (flag === WAL_FLAG_CONVERGED_FOLDER) {
		if (tuple.length < 6 || tuple.length > 8) return null;
		const modifiedTime = tuple[4];
		const localMtime = tuple[5];
		let version: string | undefined;
		let headRevisionId: string | undefined;
		if (tuple.length === 7) {
			if (typeof tuple[6] !== 'string') return null;
			version = tuple[6];
		} else if (tuple.length === 8) {
			const rawVer = tuple[6];
			const rawHead = tuple[7];
			if ((rawVer !== null && typeof rawVer !== 'string') || typeof rawHead !== 'string') return null;
			if (rawVer !== null) version = rawVer;
			headRevisionId = rawHead;
		}
		if (
			typeof modifiedTime !== 'string' ||
			typeof localMtime !== 'number' ||
			!Number.isFinite(localMtime)
		)
			return null;
		const node: RemoteNode = {
			id,
			name,
			parentId,
			type: 'folder',
			md5: '',
			modifiedTime,
			size: 0,
			trashed: false,
		};
		if (version !== undefined) node.version = version;
		if (headRevisionId !== undefined) node.headRevisionId = headRevisionId;
		const base: BaseEntry = {
			id,
			parentId,
			type: 'folder',
			path,
			localMtime,
			localSize: 0,
			md5: '',
			remoteModifiedTime: modifiedTime,
		};
		return { path, node, base };
	}

	if (flag === WAL_FLAG_CONVERGED_FILE) {
		if (tuple.length < 8 || tuple.length > 10) return null;
		const size = tuple[4];
		const md5 = tuple[5];
		const modifiedTime = tuple[6];
		const localMtime = tuple[7];
		let version: string | undefined;
		let headRevisionId: string | undefined;
		if (tuple.length === 9) {
			if (typeof tuple[8] !== 'string') return null;
			version = tuple[8];
		} else if (tuple.length === 10) {
			const rawVer = tuple[8];
			const rawHead = tuple[9];
			if ((rawVer !== null && typeof rawVer !== 'string') || typeof rawHead !== 'string') return null;
			if (rawVer !== null) version = rawVer;
			headRevisionId = rawHead;
		}
		if (
			typeof size !== 'number' ||
			!Number.isFinite(size) ||
			typeof md5 !== 'string' ||
			typeof modifiedTime !== 'string' ||
			typeof localMtime !== 'number' ||
			!Number.isFinite(localMtime)
		)
			return null;
		const node: RemoteNode = {
			id,
			name,
			parentId,
			type: 'file',
			md5,
			modifiedTime,
			size,
			trashed: false,
		};
		if (version !== undefined) node.version = version;
		if (headRevisionId !== undefined) node.headRevisionId = headRevisionId;
		const base: BaseEntry = {
			id,
			parentId,
			type: 'file',
			path,
			localMtime,
			localSize: size,
			md5,
			remoteModifiedTime: modifiedTime,
		};
		return { path, node, base };
	}

	return null;
}

function isValidBootstrapMeta(value: unknown): value is BootstrapSnapshotMeta {
	if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
	const bs = value as BootstrapSnapshotMeta;
	return (
		typeof bs.fileId === 'string' &&
		bs.fileId.length > 0 &&
		typeof bs.createdAt === 'number' &&
		Number.isFinite(bs.createdAt) &&
		typeof bs.changesCount === 'number' &&
		Number.isInteger(bs.changesCount) &&
		bs.changesCount >= 0 &&
		typeof bs.changesPageToken === 'string'
	);
}

function validateAndDecodeRecord(
	record: WalRecord,
	rootFolderId: string,
): { upserts: { path: string; node: RemoteNode; base: BaseEntry }[] } | null {
	if (record.t !== undefined && typeof record.t !== 'string') return null;
	if (record.l !== undefined && (typeof record.l !== 'number' || !Number.isFinite(record.l))) return null;
	if (record.dn !== undefined && (!Array.isArray(record.dn) || record.dn.some((id) => typeof id !== 'string'))) {
		return null;
	}
	if (record.db !== undefined && (!Array.isArray(record.db) || record.db.some((p) => typeof p !== 'string'))) {
		return null;
	}
	if (record.c !== undefined && record.c !== null && (!Array.isArray(record.c) || record.c.some((p) => typeof p !== 'string'))) {
		return null;
	}
	if (record.s !== undefined && record.s !== null && (typeof record.s !== 'object' || Array.isArray(record.s))) {
		return null;
	}
	if (record.k !== undefined && (typeof record.k !== 'object' || record.k === null || Array.isArray(record.k))) {
		return null;
	}
	if (record.bs !== undefined && record.bs !== null && !isValidBootstrapMeta(record.bs)) {
		return null;
	}
	if (record.n !== undefined && (!Array.isArray(record.n) || record.n.some((item) => !isValidRemoteNode(item)))) {
		return null;
	}
	if (record.b !== undefined && (!Array.isArray(record.b) || record.b.some((item) => !isValidBaseEntry(item)))) {
		return null;
	}
	const upserts: { path: string; node: RemoteNode; base: BaseEntry }[] = [];
	if (record.u !== undefined) {
		if (!Array.isArray(record.u)) return null;
		for (const tuple of record.u) {
			const decoded = decodeConvergedUpsert(tuple, rootFolderId);
			if (!decoded) return null;
			upserts.push(decoded);
		}
	}
	return { upserts };
}

export function replayWal(state: SyncState, walText: string, snapshotRevision: string): WalReplayResult {
	const lines = walText.split('\n');
	const hasTrailingPartial = lines[lines.length - 1] !== '';
	const complete = lines.slice(0, -1);

	let entries = 0;
	let bytes = 0;
	let stoppedEarly = false;
	let stale = false;

	for (const line of complete) {
		if (!line) {
			stoppedEarly = true;
			break;
		}
		const tab = line.indexOf('\t');
		if (tab !== 8) {
			stoppedEarly = true;
			break;
		}
		const expectedSum = line.slice(0, 8);
		const payload = line.slice(9);
		if (checksum32(payload) !== expectedSum) {
			stoppedEarly = true;
			break;
		}

		let parsed: unknown;
		try {
			parsed = JSON.parse(payload);
		} catch {
			stoppedEarly = true;
			break;
		}
		if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
			stoppedEarly = true;
			break;
		}
		const record = parsed as WalRecord;
		if (record.r !== snapshotRevision) {
			if (entries === 0) stale = true;
			else stoppedEarly = true;
			break;
		}
		if (record.q !== entries + 1) {
			stoppedEarly = true;
			break;
		}

		const validated = validateAndDecodeRecord(record, state.rootFolderId);
		if (!validated) {
			stoppedEarly = true;
			break;
		}

		// 校验全部通过后再原子应用本条记录，避免中途失败留下半成品状态。
		for (const id of record.dn ?? []) delete state.remoteNodes[id];
		for (const path of record.db ?? []) delete state.base[path];
		for (const { path, node, base } of validated.upserts) {
			defineProp(state.remoteNodes, node.id, node);
			defineProp(state.base, path, base);
		}
		for (const node of record.n ?? []) defineProp(state.remoteNodes, node.id, node);
		for (const entry of record.b ?? []) defineProp(state.base, entry.path, entry);

		if (record.t !== undefined) state.changesPageToken = record.t;
		if (record.l !== undefined) state.lastSyncAt = record.l;
		if (record.s !== undefined) {
			if (record.s === null) delete state.selection;
			else state.selection = record.s;
		}
		if (record.c !== undefined) {
			if (record.c === null) delete state.configConflicts;
			else state.configConflicts = [...record.c];
		}
		if (record.k !== undefined) {
			const copies = state.recoveryCopies ?? {};
			for (const id in record.k) {
				const value = record.k[id];
				if (value === null) delete copies[id];
				else if (value) defineProp(copies, id, { ...value });
			}
			if (Object.keys(copies).length) state.recoveryCopies = copies;
			else delete state.recoveryCopies;
		}
		if (record.bs !== undefined) {
			if (record.bs === null) delete state.bootstrapSnapshot;
			else state.bootstrapSnapshot = { ...record.bs };
		}

		entries++;
		bytes += utf8ByteLength(line) + 1;
	}

	return {
		entries,
		bytes,
		needsCompaction: hasTrailingPartial || stoppedEarly || stale,
		warn: (hasTrailingPartial && !stale) || stoppedEarly,
	};
}
