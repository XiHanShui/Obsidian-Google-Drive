import type { BaseEntry, BootstrapSnapshotMeta, RemoteNode, SyncState } from '../types';
import { replayReceipt } from '../sync/receive-only';

const FLAG_FOLDER = 1;
const FLAG_TRASHED = 2;
const FLAG_CONVERGED = 4;
const FLAG_EXTENDED_FOLDER = 8;

type DiskStateV12 = Omit<SyncState, 'version' | 'base'> & {
	version: 1 | 2;
	base: Record<string, BaseEntry | [string, number]>;
};

type DiskNodeV3 = unknown[];

interface DiskStateV3 {
	version: 3;
	revision?: string;
	rootFolderId: string;
	changesPageToken: string;
	lastSyncAt: number;
	target?: SyncState['target'];
	selection?: SyncState['selection'];
	pendingMerge?: boolean;
	receiptPaths?: string[];
	recoveryCopies?: SyncState['recoveryCopies'];
	bootstrapSnapshot?: BootstrapSnapshotMeta;
	configConflicts?: string[];
	p: string[];
	n: DiskNodeV3[];
	base?: Record<string, BaseEntry>;
}

export function defineProp<T>(target: Record<string, T>, key: string, value: T): void {
	Object.defineProperty(target, key, {
		value,
		enumerable: true,
		writable: true,
		configurable: true,
	});
}

export function cloneSyncState(state: SyncState): SyncState {
	const base: Record<string, BaseEntry> = {};
	for (const path in state.base) {
		defineProp(base, path, { ...state.base[path]! });
	}
	const remoteNodes: Record<string, RemoteNode> = {};
	for (const id in state.remoteNodes) {
		defineProp(remoteNodes, id, { ...state.remoteNodes[id]! });
	}
	const copy: SyncState = {
		version: 1,
		rootFolderId: state.rootFolderId,
		changesPageToken: state.changesPageToken,
		lastSyncAt: state.lastSyncAt,
		base,
		remoteNodes,
	};
	if (state.revision !== undefined) copy.revision = state.revision;
	if (state.pendingMerge !== undefined) copy.pendingMerge = state.pendingMerge;
	if (state.target) copy.target = { ...state.target };
	if (state.selection) {
		copy.selection = {
			...state.selection,
			configGroups: [...state.selection.configGroups],
			pausedPaths: [...state.selection.pausedPaths],
		};
	}
	if (state.receiptPaths) copy.receiptPaths = [...state.receiptPaths];
	if (state.configConflicts) copy.configConflicts = [...state.configConflicts];
	if (state.recoveryCopies) {
		const copies: NonNullable<SyncState['recoveryCopies']> = {};
		for (const id in state.recoveryCopies) {
			defineProp(copies, id, { ...state.recoveryCopies[id]! });
		}
		copy.recoveryCopies = copies;
	}
	if (state.bootstrapSnapshot) copy.bootstrapSnapshot = { ...state.bootstrapSnapshot };
	return copy;
}

function reconstructPath(rootFolderId: string, nodes: Record<string, RemoteNode>, id: string): string | undefined {
	if (!rootFolderId) return undefined;
	const parts: string[] = [];
	const seen = new Set<string>();
	let cur = id;
	while (cur !== rootFolderId) {
		const node = nodes[cur];
		if (!node || node.trashed || seen.has(cur) || !node.parentId) return undefined;
		seen.add(cur);
		parts.push(node.name.normalize('NFC'));
		cur = node.parentId;
	}
	return parts.length ? parts.reverse().join('/') : undefined;
}

export function isConvergedBase(b: BaseEntry, path: string, n: RemoteNode): boolean {
	return (
		!n.trashed &&
		!b.verifiedTrash &&
		b.path === path &&
		n.id === b.id &&
		n.parentId === b.parentId &&
		n.type === b.type &&
		n.size === b.localSize &&
		n.md5 === b.md5 &&
		n.modifiedTime === b.remoteModifiedTime
	);
}

export function sameJson(a: unknown, b: unknown): boolean {
	if (a === b) return true;
	if (a === undefined || b === undefined) return false;
	return JSON.stringify(a) === JSON.stringify(b);
}

