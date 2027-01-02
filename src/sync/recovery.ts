import type { App } from 'obsidian';
import type { GoogleDriveClient } from '../drive/client';
import { remoteFileAt } from '../drive/tree';
import type { RemoteFileEntry } from '../types';
import { md5 } from '../utils/md5';
import { writeRecoveryCopy } from './recovery-copy';
export { writeRecoveryCopy } from './recovery-copy';
import { syncFilter } from '../utils/path';
import type { SyncContext } from './prepare';
import { resolveRemoteTarget } from './remote';

export async function cloudFile(options: SyncContext, path: string) {
	const { app, drive, store, settings, pluginId, signal } = options;
	if (!syncFilter(app.vault.configDir, pluginId, { ...settings, pausedPaths: [] })(path, 'file'))
		throw new Error('This file is excluded from sync.');
	const { node } = await resolveRemoteTarget(options, await store.load(), path);
	if (!node) throw new Error('Drive file missing. Preview vault sync.');
	const verified = (await drive.requireUnchanged(node)) ?? node;
	signal?.throwIfAborted();
	return { ...remoteFileAt(verified, path), version: verified.version };
}

async function readCopy(drive: GoogleDriveClient, remote: RemoteFileEntry) {
	const data = await drive.downloadFile(remote.id);
	if (!remote.md5 || md5(data) !== remote.md5)
		throw new Error('Cannot verify this version. Check the file in Drive.');
	return data;
}

export async function readCurrentCopy(options: SyncContext, remote: RemoteFileEntry & { version?: string }) {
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

type Revision = import('../drive/client').DriveRevision;

export function canRestore(revision: Revision) {
	const size = Number(revision.size);
	return revision.keepForever === true && !!revision.md5Checksum && !!revision.id &&
		!!revision.size && Number.isSafeInteger(size) && size >= 0 && size <= 10 * 1024 * 1024;
}

export async function readRevision(options: SyncContext, file: RemoteFileEntry, id: string, revision: Revision) {
	if (id !== file.id || !canRestore(revision)) throw new Error('Revision unavailable.');
	const data = await options.drive.downloadRevision(id, revision.id);
	options.signal?.throwIfAborted();
	if (data.byteLength !== Number(revision.size) || md5(data) !== revision.md5Checksum)
		throw new Error('Revision checksum mismatch.');
	const current = await cloudFile(options, file.path);
	if (current.id !== id || current.parentId !== file.parentId) throw new Error('File changed.');
	return data;
}
