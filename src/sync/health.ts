import { prepareSync, type SyncExecutorOptions } from './prepare';
import { matchesTarget, requireRoot, ROOT_ERROR, SyncCheckError } from './remote';

export async function checkHealth(options: SyncExecutorOptions, mode: 'quick' | 'deep') {
	const { app, settings, accountId, store, drive, signal } = options;
	const state = await store.load().catch(() => {
		throw new SyncCheckError('Could not read the local index. Check local storage and retry.');
	});
	signal?.throwIfAborted();
	const vaultName = app.vault.getName();
	const folderName = settings.remoteFolderName.trim() || vaultName;
	const messages = [
		mode === 'quick' ? 'Quick check · Read only' : 'Deep verification · Read only',
		'Connected to Google Drive · Google account ID · ' + accountId,
		'Local vault · ' + vaultName,
		'Local index readable · ' + Object.keys(state.base).length + ' saved items. Counts may be stale.',
		'Last completed sync · ' + (state.lastSyncAt ? new Date(state.lastSyncAt).toLocaleString() : 'Never'),
	];
	if (!state.rootFolderId) {
		messages.push('Vault unbound · ' + folderName + ' has not been verified.',
			'Cursor, duplicate paths and pending changes · Not checked',
			'Use Preview sync to verify the destination and review setup.');
		return { messages, root: '', incomplete: true };
	}
	if (mode === 'quick') {
		if (!matchesTarget(state, { accountId, vaultName, folderName, clientId: settings.clientId, scope: settings.oauthScope }))
			throw new SyncCheckError(ROOT_ERROR);
		const name = await requireRoot(drive, state.rootFolderId);
		messages.push('Drive folder accessible · ' + (name || folderName),
			'Duplicate paths · Not checked', 'Pending changes · Not checked',
			'Run deep verification to check the full tree and read included files.');
	} else {
		const { plan, checkpoint } = await prepareSync({ ...options, allowInitial: false, forceFullScan: true }, state);
		const { summary } = plan;
		messages.push('Drive folder accessible · ' + (checkpoint.folderName || folderName),
			'Visible Drive items · ' + Object.keys(state.remoteNodes).length,
			'No duplicate paths in the selected files.',
			'Two-way plan · Uploads · ' + summary.uploads + ' · Downloads · ' + summary.downloads,
			'Moves · ' + summary.moves + ' · New folders · ' + summary.folderCreates,
			'Conflicts · ' + summary.conflicts,
			'Proposed deletions · This device · ' + summary.localDeletes + ' · Drive · ' + summary.remoteDeletes,
			'Use Preview sync to review affected paths before applying changes.');
	}
	if (state.pendingMerge) messages.push('Automatic sync paused. Review and enable two-way sync manually.');
	let incomplete = false;
	if (state.changesPageToken) {
		try {
			await drive.checkCursor(state.changesPageToken);
			messages.push('Saved change cursor accepted by Drive.');
		} catch {
			signal?.throwIfAborted();
			incomplete = true;
			messages.push('Could not validate the saved change cursor. Check connectivity and retry.',
				'If this persists, Full rescan and sync can apply changes and deletions after your approval.');
		}
	} else messages.push('No saved change cursor yet.');
	return { messages, root: state.rootFolderId, incomplete };
}