// v3 紧凑快照：父目录表去重 + 已收敛的远端/基线节点合并为单条元组，未收敛项独立保留。
export function encodeSnapshot(state: SyncState): string {
	const p: string[] = state.rootFolderId ? [state.rootFolderId] : [];
	const parentIndex = new Map<string, number>();
	if (state.rootFolderId) parentIndex.set(state.rootFolderId, 0);

	const indexOfParent = (parentId: string): number => {
		if (!parentId) return -1;
		let idx = parentIndex.get(parentId);
		if (idx === undefined) {
			idx = p.length;
			p.push(parentId);
			parentIndex.set(parentId, idx);
		}
		return idx;
	};

	const pathById = new Map<string, string>();
	const pathCounts = new Map<string, number>();
	for (const id in state.remoteNodes) {
		const path = reconstructPath(state.rootFolderId, state.remoteNodes, id);
		if (!path) continue;
		pathById.set(id, path);
		pathCounts.set(path, (pathCounts.get(path) ?? 0) + 1);
	}

	const convergedPaths = new Set<string>();
	const n: DiskNodeV3[] = [];
	for (const id in state.remoteNodes) {
		const node = state.remoteNodes[id]!;
		const pIdx = indexOfParent(node.parentId);
		const path = pathById.get(id);
		const base = path && pathCounts.get(path) === 1 ? state.base[path] : undefined;
		const converged = Boolean(path && base && isConvergedBase(base, path, node));
		if (converged && path) convergedPaths.add(path);

		const isFolder = node.type === 'folder';
		const extendedFolder = isFolder && (node.size !== 0 || node.md5 !== '');
		const flags =
			(isFolder ? FLAG_FOLDER : 0) |
			(node.trashed ? FLAG_TRASHED : 0) |
			(converged ? FLAG_CONVERGED : 0) |
			(extendedFolder ? FLAG_EXTENDED_FOLDER : 0);

		let tuple: DiskNodeV3;
		if (isFolder && !extendedFolder) {
			tuple = converged
				? [node.id, pIdx, node.name, flags, node.modifiedTime, base!.localMtime]
				: [node.id, pIdx, node.name, flags, node.modifiedTime];
		} else {
			tuple = converged
				? [node.id, pIdx, node.name, flags, node.size, node.md5, node.modifiedTime, base!.localMtime]
				: [node.id, pIdx, node.name, flags, node.size, node.md5, node.modifiedTime];
		}
		if (node.headRevisionId !== undefined) {
			tuple.push(node.version ?? null, node.headRevisionId);
		} else if (node.version !== undefined) {
			tuple.push(node.version);
		}
		n.push(tuple);
	}

	let extraBase: Record<string, BaseEntry> | undefined;
	for (const path in state.base) {
		if (convergedPaths.has(path)) continue;
		extraBase ??= {};
		defineProp(extraBase, path, state.base[path]!);
	}

	const disk: DiskStateV3 = {
		version: 3,
		rootFolderId: state.rootFolderId,
		changesPageToken: state.changesPageToken,
		lastSyncAt: state.lastSyncAt,
		p,
		n,
	};
	if (state.revision !== undefined) disk.revision = state.revision;
	if (state.target !== undefined) disk.target = state.target;
	if (state.selection !== undefined) disk.selection = state.selection;
	if (state.pendingMerge !== undefined) disk.pendingMerge = state.pendingMerge;
	if (state.receiptPaths !== undefined) disk.receiptPaths = state.receiptPaths;
	if (state.recoveryCopies !== undefined) disk.recoveryCopies = state.recoveryCopies;
	if (state.bootstrapSnapshot !== undefined) disk.bootstrapSnapshot = state.bootstrapSnapshot;
	if (state.configConflicts !== undefined) disk.configConflicts = state.configConflicts;
	if (extraBase) disk.base = extraBase;
	return JSON.stringify(disk);
}

function decodeV12(state: DiskStateV12, receipt?: string): { state: SyncState; version: 1 | 2 } {
	if (
		!state.base ||
		typeof state.base !== 'object' ||
		Array.isArray(state.base) ||
		!state.remoteNodes ||
		typeof state.remoteNodes !== 'object' ||
		Array.isArray(state.remoteNodes) ||
		typeof state.rootFolderId !== 'string' ||
		typeof state.changesPageToken !== 'string' ||
		(!state.rootFolderId && Object.keys(state.base).length)
	)
		throw new Error('Invalid sync index. Review the target before resetting it.');
	const version = state.version;
	if (receipt) {
		Object.setPrototypeOf(state.base, null);
		for (const [path, id, mtime] of replayReceipt(state, receipt)) {
			if (path in state.base) throw new Error('Invalid download record.');
			state.base[path] = [id, mtime];
		}
	}
	for (const path in state.base) {
		const entry = state.base[path];
		if (!Array.isArray(entry)) {
			if (entry?.path !== path || !entry.id || (entry.type !== 'file' && entry.type !== 'folder'))
				throw new Error('Invalid sync baseline.');
			continue;
		}
		const [id, localMtime] = entry;
		const n = state.remoteNodes[id];
		if (
			version !== 2 ||
			entry.length !== 2 ||
			!Number.isFinite(localMtime) ||
			!n ||
			n.id !== id ||
			n.trashed ||
			(n.type !== 'file' && n.type !== 'folder') ||
			typeof n.md5 !== 'string' ||
			typeof n.modifiedTime !== 'string' ||
			!Number.isFinite(n.size)
		)
			throw new Error('Missing or invalid sync metadata.');
		state.base[path] = {
			path,
			id,
			localMtime,
			type: n.type,
			parentId: n.parentId,
			localSize: n.size,
			md5: n.md5,
			remoteModifiedTime: n.modifiedTime,
		};
	}
	state.version = 1;
	return { state: state as SyncState, version };
}

