import type { GoogleDriveClient } from '../drive/client';
import type { LocalFileEntry, RemoteFileEntry, RemoteNode, SyncAction, SyncState } from '../types';
import { md5 } from '../utils/md5';
import { baseNameOf, inferMimeType, parentPathOf } from '../utils/path';
import type { localFiles } from './local';
import { needsRevisionCheck, rescueConcurrentRevision } from './revisions-rescue';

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
	markdown?: import('./markdown').MarkdownBases,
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
		if (configResolution) await drive.requireUnchanged(state.remoteNodes[remote.id]!);
		const stat = await local.writeLocalBinary(remote.path, content, mtime, isConfig);
		rememberFile(state, remote.path, remote, { ...stat, md5: hash });
		if (!isConfig) markdown?.remember(remote.path, hash, content);
	}

	async function upload(
		file: LocalFileEntry, id?: string,
		{ optimistic, verifyCopy }: {
			optimistic?: { deviceName: string; onRescued: (copyPath: string) => void };
			verifyCopy?: () => Promise<void>;
		} = {},
	) {
		const { path, isConfig, mtime } = file;
		const parent = id ? '' : await ensureFolder(parentPathOf(path));
		const expected = id ? state.remoteNodes[id] : undefined;
		if (id) {
			if (!expected) throw new Error('Missing Drive metadata.');
			if (!optimistic || isConfig) {
				await drive.requireUnchanged(expected);
				if (isConfig) await local.verify(path);
			}
		}
		if (verifyCopy) await verifyCopy();
		const content = await local.readLocalBinary(path, isConfig);
		if (md5(content) !== file.md5) throw new Error('Local content changed: ' + path);
		check();
		const mime = inferMimeType(path);
		const node = id
			? await drive.updateFile(id, content, mime, mtime)
			: await drive.uploadFile(baseNameOf(path), parent, content, mime, mtime);
		if (id && node.trashed) throw new Error('Drive item trashed during sync: ' + path);
		if (id && optimistic && expected && !isConfig && needsRevisionCheck(expected.version, node.version)) {
			const rescuedPath = await rescueConcurrentRevision({
				drive,
				state,
				local,
				ensureFolder,
				remember: (copyPath, copyNode, stat) => rememberFile(state, copyPath, copyNode, stat),
				file,
				expected,
				updated: node,
				deviceName: optimistic.deviceName,
				check,
			});
			if (rescuedPath) optimistic.onRescued(rescuedPath);
		}
		rememberFile(state, path, node, file);
		if (!isConfig) markdown?.remember(path, file.md5, content);
		state.remoteNodes[node.id] = node;
	}

	async function copyRemote(sourceId: string, path: string, parentId?: string) {
		const parent = parentId || await ensureFolder(parentPathOf(path));
		check();
		return drive.copyFile(sourceId, baseNameOf(path), parent);
	}

	return { download, upload, fetchFile, copyRemote };
}
