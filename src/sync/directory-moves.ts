import type { App } from 'obsidian';
import type { GoogleDriveClient } from '../drive/client';
import type { LocalSnapshot, RemoteSnapshot, SyncAction, SyncPlan, SyncState } from '../types';
import { baseNameOf, normalizeVaultPath, parentPathOf } from '../utils/path';
import { verifyChildren } from './deletions';
import type { SelfWriteEntry, SelfWriteLedger } from './self-writes';

type Rename = Extract<SyncAction, { kind: 'renameFolder' }>;

function inside(path: string, root: string) {
	return path === root || path.startsWith(root + '/');
}

// 从已通过普通规划器配对的文件推断同父目录改名，混合变更保留逐项计划。
export function foldDirectoryMove(
	plan: SyncPlan,
	state: SyncState,
	local: LocalSnapshot,
	remote: RemoteSnapshot,
	protectedFolders: Set<string>,
) {
	const candidates = new Set<string>();
	for (const move of plan.actions) {
		if (move.kind !== 'remoteMove' && move.kind !== 'localMove') continue;
		const from = move.fromPath.split('/');
		const to = move.toPath.split('/');
		const index = from.findIndex((name, i) => name !== to[i]);
		if (index < 0 || index === from.length - 1 || from.length !== to.length) continue;
		const src = from.slice(0, index + 1).join('/');
		if (candidates.has(src)) continue;
		candidates.add(src);
		const dst = to.slice(0, index + 1).join('/');
		foldCandidate(plan, state, local, remote, protectedFolders, move, src, dst);
	}
}

function foldCandidate(
	plan: SyncPlan,
	state: SyncState,
	local: LocalSnapshot,
	remote: RemoteSnapshot,
	protectedFolders: Set<string>,
	move: Extract<SyncAction, { kind: 'remoteMove' | 'localMove' }>,
	src: string,
	dst: string,
) {
	const onDrive = move.kind === 'remoteMove';
	const localRoot = onDrive ? dst : src;
	const remoteRoot = onDrive ? src : dst;
	const { base } = state;
	if (
		!base[src] ||
		base[dst] ||
		protectedFolders.has(remoteRoot) ||
		local.folders[remoteRoot] ||
		remote.folders[localRoot] ||
		!local.folders[localRoot] ||
		local.folders[localRoot].isConfig ||
		!remote.folders[remoteRoot]
	)
		return;
	const parent = parentPathOf(src);
	if (
		parent &&
		(!local.folders[parent] || !remote.folders[parent] || base[parent]?.id !== remote.folders[parent].id)
	)
		return;

	const descendants: string[] = [];
	let files = 0,
		folders = 0;
	for (const path in base) {
		const b = base[path]!;
		if (inside(b.path, dst)) return;
		if (!inside(b.path, src)) continue;
		if (path !== src) descendants.push(path + (b.type === 'folder' ? '/' : ''));
		const suffix = b.path.slice(src.length);
		const lp = localRoot + suffix;
		const rp = remoteRoot + suffix;
		const r = remote.files[rp] ?? remote.folders[rp];
		if (!r || r.id !== b.id || r.parentId !== b.parentId || r.type !== b.type) return;
		if (r.type === 'folder') {
			if (!local.folders[lp]) return;
			folders++;
		} else {
			if (!b.md5 || local.files[lp]?.md5 !== b.md5 || r.md5 !== b.md5) return;
			files++;
		}
	}
	const affected = new Set<SyncAction>();
	let moved = 0,
		created = 0,
		removed = 0;
	for (const a of plan.actions) {
		if ('fromPath' in a) {
			if (![a.fromPath, a.toPath].some((p) => inside(p, src) || inside(p, dst))) continue;
			if (
				a.kind !== move.kind ||
				!inside(a.fromPath, src) ||
				a.toPath !== dst + a.fromPath.slice(src.length)
			)
				return;
			moved++;
		} else if (inside(a.path, dst)) {
			if (a.kind !== (onDrive ? 'remoteCreateFolder' : 'localCreateFolder')) return;
			created++;
		} else if (inside(a.path, src)) {
			if (onDrive ? a.kind !== 'remoteTrash' || a.path !== src : a.kind !== 'localRemoveEmptyDir')
				return;
			removed++;
		} else continue;
		affected.add(a);
	}
	if (moved !== files || created !== folders || removed !== (onDrive ? 1 : folders)) return;
	const side = onDrive ? 'remote' : 'local';
	const preview = plan.deletePreview[side];
	const keep = preview.filter((p) => !inside(p, src));
	if (preview.length - keep.length !== folders) return;
	plan.deletePreview[side] = keep;
	plan.summary[onDrive ? 'remoteDeletes' : 'localDeletes'] = keep.length;
	plan.summary.moves -= moved - 1;
	plan.summary.folderCreates -= created;
	if (!onDrive) plan.summary.emptyDirRemovals -= removed;
	plan.actions = plan.actions.filter((a) => !affected.has(a));
	plan.actions.unshift({ kind: 'renameFolder', fromPath: src, toPath: dst, onDrive, descendants: descendants.sort() });
}

