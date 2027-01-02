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
import { ancestorDirsOf, baseNameOf, BOOTSTRAP_SNAPSHOT_NAME } from '../utils/path';
import type { SyncContext } from './prepare';

// 仅限可直接向用户展示的检查提示，不携带原始响应或异常。
export class SyncCheckError extends Error {}

export const ROOT_ERROR =
	'Drive folder unavailable or target changed. Check your account and folder before resetting the index.';

export async function requireRoot(drive: GoogleDriveClient, root: string) {
	const folder = await drive.verifyFolderExists(root);
	if (!folder) throw new SyncCheckError(ROOT_ERROR);
	return folder.name;
}

function groupByParent(nodes: SyncState['remoteNodes']) {
	const children = new Map<string, RemoteNode[]>();
	for (const node of Object.values(nodes)) {
		if (node.trashed || !node.parentId) continue;
		const group = children.get(node.parentId);
		if (group) group.push(node);
		else children.set(node.parentId, [node]);
	}
	return children;
}

// 只保留能沿父链追溯到本库的节点，保留库内被忽略的子项以保护父目录。
function reachable(root: string, nodes: SyncState['remoteNodes']) {
	const children = groupByParent(nodes);
	const result: SyncState['remoteNodes'] = {};
	const queue = [root];
	for (const id of queue) {
		for (const node of children.get(id) ?? []) {
			if (node.id === root || result[node.id]) continue;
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

function isRootBootstrapSnapshot(name: string | undefined, parentId: string | undefined, root: string): boolean {
	return name === BOOTSTRAP_SNAPSHOT_NAME && parentId === root;
}

function affectsVault(change: DriveChangeItem, root: string, nodes: SyncState['remoteNodes']) {
	const node = nodes[change.fileId];
	if (!node) {
		const parent = change.file?.parents?.[0];
		if (isRootBootstrapSnapshot(change.file?.name, parent, root)) return false;
		return Boolean(parent && (parent === root || nodes[parent]));
	}
	if (
		isRootBootstrapSnapshot(node.name, node.parentId, root) &&
		(!change.file || isRootBootstrapSnapshot(change.file.name, change.file.parents?.[0], root))
	) {
		return false;
	}
	if (change.removed || !change.file) return true;
	const actual = toRemoteNode(change.file);
	return actual.version !== node.version || actual.size !== node.size || !sameRemote(node, actual);
}

async function applyIncremental(
	drive: GoogleDriveClient, root: string, old: SyncState['remoteNodes'],
	changes: readonly DriveChangeItem[], ancestors?: ReadonlySet<string>,
) {
	if (changes.some((c) => c.fileId === root && (c.removed || !c.file || c.file.trashed)))
		throw new SyncCheckError(ROOT_ERROR);
	if (!changes.some((change) => affectsVault(change, root, old))) return { current: old, dirty: false };
	const current = reachable(root, applyChangesToNodes(old, changes));
	// 移入已有目录时，子文件未必逐个出现在增量列表中。
	for (const node of Object.values(current)) {
		if (node.type === 'folder' && !old[node.id] && (node.parentId === root || old[node.parentId]) &&
			(!ancestors || ancestors.has(node.name.normalize('NFC'))))
			Object.assign(current, await drive.listSubtree(node.id));
	}
	return { current, dirty: true };
}

export async function resolveRemoteTarget(
	{ drive, settings, accountId, app, signal }: SyncContext, state: SyncState, path: string, allowNew = false,
) {
	if (!matchesTarget(state, syncTarget(settings, app.vault.getName(), accountId))) throw new SyncCheckError(ROOT_ERROR);
	const root = state.rootFolderId;
	const ancestors = ancestorDirsOf(path);
	const candidates = state.changesPageToken
		? (await applyIncremental(drive, root, state.remoteNodes, (await drive.listChanges(state.changesPageToken)).changes, new Set(ancestors.map(baseNameOf)))).current
		: (await requireRoot(drive, root), await drive.listSubtree(root));
	signal?.throwIfAborted();
	const byParent = groupByParent(candidates);
	let parent = root;
	const nodes: RemoteNode[] = [];
	let siblings: RemoteNode[] = [];
	const locations = new Map(Object.values(state.base).map((entry) => [entry.id, entry.path]));
	for (const part of [...ancestors, path]) {
		const name = baseNameOf(part);
		siblings = byParent.get(parent) ?? [];
		const matches = siblings.filter((n) => n.name.normalize('NFC') === name);
		const item = matches[0];
		const known = Object.prototype.hasOwnProperty.call(state.base, part) ? state.base[part] : undefined;
		if (allowNew && part === path && !known && !matches.length) {
			if (Object.values(state.remoteNodes).some((n) => n.parentId === parent && n.name.normalize('NFC') === name))
				throw new Error('Drive file unavailable. Check access and preview vault sync.');
			return { node: undefined, nodes, siblings };
		}
		if (matches.length !== 1 || !item?.id || item.trashed || item.parentId !== parent || item.type !== (part === path ? 'file' : 'folder'))
			throw new Error('Drive path missing or ambiguous. Preview vault sync to review it.');
		if ((known && (known.id !== item.id || known.type !== item.type || known.parentId !== parent)) ||
			(locations.has(item.id) && locations.get(item.id) !== part))
			throw new Error('Drive path moved or replaced. Preview vault sync to review it.');
		nodes.push(item);
		parent = item.id;
	}
	return { node: nodes[nodes.length - 1]!, nodes, siblings };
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
		const applied = await applyIncremental(drive, root, state.remoteNodes, changes);
		if (applied.dirty) dirty = true;
		trashed = await verifyMissing(drive, state, applied.current, changes, filter);
		state.remoteNodes = applied.current;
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
