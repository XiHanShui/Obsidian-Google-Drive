import type { GoogleDriveClient } from '../drive/client';
import type { RemoteSnapshot, SyncState } from '../types';
import { normalizeVaultPath, parentPathOf, baseNameOf } from '../utils/path';

export function remoteFolders(
	state: SyncState,
	remoteSnapshot: RemoteSnapshot,
	drive: GoogleDriveClient,
	check: () => void,
	folderCreated: () => void,
) {
	const remoteFolderIdByPath = new Map<string, string>();
	remoteFolderIdByPath.set('', state.rootFolderId);
	for (const folder of Object.values(remoteSnapshot.folders)) {
		remoteFolderIdByPath.set(folder.path, folder.id);
	}

	// 目录创建并发去重锁，防止并发上传同目录多个文件时在 Drive 建出重复文件夹
	const inFlightRemoteFolderCreations = new Map<string, Promise<string>>();

	const ensureRemoteFolder = async (folderPath: string): Promise<string> => {
		const norm = normalizeVaultPath(folderPath);
		if (!norm) return state.rootFolderId;
		const existing = remoteFolderIdByPath.get(norm);
		if (existing) return existing;

		const inflight = inFlightRemoteFolderCreations.get(norm);
		if (inflight) return inflight;

		const promise = (async () => {
			const parentId = await ensureRemoteFolder(parentPathOf(norm));
			check();
			const created = await drive.createFolder(baseNameOf(norm), parentId);
			folderCreated();
			remoteFolderIdByPath.set(norm, created.id);
			state.remoteNodes[created.id] = created;
			state.base[norm] = {
				id: created.id,
				parentId: created.parentId,
				type: 'folder',
				path: norm,
				localMtime: 0,
				localSize: 0,
				md5: '',
				remoteModifiedTime: created.modifiedTime,
			};
			return created.id;
		})().finally(() => {
			inFlightRemoteFolderCreations.delete(norm);
		});

		inFlightRemoteFolderCreations.set(norm, promise);
		return promise;
	};

	return ensureRemoteFolder;
}
