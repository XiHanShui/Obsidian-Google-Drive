import { prepareSync, type SyncExecutorOptions } from './prepare';

export async function checkHealth(options: SyncExecutorOptions) {
	const { state, initial, plan } = await prepareSync({
		...options, allowInitial: true, forceFullScan: true,
	});
	const messages = [
		'Google account verified. Local index readable.',
		'Indexed items · ' + Object.keys(state.base).length,
		'Last completed sync · ' + (state.lastSyncAt ? new Date(state.lastSyncAt).toLocaleString() : 'Never'),
	];
	if (!state.rootFolderId) {
		messages.push('No accessible folder found. Check the account, folder name and access scope.');
	} else {
		messages.push(initial ? 'Accessible folder found. This vault is unbound.' : 'Drive folder accessible. Target matches this device.',
			'Visible Drive items · ' + Object.keys(state.remoteNodes).length,
			'No duplicate paths in the selected files.',
			'Pending conflicts · ' + plan.summary.conflicts,
			'Pending deletions · ' + (plan.summary.localDeletes + plan.summary.remoteDeletes));
	}
	if (state.pendingMerge) messages.push('Automatic sync paused. Review and enable two-way sync manually.');
	if (state.changesPageToken) {
		try {
			await options.drive.listChanges(state.changesPageToken);
			messages.push('Saved change cursor accepted by Drive.');
		} catch {
			options.signal?.throwIfAborted();
			messages.push('Could not validate the cursor. Check connectivity before a full rescan.');
		}
	} else messages.push('No saved change cursor yet.');
	return { messages, root: state.rootFolderId };
}
