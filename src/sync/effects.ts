import type { Vault } from 'obsidian';
import type { LocalSnapshot, RemoteSnapshot, SyncAction, SyncPlan, SyncState } from '../types';
import { md5 } from '../utils/md5';
import { ancestorDirsOf, baseNameOf, recoveryPath, numberedRecoveryPath, RECOVERY_DIR } from '../utils/path';

export function conflictEffect(action: Extract<SyncAction, { kind: 'conflict' }>) {
	if (!action.copyPath) return { mode: 'config', items: 0, uploads: 0, downloads: 0, moves: 0 };
	if (action.receive) return { mode: 'receive', items: 1, uploads: 0, downloads: 1, moves: 0 };
	if (action.copyId) return { mode: 'saved', items: 1, uploads: 1, downloads: 0, moves: 0 };
	if (action.reuse && action.reuse !== action.copyPath)
		return { mode: 'move', items: 2, uploads: 2, downloads: 0, moves: 1 };
	return { mode: 'copy', items: 2, uploads: 2, downloads: action.reuse ? 0 : 1, moves: 0 };
}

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

// 并发读取顺序会变化，同名副本必须始终按原路径顺序分配。
function sortedConflicts(plan: SyncPlan) {
	return plan.actions.filter(a => a.kind === 'conflict').sort((a, b) => a.path.localeCompare(b.path));
}

export async function reserveCopies(
	plan: SyncPlan, vault: Vault, state: SyncState, remote: RemoteSnapshot,
	reserved = new Set<string>(), pendingCopy?: string,
) {
	const reused = new Set<SyncAction>();
	const conflicts = sortedConflicts(plan);
	for (const action of conflicts) {
		const version = action.remote;
		const saved = state.recoveryCopies?.[version.id];
		if (saved && version.md5 && saved.md5 === version.md5 && saved.modifiedTime === version.modifiedTime) {
			const pending = plan.actions.find(a => a.kind === 'uploadCreate' && a.path === saved.path && a.local.md5 === version.md5);
			const pendingUpload = pending || saved.path === pendingCopy;
			const copy = remote.files[saved.path];
			const onBoth = copy && copy.md5 === version.md5 && (saved.copyId
				? copy.id === saved.copyId && state.base[saved.path]?.id === saved.copyId
				: !state.base[saved.path] && plan.actions.some(a => a.kind === 'converge' && a.path === saved.path));
			const recovery = !saved.copyId && saved.path === RECOVERY_DIR + '/' + baseNameOf(saved.path);
			if ((onBoth || recovery || pendingUpload) && await vault.adapter.exists(saved.path) &&
				md5(await vault.adapter.readBinary(saved.path)) === version.md5) {
				action.reuse = saved.path;
				if (action.copyPath && (onBoth || pendingUpload)) {
					if (pending) reused.add(pending);
					action.copyPath = saved.path;
					action.copyId = onBoth ? copy.id : undefined;
					continue;
				}
			}
		}
		if (!action.copyPath) continue;
		const preferred = action.copyPath;
		const name = baseNameOf(preferred);
		let path = preferred;
		for (let i = 2; reserved.has(path) || state.base[path] || remote.files[path] || remote.folders[path] || await vault.adapter.exists(path); i++) {
			path = preferred.slice(0, -name.length) + i + '-' + name;
		}
		reserved.add(path);
		action.copyPath = path;
	}
	if (reused.size) plan.actions = plan.actions.filter(a => !reused.has(a));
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
	const reserved = new Set<string>();
	const conflicts = sortedConflicts(plan);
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
	for (const action of conflicts) {
		if (action.reuse) continue;
		const preferred = recoveryPath(action.path, date);
		let path = preferred;
		for (let i = 2; reserved.has(path) || await vault.adapter.exists(path); i++) {
			path = numberedRecoveryPath(preferred, i);
		}
		reserved.add(path);
		actions.push({ ...action, copyPath: path, receive: true });
	}
	const deletePreview = { local: [], remote: [] };
	return { actions, deletePreview, summary: summarize(actions, deletePreview, plan.actions.length - actions.length) };
}
