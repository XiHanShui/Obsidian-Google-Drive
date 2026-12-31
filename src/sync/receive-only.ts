import type { Vault } from 'obsidian';
import type { LocalSnapshot, SyncPlan, SyncState } from '../types';
import { ancestorDirsOf } from '../utils/path';
import { reserveRecoveryCopies, summarize } from './effects';

export async function receiveOnly(
	plan: SyncPlan, vault: Vault, date: Date, state: SyncState, local: LocalSnapshot,
): Promise<SyncPlan> {
	const seen = new Set(state.receiptPaths);
	// 本地删除后 Drive 可能改名。按已接收的 ID 保护新路径，也阻止子项重建父目录。
	const removedIds = new Set<string>();
	for (const path in state.base) {
		if (!local.files[path] && !local.folders[path]) removedIds.add(state.base[path]!.id);
	}
	for (const action of plan.actions) {
		if ((action.kind === 'download' || action.kind === 'localCreateFolder') && removedIds.has(action.remote.id))
			seen.add(action.path);
	}
	const existed = (path: string) => seen.has(path) || !!state.base[path];
	const outstanding = (path: string) => !existed(path) &&
		!ancestorDirsOf(path).some(dir => existed(dir) && !local.folders[dir]);
	const actions = plan.actions.filter(action => {
		switch (action.kind) {
			case 'download':
				return !action.local && outstanding(action.path) && !state.recoveryCopies?.[action.remote.id];
			case 'localCreateFolder':
				return outstanding(action.path);
			case 'converge':
			case 'convergeFolder':
				return true;
			default:
				return false;
		}
	});
	for (const copy of await reserveRecoveryCopies(plan, vault, date)) actions.push(copy);
	const deletePreview = { local: [], remote: [] };
	return { actions, deletePreview, summary: summarize(actions, deletePreview, plan.actions.length - actions.length) };
}

export function applyReceiptChoice(prepared: {
	state: SyncState;
	snapshot: LocalSnapshot;
	plan: SyncPlan;
	receivePlan?: SyncPlan;
	checkpoint: { dirty: boolean };
}, receive: boolean) {
	const { state, snapshot, receivePlan, checkpoint } = prepared;
	if (receive) {
		if (!receivePlan) throw new Error('Preview downloads again.');
		// 草稿和已存在的目录即使没有共同基线，也不能在重试时被恢复。
		const paths = new Set(state.receiptPaths);
		for (const path in snapshot.files) paths.add(path);
		for (const path in snapshot.folders) paths.add(path);
		state.receiptPaths = [...paths].filter(path => !state.base[path]);
		state.pendingMerge = true;
		prepared.plan = receivePlan;
	} else if (state.pendingMerge) {
		delete state.pendingMerge;
		delete state.receiptPaths;
	} else return;
	checkpoint.dirty = true;
}
