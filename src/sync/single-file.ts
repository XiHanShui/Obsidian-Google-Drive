import { sameRemote } from '../drive/client';
import { buildRemoteSnapshot } from '../drive/tree';
import type { LocalSnapshot, SyncState } from '../types';
import { md5 } from '../utils/md5';
import { baseNameOf, isConfigPath, parentPathOf, syncFilter } from '../utils/path';
import { reserveCopies } from './effects';
import { buildSyncPlan } from './planner';
import type { SyncExecutorOptions } from './prepare';
import { lookupTargetFile } from './target-file';

export async function prepareFile(options: SyncExecutorOptions, state: SyncState, path: string, copyDate: Date) {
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
	if (target && plan.actions.some(a => a.kind === 'conflict')) {
		const parent = parentPathOf(path);
		const reserved = new Set(siblings.map(n => (parent ? parent + '/' : '') + n.name.normalize('NFC')));
		const saved = state.recoveryCopies?.[target.id];
		let pending: string | undefined;
		if (saved && saved.path !== path && saved.md5 === target.md5 && saved.modifiedTime === target.modifiedTime &&
			parentPathOf(saved.path) === parent && syncFilter(configDir, options.pluginId, options.settings)(saved.path, 'file')) {
			if (saved.copyId || reserved.has(saved.path)) {
				// 上传响应丢失时，单文件计划只额外核对已预留的副本，不扫描无关文件。
				const copy = await lookupTargetFile(options, state, saved.path);
				const sibling = vault.getFileByPath(saved.path);
				if (!copy.file || !sibling || copy.file.md5 !== saved.md5 ||
					copy.file.id === target.id || (saved.copyId && saved.copyId !== copy.file.id) ||
					state.base[saved.path]?.id !== saved.copyId || md5(await vault.readBinary(sibling)) !== saved.md5)
					throw new Error('Conflict copy changed. Preview vault sync to review it.');
				state.remoteNodes[copy.file.id] = copy.nodes[copy.nodes.length - 1]!;
				remote.snapshot.files[saved.path] = copy.file;
				if (!saved.copyId) plan.actions.push({
					kind: 'converge', path: saved.path, remote: copy.file,
					local: { ...file, path: saved.path, md5: saved.md5, mtime: sibling.stat.mtime, size: sibling.stat.size },
				});
			} else if (!state.base[saved.path]) pending = saved.path;
		}
		await reserveCopies(plan, vault, state, remote.snapshot, reserved, pending);
	}
	const verifyTarget = async (copyPath?: string) => {
		const current = await lookupTargetFile(options, state, path, true);
		if (copyPath && current.siblings.some(n => n.name.normalize('NFC') === baseNameOf(copyPath)))
			throw new Error('Conflict copy destination changed. Preview vault sync again.');
		if (current.nodes.length !== nodes.length || nodes.some((node, i) => {
			const actual = current.nodes[i]!;
			return !sameRemote(node, actual) || node.version !== actual.version || node.size !== actual.size;
		})) throw new Error('Drive path or version changed. Preview vault sync again.');
	};
	const checkpoint = { token: state.changesPageToken, verified: true, dirty: false, folderName: state.target!.folderName };
	return { state, snapshot, checkpoint, plan, remote, targetFile: { nodes, verifyTarget }, initial: false, receivePlan: undefined, resumePath: undefined };
}
