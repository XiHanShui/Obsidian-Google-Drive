import type { RemoteFileEntry, RemoteNode, RemoteSnapshot } from '../types';
import { ancestorDirsOf, normalizeVaultPath } from '../utils/path';

export const DRIVE_FOLDER_MIME = 'application/vnd.google-apps.folder';

export interface DriveApiFile {
	version?: string;
	headRevisionId?: string;
	id: string;
	name: string;
	parents?: string[];
	mimeType: string;
	md5Checksum?: string;
	modifiedTime?: string;
	size?: string;
	trashed?: boolean;
}

export interface DriveChangeItem {
	fileId: string;
	removed?: boolean;
	file?: DriveApiFile;
}

export function sameRemote(expected: RemoteNode, actual: RemoteNode) {
	return (
		actual.id === expected.id &&
		(expected.version === undefined || expected.version === actual.version) &&
		(expected.headRevisionId === undefined ||
			actual.headRevisionId === undefined ||
			expected.headRevisionId === actual.headRevisionId) &&
		actual.name === expected.name &&
		actual.parentId === expected.parentId &&
		actual.type === expected.type &&
		!actual.trashed &&
		actual.md5 === expected.md5 &&
		actual.modifiedTime === expected.modifiedTime
	);
}

export function toRemoteNode(file: DriveApiFile): RemoteNode {
	const node: RemoteNode = {
		id: file.id,
		version: file.version,
		name: file.name,
		parentId: file.parents?.[0] ?? '',
		type: file.mimeType === DRIVE_FOLDER_MIME ? 'folder' : 'file',
		md5: file.md5Checksum ?? '',
		modifiedTime: file.modifiedTime ?? '',
		size: file.size ? Number(file.size) : 0,
		trashed: Boolean(file.trashed),
	};
	if (file.headRevisionId !== undefined) node.headRevisionId = file.headRevisionId;
	return node;
}

/**
 * 将 Drive Changes API 返回的增量记录合入本地缓存的 remoteNodes 字典。
 */
export function applyChangesToNodes(
	currentNodes: Record<string, RemoteNode>,
	changes: readonly DriveChangeItem[],
): Record<string, RemoteNode> {
	const next: Record<string, RemoteNode> = { ...currentNodes };

	for (const change of changes) {
		if (change.removed || !change.file || change.file.trashed) {
			delete next[change.fileId];
			continue;
		}
		next[change.fileId] = toRemoteNode(change.file);
	}

	return next;
}

/**
 * 从 rootFolderId 沿 parentId 向下还原整棵 Vault 路径树。
 * - 自动忽略不属于 rootFolderId 子树的无关 Drive 节点
 * - 自动忽略被移入回收站的目录及其全部后代
 * - 标记同名节点，由同步入口阻止有歧义的写入
 */
export function buildRemoteSnapshot(
	rootFolderId: string,
	nodes: Record<string, RemoteNode>,
	pathFilter: (path: string, kind: 'file' | 'folder') => boolean,
): {
	snapshot: RemoteSnapshot;
	activeNodeIds: Set<string>;
	protectedFolders: Set<string>;
	duplicatePaths: string[];
} {
	const childrenByParent = new Map<string, RemoteNode[]>();
	for (const node of Object.values(nodes)) {
		if (node.trashed || !node.parentId) continue;
		const list = childrenByParent.get(node.parentId);
		if (list) list.push(node);
		else childrenByParent.set(node.parentId, [node]);
	}

	const snapshot: RemoteSnapshot = {
		files: Object.create(null) as RemoteSnapshot['files'],
		folders: Object.create(null) as RemoteSnapshot['folders'],
	};
	const protectedFolders = new Set<string>();
	const activeNodeIds = new Set<string>();
	const duplicatePaths: string[] = [];

	const queue: { parentId: string; prefix: string }[] = [{ parentId: rootFolderId, prefix: '' }];
	const visitedFolders = new Set<string>([rootFolderId]);

	for (const current of queue) {
		const children = childrenByParent.get(current.parentId) ?? [];
		for (const child of children) {
			const cleanName = child.name;
			if (!cleanName || /[\\/\0]/.test(cleanName) || cleanName === '.' || cleanName === '..') {
				throw new Error('Unsupported Drive name. Rename it before syncing.');
			}
			const relPath = normalizeVaultPath(current.prefix ? `${current.prefix}/${cleanName}` : cleanName);
			if (!relPath) continue;
			if (!pathFilter(relPath, child.type)) {
				for (const dir of ancestorDirsOf(relPath)) protectedFolders.add(dir);
				continue;
			}

			if (child.type === 'folder') {
				if (Object.prototype.hasOwnProperty.call(snapshot.folders, relPath)) {
					duplicatePaths.push(relPath);
				}
				snapshot.folders[relPath] = {
					id: child.id,
					parentId: child.parentId,
					path: relPath,
					type: 'folder',
					modifiedTime: child.modifiedTime,
				};
				activeNodeIds.add(child.id);
				if (!visitedFolders.has(child.id)) {
					visitedFolders.add(child.id);
					queue.push({ parentId: child.id, prefix: relPath });
				}
			} else {
				if (Object.prototype.hasOwnProperty.call(snapshot.files, relPath)) {
					duplicatePaths.push(relPath);
				}
				snapshot.files[relPath] = remoteFileAt(child, relPath);
				activeNodeIds.add(child.id);
			}
		}
	}

	return { snapshot, activeNodeIds, duplicatePaths, protectedFolders };
}

export function remoteFileAt(node: RemoteNode, path: string): RemoteFileEntry {
	const { id, parentId, md5, modifiedTime, size } = node;
	return { id, parentId, path, type: 'file', md5, modifiedTime, size };
}
