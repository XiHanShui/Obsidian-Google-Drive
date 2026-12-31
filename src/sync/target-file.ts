import { remoteFileAt } from '../drive/tree';
import type { RemoteNode, SyncState } from '../types';
import { ancestorDirsOf, baseNameOf } from '../utils/path';
import type { SyncExecutorOptions } from './prepare';
import { matchesTarget, requireRoot, ROOT_ERROR } from './remote';

export async function lookupTargetFile(options: SyncExecutorOptions, state: SyncState, path: string) {
	const { drive, settings, accountId, app, signal } = options;
	const vaultName = app.vault.getName();
	if (!matchesTarget(state, {
		accountId, clientId: settings.clientId, vaultName, scope: settings.oauthScope,
		folderName: settings.remoteFolderName.trim() || vaultName,
	})) throw new Error(ROOT_ERROR);
	let parent = state.rootFolderId;
	await requireRoot(drive, parent);
	const nodes: RemoteNode[] = [];
	const locations = new Map(Object.values(state.base).map(entry => [entry.id, entry.path]));
	for (const part of [...ancestorDirsOf(path), path]) {
		const name = baseNameOf(part);
		// Drive 同一层允许重名，规范化后仍需确认唯一性。
		const matches = (await drive.listChildren(parent)).filter(node => node.name.normalize('NFC') === name);
		const item = matches[0];
		if (matches.length !== 1 || !item?.id || item.trashed || item.parentId !== parent ||
			item.type !== (part === path ? 'file' : 'folder'))
			throw new Error('Drive path missing or ambiguous. Preview vault sync to review it.');
		const known = Object.prototype.hasOwnProperty.call(state.base, part) ? state.base[part] : undefined;
		if ((known && (known.id !== item.id || known.type !== item.type || known.parentId !== parent)) ||
			(locations.has(item.id) && locations.get(item.id) !== part))
			throw new Error('Drive path moved or replaced. Preview vault sync to review it.');
		await drive.requireUnchanged(item);
		nodes.push(item);
		parent = item.id;
	}
	signal?.throwIfAborted();
	const file = nodes[nodes.length - 1]!;
	return { file: { ...remoteFileAt(file, path), version: file.version }, nodes };
}