function decodeV3(disk: DiskStateV3, receipt?: string): { state: SyncState; version: 3 } {
	if (
		typeof disk.rootFolderId !== 'string' ||
		typeof disk.changesPageToken !== 'string' ||
		typeof disk.lastSyncAt !== 'number' ||
		!Number.isFinite(disk.lastSyncAt) ||
		!Array.isArray(disk.p) ||
		!Array.isArray(disk.n) ||
		(disk.base !== undefined && (typeof disk.base !== 'object' || disk.base === null || Array.isArray(disk.base)))
	)
		throw new Error('Invalid sync index. Review the target before resetting it.');
	if ('remoteNodes' in disk) throw new Error('Missing or invalid sync metadata.');
	for (const parent of disk.p) {
		if (typeof parent !== 'string' || !parent) throw new Error('Missing or invalid sync metadata.');
	}
	if (disk.rootFolderId && disk.p.length > 0 && disk.p[0] !== disk.rootFolderId) {
		throw new Error('Missing or invalid sync metadata.');
	}

	const remoteNodes: Record<string, RemoteNode> = {};
	const converged: [string, number][] = [];

	for (const tuple of disk.n) {
		if (!Array.isArray(tuple) || tuple.length < 5) throw new Error('Missing or invalid sync metadata.');
		const [id, parentIdx, name, flags] = tuple;
		if (
			typeof id !== 'string' ||
			!id ||
			Object.prototype.hasOwnProperty.call(remoteNodes, id) ||
			typeof parentIdx !== 'number' ||
			!Number.isInteger(parentIdx) ||
			parentIdx < -1 ||
			parentIdx >= disk.p.length ||
			typeof name !== 'string' ||
			typeof flags !== 'number' ||
			!Number.isInteger(flags) ||
			(flags & ~15) !== 0
		)
			throw new Error('Missing or invalid sync metadata.');

		const isFolder = (flags & FLAG_FOLDER) !== 0;
		const trashed = (flags & FLAG_TRASHED) !== 0;
		const isConverged = (flags & FLAG_CONVERGED) !== 0;
		const extendedFolder = (flags & FLAG_EXTENDED_FOLDER) !== 0;
		if ((isConverged && trashed) || (extendedFolder && !isFolder)) {
			throw new Error('Missing or invalid sync metadata.');
		}

		let size: number;
		let md5: string;
		let modifiedTime: string;
		let localMtime: number | undefined;
		let version: string | undefined;
		let headRevisionId: string | undefined;

		const readTrailingRevisionMeta = (baseLen: number) => {
			const extra = tuple.length - baseLen;
			if (extra === 0) return;
			if (extra === 1) {
				if (typeof tuple[baseLen] !== 'string') throw new Error('Missing or invalid sync metadata.');
				version = tuple[baseLen];
				return;
			}
			if (extra === 2) {
				const rawVer = tuple[baseLen];
				const rawHead = tuple[baseLen + 1];
				if ((rawVer !== null && typeof rawVer !== 'string') || typeof rawHead !== 'string') {
					throw new Error('Missing or invalid sync metadata.');
				}
				if (rawVer !== null) version = rawVer;
				headRevisionId = rawHead;
				return;
			}
			throw new Error('Missing or invalid sync metadata.');
		};

		if (isFolder && !extendedFolder) {
			const mt = tuple[4];
			if (typeof mt !== 'string') throw new Error('Missing or invalid sync metadata.');
			size = 0;
			md5 = '';
			modifiedTime = mt;
			if (isConverged) {
				const lm = tuple[5];
				if (typeof lm !== 'number' || !Number.isFinite(lm)) throw new Error('Missing or invalid sync metadata.');
				localMtime = lm;
				readTrailingRevisionMeta(6);
			} else {
				readTrailingRevisionMeta(5);
			}
		} else {
			const baseLen = isConverged ? 8 : 7;
			if (tuple.length < baseLen) {
				throw new Error('Missing or invalid sync metadata.');
			}
			const sz = tuple[4];
			const hash = tuple[5];
			const mt = tuple[6];
			if (typeof sz !== 'number' || !Number.isFinite(sz) || typeof hash !== 'string' || typeof mt !== 'string') {
				throw new Error('Missing or invalid sync metadata.');
			}
			size = sz;
			md5 = hash;
			modifiedTime = mt;
			if (isConverged) {
				const lm = tuple[7];
				if (typeof lm !== 'number' || !Number.isFinite(lm)) throw new Error('Missing or invalid sync metadata.');
				localMtime = lm;
			}
			readTrailingRevisionMeta(baseLen);
		}

		const node: RemoteNode = {
			id,
			name,
			parentId: parentIdx === -1 ? '' : disk.p[parentIdx]!,
			type: isFolder ? 'folder' : 'file',
			md5,
			modifiedTime,
			size,
			trashed,
		};
		if (version !== undefined) node.version = version;
		if (headRevisionId !== undefined) node.headRevisionId = headRevisionId;
		defineProp(remoteNodes, id, node);
		if (isConverged) converged.push([id, localMtime!]);
	}

	const base: Record<string, BaseEntry> = {};
	for (const [id, localMtime] of converged) {
		const path = reconstructPath(disk.rootFolderId, remoteNodes, id);
		if (!path || Object.prototype.hasOwnProperty.call(base, path)) {
			throw new Error('Missing or invalid sync metadata.');
		}
		const n = remoteNodes[id]!;
		defineProp(base, path, {
			path,
			id,
			localMtime,
			type: n.type,
			parentId: n.parentId,
			localSize: n.size,
			md5: n.md5,
			remoteModifiedTime: n.modifiedTime,
		});
	}

	if (disk.base) {
		for (const path in disk.base) {
			const entry = disk.base[path];
			if (!entry || entry.path !== path || !entry.id || (entry.type !== 'file' && entry.type !== 'folder')) {
				throw new Error('Invalid sync baseline.');
			}
			defineProp(base, path, entry);
		}
	}

	if (!disk.rootFolderId && Object.keys(base).length) {
		throw new Error('Invalid sync index. Review the target before resetting it.');
	}

	const state: SyncState = {
		version: 1,
		rootFolderId: disk.rootFolderId,
		changesPageToken: disk.changesPageToken,
		lastSyncAt: disk.lastSyncAt,
		base,
		remoteNodes,
	};
	if (disk.revision !== undefined) state.revision = disk.revision;
	if (disk.target !== undefined) state.target = disk.target;
	if (disk.selection !== undefined) state.selection = disk.selection;
	if (disk.pendingMerge !== undefined) state.pendingMerge = disk.pendingMerge;
	if (disk.receiptPaths !== undefined) state.receiptPaths = disk.receiptPaths;
	if (disk.recoveryCopies !== undefined) state.recoveryCopies = disk.recoveryCopies;
	if (disk.bootstrapSnapshot !== undefined) {
		const bs = disk.bootstrapSnapshot;
		if (
			!bs ||
			typeof bs !== 'object' ||
			Array.isArray(bs) ||
			typeof bs.fileId !== 'string' ||
			!bs.fileId ||
			typeof bs.createdAt !== 'number' ||
			!Number.isFinite(bs.createdAt) ||
			typeof bs.changesCount !== 'number' ||
			!Number.isInteger(bs.changesCount) ||
			bs.changesCount < 0 ||
			typeof bs.changesPageToken !== 'string'
		) {
			throw new Error('Missing or invalid sync metadata.');
		}
		state.bootstrapSnapshot = { ...bs };
	}
	if (disk.configConflicts !== undefined) state.configConflicts = disk.configConflicts;

	if (receipt) {
		for (const [path, id, mtime] of replayReceipt(state, receipt)) {
			if (Object.prototype.hasOwnProperty.call(state.base, path)) {
				throw new Error('Invalid download record.');
			}
			const n = state.remoteNodes[id];
			if (
				!Number.isFinite(mtime) ||
				!n ||
				n.id !== id ||
				n.trashed ||
				(n.type !== 'file' && n.type !== 'folder') ||
				typeof n.md5 !== 'string' ||
				typeof n.modifiedTime !== 'string' ||
				!Number.isFinite(n.size)
			) {
				throw new Error('Missing or invalid sync metadata.');
			}
			defineProp(state.base, path, {
				path,
				id,
				localMtime: mtime,
				type: n.type,
				parentId: n.parentId,
				localSize: n.size,
				md5: n.md5,
				remoteModifiedTime: n.modifiedTime,
			});
		}
	}

	return { state, version: 3 };
}

export function decodeSnapshot(raw: string, receipt?: string): { state: SyncState; version: 1 | 2 | 3 } {
	const parsed = JSON.parse(raw) as DiskStateV12 | DiskStateV3;
	if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
		throw new Error('Invalid sync index. Review the target before resetting it.');
	}
	if (parsed.version === 3) return decodeV3(parsed, receipt);
	if (parsed.version === 1 || parsed.version === 2) return decodeV12(parsed, receipt);
	throw new Error('Invalid sync index. Review the target before resetting it.');
}
