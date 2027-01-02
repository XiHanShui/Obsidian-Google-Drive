import { refreshReceiptPaths } from './receive-only';
import { refreshRecoveryEvidence } from './conflict-copies';
import { sameRemote, type GoogleDriveClient } from '../drive/client';
import {
	applyChangesToNodes,
	buildRemoteSnapshot,
	toRemoteNode,
	type DriveChangeItem,
} from '../drive/tree';
import type { PluginSettings, SyncState, SyncTarget, RemoteNode } from '../types';

// 仅限可直接向用户展示的检查提示，不携带原始响应或异常。
export class SyncCheckError extends Error {}

export const ROOT_ERROR =
	'Drive folder unavailable or target changed. Check your account and folder before resetting the index.';

export async function requireRoot(drive: GoogleDriveClient, root: string) {
	const folder = await drive.verifyFolderExists(root);
	if (!folder) throw new SyncCheckError(ROOT_ERROR);
	return folder.name;
}

// 只保留能沿父链追溯到本库的节点，保留库内被忽略的子项以保护父目录。
function reachable(root: string, nodes: SyncState['remoteNodes']) {
	const children = new Map<string, RemoteNode[]>();
	for (const node of Object.values(nodes)) {
		const group = children.get(node.parentId) ?? [];
		group.push(node);
		children.set(node.parentId, group);
	}
	const result: SyncState['remoteNodes'] = {};
	const queue = [root];
	for (const id of queue) {
		for (const node of children.get(id) ?? []) {
			if (node.trashed || node.id === root || result[node.id]) continue;
			result[node.id] = node;
			if (node.type === 'folder') queue.push(node.id);
		}
	}
	return result;
}

// removed 也可能表示权限被收回。只有明确进入回收站才允许传播删除。
async function verifyMissing(
	drive: GoogleDriveClient,
	state: SyncState,
	current: SyncState['remoteNodes'],
	changes?: DriveChangeItem[],
	filter?: (path: string, kind: RemoteNode['type']) => boolean,
) {
	const trashed = new Map<string, RemoteNode>();
	let last: Map<string, DriveChangeItem> | undefined;
	for (const path in state.base) {
		const entry = state.base[path]!;
		if (current[entry.id]) {
			delete entry.verifiedTrash;
			continue;
		}
		last ??= new Map(changes?.map((change) => [change.fileId, change]));
		const event = last.get(entry.id);
		if (!event?.removed && event?.file?.trashed && event.file.id === entry.id) {
			trashed.set(path, toRemoteNode(event.file));
			entry.verifiedTrash = true;
			continue;
		}
		// 仅排除期间复用回收证据。重新纳入、全扫或有新事件时重新核对。
		if (changes && !event && entry.verifiedTrash && filter && !filter(path, entry.type)) continue;
		// 父目录被回收不证明子项也被回收。移出库或失去访问权时必须保留本地文件。
		if (!event) {
			const actual = await drive.getNode(entry.id);
			if (actual.id === entry.id && actual.trashed) {
				trashed.set(path, actual);
				entry.verifiedTrash = true;
				continue;
			}
		}
		throw new SyncCheckError('Drive item unavailable. Check access and location before syncing: ' + path);
	}
	return trashed;
}

function affectsVault(change: DriveChangeItem, state: SyncState) {
	const node = state.remoteNodes[change.fileId];
	if (!node) {
		const parent = change.file?.parents?.[0];
		return Boolean(parent && (parent === state.rootFolderId || state.remoteNodes[parent]));
	}
	if (change.removed || !change.file) return true;
	const actual = toRemoteNode(change.file);
	return actual.version !== node.version || actual.size !== node.size || !sameRemote(node, actual);
}

export function syncTarget(settings: PluginSettings, vaultName: string, accountId: string): SyncTarget {
	return {
		vaultName, accountId, clientId: settings.clientId, scope: settings.oauthScope,
		folderName: settings.remoteFolderName.trim() || vaultName,
	};
}

export function matchesTarget(state: SyncState, target: SyncTarget) {
	const previous = state.target;
	return Boolean(state.rootFolderId && previous && previous.accountId && previous.accountId === target.accountId &&
		previous.vaultName === target.vaultName && previous.folderName === target.folderName &&
		previous.clientId === target.clientId && previous.scope === target.scope);
}

export async function fetchRemote(
	state: SyncState,
	drive: GoogleDriveClient,
	target: SyncTarget,
	force: boolean,
	allowInitial: boolean,
	filter?: (path: string, kind: RemoteNode['type']) => boolean,
) {
	const previous = state.target;
	if (state.rootFolderId) {
		if (!matchesTarget(state, target)) throw new SyncCheckError(ROOT_ERROR);
	} else {
		if (!allowInitial) throw new Error('Run sync manually to bind this vault first.');
		state.rootFolderId = await drive.findRootFolder(target.folderName);
		state.target = target;
		if (!state.rootFolderId) return { token: '', dirty: true, verified: false };
	}
	const previousNodes = state.remoteNodes;
	const root = state.rootFolderId;
	let token: string;
	let trashed: Map<string, RemoteNode>;
	let dirty = force || !state.changesPageToken || !previous;
	let verified = false;
	let folderName: string | undefined;
	if (dirty) {
		folderName = await requireRoot(drive, root);
		verified = true;
		token = await drive.getStartPageToken();
		const current = await drive.listSubtree(root, { flatScope: target.scope === 'drive.file' });
		trashed = await verifyMissing(drive, state, current);
		state.remoteNodes = current;
	} else {
		const { changes, newStartPageToken } = await drive.listChanges(state.changesPageToken);
		token = newStartPageToken;
		if (changes.some((c) => c.fileId === root && (c.removed || !c.file || c.file.trashed)))
			throw new SyncCheckError(ROOT_ERROR);
		const old = state.remoteNodes;
		let current = old;
		if (changes.some((change) => affectsVault(change, state))) {
			current = reachable(root, applyChangesToNodes(old, changes));
			// 移入已有目录时，子文件未必逐个出现在增量列表中。
			for (const node of Object.values(current)) {
				if (node.type === 'folder' && !old[node.id] && (node.parentId === root || old[node.parentId])) {
					Object.assign(current, await drive.listSubtree(node.id));
				}
			}
			dirty = true;
		}
		trashed = await verifyMissing(drive, state, current, changes, filter);
		state.remoteNodes = current;
	}
	refreshReceiptPaths(state, previousNodes);
	refreshRecoveryEvidence(state, previousNodes);
	if (!token || !root) throw new Error('Missing Drive checkpoint or root.');
	return { token, dirty, verified, folderName, trashed };
}

export function remoteTree(
	state: SyncState,
	filter: (path: string, kind: 'file' | 'folder') => boolean,
) {
	const tree = buildRemoteSnapshot(state.rootFolderId, state.remoteNodes, filter);
	if (tree.duplicatePaths.length)
		throw new SyncCheckError(
			'Resolve duplicate names in Drive first: ' + tree.duplicatePaths.slice(0, 5).join(', '),
		);
	for (const entry of Object.values(state.base)) {
		if (
			filter(entry.path, entry.type) &&
			state.remoteNodes[entry.id] &&
			!tree.activeNodeIds.has(entry.id)
		)
			throw new SyncCheckError('Drive item moved under an excluded path: ' + entry.path);
	}
	return tree;
}
