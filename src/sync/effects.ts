import type { Vault } from 'obsidian';
import type { RemoteSnapshot, SyncAction, SyncPlan, SyncState } from '../types';
import { conflictEffect, planConflictCopies, type SiblingSource } from './conflict-copies';
export { conflictEffect, reserveRecoveryCopies } from './conflict-copies';

export function affectedItems(plan: SyncPlan) {
	let count = plan.deletePreview.local.length + plan.deletePreview.remote.length;
	for (const a of plan.actions) {
		switch (a.kind) {
			case 'conflict': count += conflictEffect(a).items; break;
			case 'uploadCreate':
			case 'uploadUpdate':
			case 'download':
			case 'localCreateFolder':
			case 'remoteCreateFolder':
			case 'localMove':
			case 'remoteMove': count++; break;
			case 'renameFolder': count += 1 + a.descendants.length; break;
		}
	}
	return count;
}

export function summarize(actions: SyncAction[], deletions: SyncPlan['deletePreview'], skipped = 0) {
	const summary = {
		uploads: 0, downloads: 0, moves: 0, conflicts: 0, folderCreates: 0, emptyDirRemovals: 0,
		localDeletes: deletions.local.length, remoteDeletes: deletions.remote.length, skipped,
	};
	for (const a of actions) {
		switch (a.kind) {
			case 'conflict': {
				const effect = conflictEffect(a);
				summary.conflicts++;
				summary.downloads += effect.downloads;
				summary.moves += effect.moves;
				summary.uploads += effect.uploads;
				break;
			}
			case 'download': summary.downloads++; break;
			case 'uploadCreate':
			case 'uploadUpdate': summary.uploads++; break;
			case 'renameFolder':
			case 'remoteMove':
			case 'localMove': summary.moves++; break;
			case 'localCreateFolder':
			case 'remoteCreateFolder': summary.folderCreates++; break;
			case 'localRemoveEmptyDir': summary.emptyDirRemovals++; break;
		}
	}
	return summary;
}

export async function reserveCopies(
	plan: SyncPlan, vault: Vault, state: SyncState, remote: RemoteSnapshot,
	siblings?: SiblingSource,
) {
	const verified = await planConflictCopies(plan, vault, state, remote, siblings);
	plan.summary = summarize(plan.actions, plan.deletePreview);
	return verified;
}
