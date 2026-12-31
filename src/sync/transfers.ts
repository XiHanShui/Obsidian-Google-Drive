import type { GoogleDriveClient } from '../drive/client';
import type { LocalFileEntry, RemoteFileEntry, RemoteNode, SyncAction, SyncState } from '../types';
import { md5 } from '../utils/md5';
import { baseNameOf, inferMimeType, parentPathOf } from '../utils/path';
import { verifyCopyDestination } from './conflict-copies';
import { requireRoot } from './remote';
import type { localFiles } from './local';

export function rememberFile(
	state: SyncState,
	path: string,
	remote: RemoteFileEntry | RemoteNode,
	local: { mtime: number; size: number; md5: string },
) {
	if (remote.md5 && remote.md5 !== local.md5) throw new Error('Drive content changed: ' + path);
	state.base[path] = {
		id: remote.id,
		parentId: remote.parentId,
		type: 'file',
		path,
		localMtime: local.mtime,
		localSize: local.size,
		md5: local.md5,
		remoteModifiedTime: remote.modifiedTime,
	};
}

export function transfers(
	state: SyncState,
	drive: GoogleDriveClient,
	local: ReturnType<typeof localFiles>,
	ensureFolder: (path: string) => Promise<string>,
	check: () => void,
	verifyTarget?: (copyPath?: string) => Promise<void>,
) {
	async function fetchFile(remote: RemoteFileEntry) {
		check();
		const content = await drive.downloadFile(remote.id);
		check();
		const hash = md5(content);
		if (remote.md5 && hash !== remote.md5) throw new Error('Download checksum mismatch: ' + remote.path);
		return { content, hash, mtime: Date.parse(remote.modifiedTime) || Date.now() };
	}

	async function download({ remote, isConfig, configResolution }: Extract<SyncAction, { kind: 'download' }>) {
		if (state.pendingMerge && !remote.md5) throw new Error('Missing Drive checksum. Retry downloads later.');
		const { content, hash, mtime } = await fetchFile(remote);
		if (verifyTarget) await verifyTarget();
		if (configResolution) await drive.requireUnchanged(state.remoteNodes[remote.id]!);
		const stat = await local.writeLocalBinary(remote.path, content, mtime, isConfig);
		rememberFile(state, remote.path, remote, { ...stat, md5: hash });
	}

	async function upload(
		file: LocalFileEntry, id?: string,
		{ verifyRoot, verifyCopy }: { verifyRoot?: boolean; verifyCopy?: () => Promise<void> } = {},
	) {
		const { path, isConfig, mtime } = file;
		const parent = id ? '' : await ensureFolder(parentPathOf(path));
		if (verifyTarget) await verifyTarget();
		if (id && !verifyTarget) {
			const expected = state.remoteNodes[id];
			if (!expected) throw new Error('Missing Drive metadata.');
			if (verifyRoot) {
				await Promise.all([requireRoot(drive, state.rootFolderId), drive.requireUnchanged(expected)]);
			} else await drive.requireUnchanged(expected);
			if (isConfig) await local.verify(path);
		}
		if (verifyCopy) await verifyCopy();
		const content = await local.readLocalBinary(path, isConfig);
		if (md5(content) !== file.md5) throw new Error('Local content changed: ' + path);
		check();
		const mime = inferMimeType(path);
		const node = id
			? await drive.updateFile(id, content, mime, mtime)
			: await drive.uploadFile(baseNameOf(path), parent, content, mime, mtime);
		rememberFile(state, path, node, file);
		state.remoteNodes[node.id] = node;
	}

	async function create(path: string, content: ArrayBuffer, stat: { mtime: number; size: number }, hash: string) {
		const parent = await ensureFolder(parentPathOf(path));
		if (verifyTarget) await verifyTarget(path);
		else verifyCopyDestination(await drive.listChildren(parent), path);
		check();
		const node = await drive.uploadFile(baseNameOf(path), parent, content, inferMimeType(path), stat.mtime);
		rememberFile(state, path, node, { ...stat, md5: hash });
		state.remoteNodes[node.id] = node;
		return node;
	}

	return { download, upload, fetchFile, create };
}
