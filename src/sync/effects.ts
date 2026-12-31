import type { Vault } from 'obsidian';
import type { LocalSnapshot, RemoteSnapshot, SyncAction, SyncPlan, SyncState } from '../types';
import { ancestorDirsOf } from '../utils/path';
import { conflictEffect, planConflictCopies, reserveRecoveryCopies } from './conflict-copies';
export { conflictEffect } from './conflict-copies';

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
	reserved = new Set<string>(), pendingCopy?: string,
) {
	plan.actions = await planConflictCopies(plan, vault, state, remote, reserved, pendingCopy);
	plan.summary = summarize(plan.actions, plan.deletePreview);
}

export async function receiveOnly(
	plan: SyncPlan, vault: Vault, date: Date, state: SyncState, local: LocalSnapshot,
): Promise<SyncPlan> {
	// 冲突和本地草稿没有共同基线，也要记住它们曾在本机存在。
	const seen = new Set(state.receiptPaths);
	const existed = (path: string) => seen.has(path) || !!state.base[path];
	const missing = (path: string) => !existed(path) &&
		!ancestorDirsOf(path).some(dir => existed(dir) && !local.folders[dir]);
	const actions: SyncAction[] = [];
	for (const action of plan.actions) {
		switch (action.kind) {
			case 'download':
				if (!action.local && missing(action.path) && !state.recoveryCopies?.[action.remote.id]) actions.push(action);
				break;
			case 'localCreateFolder':
				if (missing(action.path)) actions.push(action);
				break;
			case 'converge':
			case 'convergeFolder':
				actions.push(action);
				break;
		}
	}
	actions.push(...await reserveRecoveryCopies(plan, vault, date));
	const deletePreview = { local: [], remote: [] };
	return { actions, deletePreview, summary: summarize(actions, deletePreview, plan.actions.length - actions.length) };
}
