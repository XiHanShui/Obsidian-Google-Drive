import type { App } from 'obsidian';
import type { GoogleDriveClient } from '../drive/client';
import type { RemoteFileEntry } from '../types';
import { md5 } from '../utils/md5';
import { RECOVERY_DIR, recoveryPath, syncFilter } from '../utils/path';
import type { SyncExecutorOptions } from './prepare';
import { fetchRemote, remoteTree, requireRoot } from './remote';

export async function cloudFile(options: SyncExecutorOptions, path: string) {
	const { app, store, drive, settings, pluginId, accountId, signal } = options;
	const state = await store.load();
	const vaultName = app.vault.getName();
	const filter = syncFilter(app.vault.configDir, pluginId, { ...settings, pausedPaths: [] });
	if (!filter(path, 'file')) throw new Error('This file is excluded from sync.');
	await fetchRemote(state, drive, {
		accountId, clientId: settings.clientId, vaultName, scope: settings.oauthScope,
		folderName: settings.remoteFolderName.trim() || vaultName,
	}, false, false);
	await requireRoot(drive, state.rootFolderId);
	const remote = remoteTree(state, filter).snapshot.files[path];
	if (!remote) throw new Error('No accessible Drive copy at this path.');
	await drive.requireUnchanged(state.remoteNodes[remote.id]!);
	signal?.throwIfAborted();
	return remote;
}

export async function readCopy(drive: GoogleDriveClient, remote: RemoteFileEntry) {
	const data = await drive.downloadFile(remote.id);
	if (!remote.md5 || md5(data) !== remote.md5)
		throw new Error('Cannot verify this version. Check the file in Drive.');
	return data;
}

export async function saveRecoveryCopy(
	app: App, drive: GoogleDriveClient, remote: RemoteFileEntry, check: () => void, approvedPath?: string,
) {
	const { vault } = app;
	if (vault.configDir.toLowerCase() === RECOVERY_DIR.toLowerCase())
		throw new Error('The recovery destination is the configuration directory.');
	const data = await readCopy(drive, remote);
	check();
	if (!await vault.adapter.exists(RECOVERY_DIR)) {
		check();
		await vault.createFolder(RECOVERY_DIR);
	}
	const preferred = approvedPath ?? recoveryPath(remote.path);
	let path = preferred;
	for (let n = 2; await vault.adapter.exists(path); n++) {
		check();
		if (approvedPath) throw new Error('Recovery destination changed. Preview again.');
		path = RECOVERY_DIR + '/' + n + '-' + preferred.slice(RECOVERY_DIR.length + 1);
	}
	check();
	await vault.createBinary(path, data);
	return path;
}
