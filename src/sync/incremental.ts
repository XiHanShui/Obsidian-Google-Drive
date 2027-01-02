import { remoteFileAt } from '../drive/tree';
import type { LocalSnapshot, RemoteNode, RemoteSnapshot, SyncState } from '../types';
import { BOOTSTRAP_SNAPSHOT_NAME } from '../utils/path';

function isRootBootstrapSnapshot(node: RemoteNode, rootFolderId: string): boolean {
	return node.type === 'file' && node.parentId === rootFolderId && node.name === BOOTSTRAP_SNAPSHOT_NAME;
}

// 三份目录结构完全一致时，只需将元数据变化的文件交给同一个三方规划器。
export function changedFiles(state: SyncState, local: LocalSnapshot) {
	const { base, remoteNodes, rootFolderId } = state;
	const count = Object.keys(base).length;
	let remoteCount = 0;
	for (const id in remoteNodes) {
		const node = remoteNodes[id];
		if (node && isRootBootstrapSnapshot(node, rootFolderId)) continue;
		remoteCount++;
	}
	if (
		count !== remoteCount ||
		count !== Object.keys(local.files).length + Object.keys(local.folders).length
	)
		return;
	const subset: LocalSnapshot = {
		files: Object.create(null) as LocalSnapshot['files'],
		folders: Object.create(null) as LocalSnapshot['folders'],
	};
	const remote: RemoteSnapshot = {
		files: Object.create(null) as RemoteSnapshot['files'],
		folders: Object.create(null) as RemoteSnapshot['folders'],
	};
	const previous = Object.create(null) as SyncState['base'];
	for (const path in base) {
		const b = base[path]!;
		const node = remoteNodes[b.id];
		const slash = path.lastIndexOf('/');
		const parent = slash < 0 ? undefined : base[path.slice(0, slash)];
		if (
			!node ||
			node.trashed ||
			node.id !== b.id ||
			b.path !== path ||
			node.type !== b.type ||
			node.name !== path.slice(slash + 1) ||
			node.parentId !== b.parentId ||
			(slash < 0 ? b.parentId !== rootFolderId : parent?.type !== 'folder' || parent.id !== b.parentId)
		)
			return;
		if (node.type === 'folder') {
			if (!local.folders[path]) return;
			continue;
		}
		const file = local.files[path];
		if (!file || !b.md5 || node.md5 !== b.md5 || node.modifiedTime !== b.remoteModifiedTime) return;
		if (file.mtime === b.localMtime && file.size === b.localSize && file.md5 === b.md5) continue;
		subset.files[path] = file;
		remote.files[path] = remoteFileAt(node, path);
		previous[path] = b;
	}
	return { local: subset, base: previous, remote };
}
