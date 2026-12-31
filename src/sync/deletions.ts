import type { DataAdapter } from 'obsidian';
import { sameRemote, type GoogleDriveClient } from '../drive/client';
import type { SyncAction, SyncState } from '../types';

type Trash = Extract<SyncAction, { kind: 'remoteTrash' }>;

export async function trashRemote(
	drive: GoogleDriveClient,
	state: SyncState,
	action: Trash,
	approved: Set<string>,
	adapter: Pick<DataAdapter, 'exists'>,
	check: () => void,
) {
	const { path, fileId, itemType } = action;
	const node = state.remoteNodes[fileId];
	if (!node) throw new Error('Missing remote entry: ' + path);
	let folders = itemType === 'folder' ? 1 : 0;
	const children = new Map<string, string>();
	if (itemType === 'folder') {
		for (const entry of Object.values(state.base)) {
			if (!entry.path.startsWith(path + '/')) continue;
			const key = entry.path + (entry.type === 'folder' ? '/' : '');
			if (!approved.has(key)) throw new Error('Protected child: ' + entry.path);
			if (entry.type === 'folder') folders++;
			children.set(entry.id, entry.path);
		}
		// 计划生成后另一端可能新增或修改文件，级联回收前重新核对完整子树。
		await verifyChildren(drive, state, fileId, path, children);
	}
	await drive.requireUnchanged(node);
	if (await adapter.exists(path)) throw new Error('Local path was restored.');
	check();
	await drive.trashFile(fileId);
	delete state.remoteNodes[fileId];
	delete state.base[path];
	for (const [id, child] of children) {
		delete state.remoteNodes[id];
		delete state.base[child];
	}
	return { items: children.size + 1, folders };
}

export async function verifyChildren(
	drive: GoogleDriveClient,
	state: SyncState,
	fileId: string,
	path: string,
	children: Map<string, string>,
) {
	const actual = await drive.listSubtree(fileId);
	if (
		Object.keys(actual).length !== children.size ||
		Object.values(actual).some((child) => {
			const expected = state.remoteNodes[child.id];
			return !children.has(child.id) || !expected || !sameRemote(expected, child);
		})
	)
		throw new Error('Drive folder changed during sync: ' + path);
}
