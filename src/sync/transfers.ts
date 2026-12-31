import type { GoogleDriveClient } from '../drive/client';
import type { LocalFileEntry, RemoteFileEntry, RemoteNode, SyncAction, SyncResult, SyncState } from '../types';
import { md5 } from '../utils/md5';
import { baseNameOf, inferMimeType, parentPathOf } from '../utils/path';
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

	async function upload(file: LocalFileEntry, id?: string, verifyRoot = false) {
		const { path, isConfig, mtime } = file;
		const parent = id ? '' : await ensureFolder(parentPathOf(path));
		if (verifyTarget) await verifyTarget();
		const content = await local.readLocalBinary(path, isConfig);
		if (md5(content) !== file.md5) throw new Error('Local content changed: ' + path);
		if (id && !verifyTarget) {
			const expected = state.remoteNodes[id];
			if (!expected) throw new Error('Missing Drive metadata.');
			if (verifyRoot) {
				await Promise.all([requireRoot(drive, state.rootFolderId), drive.requireUnchanged(expected)]);
			} else await drive.requireUnchanged(expected);
			if (isConfig) await local.verify(path);
		}
		check();
		const mime = inferMimeType(path);
		const node = id
			? await drive.updateFile(id, content, mime, mtime)
			: await drive.uploadFile(baseNameOf(path), parent, content, mime, mtime);
		rememberFile(state, path, node, file);
		state.remoteNodes[node.id] = node;
	}

	async function conflict(action: Extract<SyncAction, { kind: 'conflict' }>, result: SyncResult) {
		const { local: file, remote, copyPath: path, reuse, copyId } = action;
		if (file.isConfig || !path) throw new Error('Configuration conflict. Review both copies before syncing.');
		const { content, hash, mtime } = reuse
			? { content: await local.readLocalBinary(reuse, false), hash: remote.md5, mtime: Date.parse(remote.modifiedTime) || Date.now() }
			: await fetchFile(remote);
		if (reuse && md5(content) !== hash) throw new Error('Recovery copy changed. Preview again.');
		if (verifyTarget) {
			await verifyTarget(copyId ? undefined : path);
			await local.verify(file.path);
		}
		if (copyId) {
			await drive.requireUnchanged(state.remoteNodes[copyId]!);
			return;
		}
		if (!reuse) result.downloads++;
		if (state.base[path]) throw new Error('Conflict copy exists: ' + path);
		const stat = reuse === path
			? { mtime, size: content.byteLength }
			: reuse ? await local.moveRecovery(reuse, path)
				: await local.writeLocalBinary(path, content, mtime, false, true);
		if (reuse && reuse !== path) {
			result.moves++;
			result.movedItems++;
		}
		if (reuse !== path) result.conflicts.push(path);
		(state.recoveryCopies ??= {})[remote.id] = { path, md5: hash, modifiedTime: remote.modifiedTime };
		const parent = await ensureFolder(parentPathOf(path));
		if (verifyTarget) await verifyTarget(path);
		check();
		const copy = await drive.uploadFile(
			baseNameOf(path),
			parent,
			content,
			inferMimeType(path),
			stat.mtime,
		);
		rememberFile(state, path, copy, { ...stat, md5: hash });
		state.remoteNodes[copy.id] = copy;
		result.uploads++;
		// 原件更新失败后，只能复用与该 Drive 版本匹配且两端仍可验证的副本。
		state.recoveryCopies[remote.id]!.copyId = copy.id;
	}

	return { download, upload, conflict };
}