export async function renameDirectory(
	act: Rename,
	app: App,
	drive: GoogleDriveClient,
	state: SyncState,
	local: LocalSnapshot,
	verify: (path: string) => Promise<void>,
	check: () => void,
	selfWrites?: SelfWriteLedger,
	dirtyPaths?: ReadonlySet<string> | null,
) {
	const { fromPath: src, toPath: dst, onDrive } = act;
	const { vault } = app;
	const entries = [state.base[src]!, ...act.descendants.map(path => state.base[path.replace(/\/$/, '')]!)];
	const root = state.remoteNodes[state.base[src]!.id]!;
	const children = new Map<string, string>();
	for (const b of entries) if (b.path !== src) children.set(b.id, b.path);
	if (!onDrive) {
		await verifyChildren(drive, state, root.id, src, children);
		await drive.requireUnchanged(root);
	}
	const localRoot = onDrive ? dst : src;
	let listed = 0;
	for (const b of entries) {
		check();
		const path = localRoot + b.path.slice(src.length);
		if (b.type === 'file') {
			const expected = local.files[path];
			const stat = await vault.adapter.stat(path);
			if (
				!expected ||
				!stat ||
				stat.type !== 'file' ||
				stat.mtime !== expected.mtime ||
				stat.size !== expected.size
			) {
				throw new Error('Local file changed during sync: ' + path);
			}
			if (dirtyPaths === null || dirtyPaths?.has(path) || dirtyPaths?.has(b.path)) {
				await verify(path);
			}
			continue;
		}
		const contents = await vault.adapter.list(path);
		if (
			contents.files.some((p) => !local.files[normalizeVaultPath(p)]) ||
			contents.folders.some((p) => !local.folders[normalizeVaultPath(p)])
		)
			throw new Error('Folder contains excluded or new items: ' + path);
		listed += contents.files.length + contents.folders.length;
	}
	if (listed !== children.size || (onDrive && (await vault.adapter.exists(src))))
		throw new Error('Local folder changed during sync.');
	if (onDrive) {
		// 非破坏性云端改名直接更新目录名，不重复遍历远端子树；破坏性目录删除仍由 deletions.ts 严格核对。
		check();
		const name = baseNameOf(dst);
		const updated = await drive.moveOrRename(root.id, { name });
		if (
			updated.id !== root.id ||
			updated.type !== 'folder' ||
			updated.trashed ||
			updated.parentId !== root.parentId ||
			updated.name !== name
		)
			throw new Error('Unexpected Drive rename result.');
		state.remoteNodes[root.id] = updated;
	} else {
		const folder = vault.getFolderByPath(src);
		if (!folder || (await vault.adapter.exists(dst))) throw new Error('Local rename target changed.');
		check();
		const tokens: SelfWriteEntry[] = [];
		if (selfWrites) {
			for (const b of entries) {
				const suffix = b.path.slice(src.length);
				const file = local.files[src + suffix];
				tokens.push(selfWrites.record({
					path: dst + suffix,
					fromPath: b.path,
					kind: b.type,
					op: 'rename',
					mtime: file?.mtime,
					size: file?.size,
				}));
			}
		}
		try {
			await app.fileManager.renameFile(folder, dst);
		} catch (error) {
			for (const token of tokens) selfWrites?.cancel(token);
			throw error;
		}
	}
	for (const b of entries) {
		const suffix = b.path.slice(src.length);
		const path = dst + suffix;
		const file = local.files[localRoot + suffix];
		delete state.base[b.path];
		state.base[path] = {
			...b,
			path,
			localMtime: file?.mtime ?? 0,
			remoteModifiedTime: state.remoteNodes[b.id]!.modifiedTime,
		};
	}
}
