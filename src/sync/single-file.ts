import type { Vault } from 'obsidian';
import { remoteFileAt } from '../drive/tree';
import type { LocalFileEntry, LocalSnapshot, RemoteSnapshot, SyncState } from '../types';
import { md5 } from '../utils/md5';
import { ancestorDirsOf, baseNameOf, isConfigPath, parentPathOf, syncFilter } from '../utils/path';
import { refreshRecoveryEvidence } from './conflict-copies';
import { reserveCopies, summarize } from './effects';
import { buildSyncPlan } from './planner';
import type { SyncContext } from './prepare';
import { resolveRemoteTarget } from './remote';

async function readLocal(vault: Vault, path: string): Promise<LocalFileEntry | undefined> {
	const file = vault.getFileByPath(path);
	if (!file) return undefined;
	const content = await vault.readBinary(file);
	return { path, type: 'file', mtime: file.stat.mtime, size: content.byteLength, md5: md5(content), isConfig: isConfigPath(path, vault.configDir) };
}

export async function prepareFile(options: SyncContext, state: SyncState, path: string, copyDate: Date) {
	const { vault } = options.app;
	const { configDir } = vault;
	const file = await readLocal(vault, path);
	if (!file) throw new Error('Local file unavailable. Preview vault sync to review moves and deletions.');
	const snapshot: LocalSnapshot = { files: { [path]: file }, folders: {} };
	if (!state.base[path] && Object.values(state.base).some(e => e.type === 'file' && e.md5 === file.md5 && !vault.getFileByPath(e.path)))
		throw new Error('Possible local move. Preview vault sync to review it.');
	const { nodes, siblings, node: target } = await resolveRemoteTarget(options, state, path, true);
	if (target && (!target.md5 || !target.modifiedTime))
		throw new Error('Cannot verify the Drive version. Preview vault sync to review it.');
	const previous = state.remoteNodes;
	state.remoteNodes = { ...previous, ...Object.fromEntries(nodes.map(n => [n.id, n])) };
	refreshRecoveryEvidence(state, previous);
	const files = Object.create(null) as RemoteSnapshot['files'];
	const folders = Object.create(null) as RemoteSnapshot['folders'];
	ancestorDirsOf(path).forEach((dir, i) => {
		const { id, parentId, modifiedTime } = nodes[i]!;
		folders[dir] = { id, parentId, path: dir, type: 'folder', modifiedTime };
	});
	if (target) files[path] = remoteFileAt(target, path);
	const base = Object.create(null) as SyncState['base'];
	if (state.base[path]) base[path] = state.base[path];
	const parent = parentPathOf(path);
	const saved = target ? state.recoveryCopies?.[target.id] : undefined;
	const copyPath = target && saved?.md5 === target.md5 && saved.modifiedTime === target.modifiedTime &&
		saved.path !== path && parentPathOf(saved.path) === parent &&
		syncFilter(configDir, options.pluginId, options.settings)(saved.path, 'file') ? saved.path : undefined;
	const copyMatches = copyPath ? siblings.filter(n => n.name.normalize('NFC') === baseNameOf(copyPath)) : [];
	if (copyPath) {
		const copyNode = copyMatches.length === 1 ? copyMatches[0] : undefined;
		if (copyNode?.type === 'file' && !copyNode.trashed && (!state.base[copyPath] || state.base[copyPath].id === copyNode.id)) {
			state.remoteNodes[copyNode.id] = copyNode;
			files[copyPath] = remoteFileAt(copyNode, copyPath);
		}
		const localCopy = await readLocal(vault, copyPath);
		if (localCopy) snapshot.files[copyPath] = localCopy;
		if (state.base[copyPath]) base[copyPath] = state.base[copyPath];
	}
	// 祖先仅用于定位写入目标，不参与目录增删规划。
	const plan = buildSyncPlan(snapshot, base, { files, folders: {} }, { configDir, deviceName: options.settings.deviceName, copyDate });
	const conflict = target ? plan.actions.find((a): a is Extract<typeof a, { kind: 'conflict' }> => a.kind === 'conflict' && a.path === path) : undefined;
	if (conflict) {
		if (copyMatches.length > 1) throw new Error('Conflict copy changed. Preview vault sync to review it.');
		for (const n of siblings) {
			const p = (parent ? parent + '/' : '') + n.name.normalize('NFC');
			if (n.type === 'folder') folders[p] ??= { id: n.id, parentId: n.parentId, path: p, type: 'folder', modifiedTime: n.modifiedTime };
			else files[p] ??= remoteFileAt(n, p);
		}
		await reserveCopies(plan, vault, state, { files, folders });
		const matchedSaved = copyPath && (conflict.reuse === copyPath || (conflict.copyPath === copyPath && !!conflict.copyId));
		if (copyPath && !matchedSaved && (saved!.copyId || copyMatches.length))
			throw new Error('Conflict copy changed. Preview vault sync to review it.');
	}
	if (copyPath) {
		const reused = conflict?.reuse === copyPath ? copyPath : undefined;
		plan.actions = plan.actions.filter(a => ('path' in a && a.path === path) || (reused && a.kind === 'converge' && a.path === reused));
		plan.summary = summarize(plan.actions, plan.deletePreview);
	}
	const checkpoint = { token: state.changesPageToken, verified: true, dirty: false, folderName: state.target!.folderName };
	return { state, snapshot, checkpoint, plan, remote: { snapshot: { files, folders }, protectedFolders: new Set<string>() }, initial: false, receivePlan: undefined, resumePath: undefined };
}
