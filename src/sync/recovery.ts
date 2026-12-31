import type { App } from 'obsidian';
import type { GoogleDriveClient } from '../drive/client';
import type { RemoteFileEntry } from '../types';
import { md5 } from '../utils/md5';
import { RECOVERY_DIR, recoveryPath, syncFilter } from '../utils/path';
import type { SyncExecutorOptions } from './prepare';
import { lookupTargetFile } from './target-file';

export async function cloudFile(options: SyncExecutorOptions, path: string) {
	const { app, store, settings, pluginId } = options;
	const filter = syncFilter(app.vault.configDir, pluginId, { ...settings, pausedPaths: [] });
	if (!filter(path, 'file')) throw new Error('This file is excluded from sync.');
	const { file } = await lookupTargetFile(options, await store.load(), path);
	if (!file) throw new Error('Drive file missing. Preview vault sync.');
	return file;
}

async function readCopy(drive: GoogleDriveClient, remote: RemoteFileEntry) {
	const data = await drive.downloadFile(remote.id);
	if (!remote.md5 || md5(data) !== remote.md5)
		throw new Error('Cannot verify this version. Check the file in Drive.');
	return data;
}

export async function readCurrentCopy(options: SyncExecutorOptions, remote: RemoteFileEntry & { version?: string }) {
	const data = await readCopy(options.drive, remote);
	const current = await cloudFile(options, remote.path);
	if (!remote.modifiedTime || remote.version !== current.version || current.id !== remote.id || current.parentId !== remote.parentId ||
		current.modifiedTime !== remote.modifiedTime || current.md5 !== remote.md5 || current.size !== data.byteLength)
		throw new Error('Drive version changed. Preview again.');
	return data;
}

export async function saveRecoveryCopy(
	app: App, drive: GoogleDriveClient, remote: RemoteFileEntry, check: () => void, approvedPath?: string,
) {
	return writeRecoveryCopy(app, remote.path, await readCopy(drive, remote), check, approvedPath);
}

export async function writeRecoveryCopy(
	app: App, source: string, data: ArrayBuffer, check: () => void, approvedPath?: string,
) {
	const { vault } = app;
	if (vault.configDir.toLowerCase() === RECOVERY_DIR.toLowerCase())
		throw new Error('The recovery destination is the configuration directory.');
	check();
	if (!await vault.adapter.exists(RECOVERY_DIR)) {
		check();
		await vault.createFolder(RECOVERY_DIR);
	}
	const preferred = approvedPath ?? recoveryPath(source);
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
