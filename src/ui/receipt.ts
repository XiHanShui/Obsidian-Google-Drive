import { ROOT_ERROR } from '../sync/remote';
import type { PluginSettings, SyncResult } from '../types';

export function receipt(result: SyncResult) {
	const { uploads, downloads, folderCreates, folderRemovals, deletes, movedItems } = result;
	let text = `↑${uploads} ↓${downloads}`;
	if (movedItems) text += ` · ${movedItems} item${movedItems === 1 ? '' : 's'} moved`;
	if (folderCreates) text += ` · ${folderCreates} folder${folderCreates === 1 ? '' : 's'} created`;
	const files = deletes - folderRemovals;
	if (files) text += ` · ${files} file${files === 1 ? '' : 's'} trashed`;
	if (folderRemovals) text += ` · ${folderRemovals} folder${folderRemovals === 1 ? '' : 's'} removed`;
	return text;
}

function paths(items: string[], settings: PluginSettings) {
	return items.slice(0, 3).map(path => {
		for (const secret of [settings.clientSecret, settings.refreshToken])
			if (secret) path = path.replaceAll(secret, '•••');
		return path.replace(/[\r\n\t]/g, ' ').slice(-120);
	}).join(', ') + (items.length > 3 ? '…' : '');
}

export function savedCopies(result: SyncResult, settings: PluginSettings) {
	if (!result.conflicts.length) return '';
	return `Saved ${result.conflicts.length} conflict ${result.conflicts.length === 1 ? 'copy' : 'copies'} · ${paths(result.conflicts, settings)}. `;
}

export function failureSummary(result: SyncResult, settings: PluginSettings) {
	const failed = `${result.errors.length} failed · ${paths(result.errors, settings)}. `;
	const review = result.pendingMerge
		? 'Automatic sync paused. Select Sync now → Retry downloads.'
		: 'Check access and local storage, then select Preview sync before retrying.';
	const config = result.configConflicts?.length ? 'Configuration review needed · ' + paths(result.configConflicts, settings) + '. ' : '';
	const changes = result.uploads + result.downloads + result.moves + result.deletes + result.folderCreates;
	return `${changes ? 'Partial sync' : 'Sync failed'} · ${receipt(result)} · ${failed}${savedCopies(result, settings)}${config}${review}`;
}

export function failureAdvice(error: unknown, expired: boolean, fileTool: boolean) {
	if (expired) return 'Google Drive sign-in expired. Reconnect before retrying.';
	if (fileTool) return 'Unable to verify the file. Check access and preview vault sync to review the account and path.';
	if (error instanceof Error) {
		if (error.message === ROOT_ERROR) return ROOT_ERROR;
		if (error.message.startsWith('Multiple Drive folders match.'))
			return 'Multiple Drive folders match. Rename duplicates before retrying.';
		if (error.message === 'Google account changed. Preview again.') return error.message;
	}
	return 'Check your connection, folder access and local storage. Select Preview sync before retrying.';
}
