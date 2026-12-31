import { sameRemote } from '../drive/client';
import { buildRemoteSnapshot } from '../drive/tree';
import type { LocalSnapshot, SyncState } from '../types';
import { md5 } from '../utils/md5';
import { baseNameOf, isConfigPath, parentPathOf, syncFilter } from '../utils/path';
import { reserveCopies } from './effects';
import { buildSyncPlan } from './planner';
import type { SyncContext } from './prepare';
import { lookupTargetFile } from './target-file';

export async function prepareFile(options: SyncContext, state: SyncState, path: string, copyDate: Date) {
	const { vault } = options.app;
	const { configDir } = vault;
	const source = vault.getFileByPath(path);
	if (!source) throw new Error('Local file unavailable. Preview vault sync to review moves and deletions.');
	const content = await vault.readBinary(source);
	const file = {
		path, type: 'file' as const, mtime: source.stat.mtime, size: content.byteLength,
		md5: md5(content), isConfig: isConfigPath(path, configDir),
	};
	const snapshot: LocalSnapshot = { files: { [path]: file }, folders: {} };
	if (!state.base[path]) {
		for (const entry of Object.values(state.base)) {
			if (entry.type === 'file' && entry.md5 === file.md5 && !vault.getFileByPath(entry.path))
				throw new Error('Possible local move. Preview vault sync to review it.');
		}
	}
	const { nodes, siblings, file: target } = await lookupTargetFile(options, state, path, true);
	if (target && (!target.md5 || !target.modifiedTime))
		throw new Error('Cannot verify the Drive version. Preview vault sync to review it.');
	const selected = Object.fromEntries(nodes.map(node => [node.id, node]));
	const remote = buildRemoteSnapshot(state.rootFolderId, selected, () => true);
	state.remoteNodes = { ...state.remoteNodes, ...selected };
	const base = state.base[path] ? { [path]: state.base[path] } : {};
	// 祖先仅用于定位写入目标，不参与目录增删规划。
	const plan = buildSyncPlan(snapshot, base, { files: remote.snapshot.files, folders: {} }, {
		configDir, deviceName: options.settings.deviceName, copyDate,
	});
	const parent = parentPathOf(path);
	const conflict = target && plan.actions.some(a => a.kind === 'conflict');
	const sibling = conflict ? await reserveCopies(plan, vault, state, remote.snapshot, {
		paths: new Set(siblings.map(n => (parent ? parent + '/' : '') + n.name.normalize('NFC'))),
		includes: syncFilter(configDir, options.pluginId, options.settings),
		inspect: async copyPath => {
			const copy = await lookupTargetFile(options, state, copyPath);
			const local = vault.getFileByPath(copyPath);
			if (!local) throw new Error('Conflict copy changed. Preview vault sync to review it.');
			const { mtime, size } = local.stat;
			return {
				path: copyPath, remote: copy.nodes[copy.nodes.length - 1]!,
				local: { mtime, size, md5: md5(await vault.readBinary(local)) },
			};
		},
	}) : undefined;
	if (sibling) state.remoteNodes[sibling.remote.id] = sibling.remote;
	const verifyTarget = async (copyPath?: string) => {
		const current = await lookupTargetFile(options, state, path, true);
		if (copyPath && current.siblings.some(n => n.name.normalize('NFC') === baseNameOf(copyPath)))
			throw new Error('Conflict copy destination changed. Preview vault sync again.');
		if (sibling) {
			const copies = current.siblings.filter(n => n.name.normalize('NFC') === baseNameOf(sibling.path));
			if (copies.length !== 1 || !sameRemote(sibling.remote, copies[0]!))
				throw new Error('Conflict copy changed. Preview vault sync to review it.');
		}
		if (current.nodes.length !== nodes.length || nodes.some((node, i) => {
			const actual = current.nodes[i]!;
			return !sameRemote(node, actual) || node.version !== actual.version || node.size !== actual.size;
		})) throw new Error('Drive path or version changed. Preview vault sync again.');
	};
	const checkpoint = { token: state.changesPageToken, verified: true, dirty: false, folderName: state.target!.folderName };
	const targetFile = { nodes: sibling ? [...nodes, sibling.remote] : nodes, sibling, verifyTarget };
	return { state, snapshot, checkpoint, plan, remote, targetFile, initial: false, receivePlan: undefined, resumePath: undefined };
}
