import { Notice } from 'obsidian';
import type GDriveVaultSyncPlugin from '../main';
import { preference } from '../sync/config-conflicts';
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
	const config = result.configConflicts?.length ? 'Configuration review needed for ' + result.configConflicts.length + ' items. ' : '';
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

export function showSyncResult(plugin: GDriveVaultSyncPlugin, result: SyncResult, manual: boolean) {
	const timeLabel = new Date().toLocaleTimeString([], {
		hour: '2-digit',
		minute: '2-digit',
	});

	if (result.status === 'paused') {
		plugin.setStatus('Drive: Paused', 'idle');
		new Notice(receipt(result) + ' · ' + savedCopies(result, plugin.settings) + 'Progress saved. Review remaining changes before resuming.');
		return;
	}

	if (result.status === 'cancelled') {
		plugin.setStatus('Drive: Preview closed', 'idle');
		if (manual) new Notice('Preview closed. No changes applied.');
		return;
	}

	if (result.conflicts.length > 0 && result.status !== 'partial') {
		plugin.setStatus(`GDrive: ${result.conflicts.length} conflict(s)`, 'conflict');
		new Notice(
			`Sync completed · ${receipt(result)}. ${savedCopies(result, plugin.settings)}`,
			8000,
		);
		return;
	}

	if (result.configConflicts?.length) {
		const paths = result.configConflicts.map(preference);
		plugin.setStatus('Drive: Review ' + paths[0], 'conflict');
		if (manual) new Notice(receipt(result) + ' · ' + savedCopies(result, plugin.settings) + 'Review ' + paths.join(', ') + ' in Preview sync.', 10000);
		return;
	}

	const totalOps = result.uploads + result.downloads + result.moves + result.deletes + result.folderCreates;
	plugin.setStatus(`GDrive: Synced ${timeLabel}`, 'idle');

	if (manual) {
		if (totalOps === 0) {
			new Notice('Vault is already up to date.');
		} else {
			new Notice(
				`Synced (${receipt(result)}) in ${(result.durationMs / 1000).toFixed(1)}s.`,
			);
		}
	}
}
