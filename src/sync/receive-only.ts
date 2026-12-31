import type { Vault } from 'obsidian';
import type { SyncStore } from '../state/sync-store';
import type { LocalSnapshot, SyncAction, SyncPlan, SyncState } from '../types';
import { ancestorDirsOf } from '../utils/path';
import type { LocalWrite } from './local';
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
	const { copies, protectsOriginal } = await reserveRecoveryCopies(plan, vault, date, state);
	const actions = plan.actions.filter(action => {
		switch (action.kind) {
			case 'download':
				return !action.local && outstanding(action.path) && !protectsOriginal(action.remote.id);
			case 'localCreateFolder':
				return outstanding(action.path);
			case 'converge':
			case 'convergeFolder':
				return true;
			default:
				return false;
		}
	});
	for (const copy of copies) actions.push(copy);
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

export async function receiptWriter(
	state: SyncState, actions: SyncAction[], store: SyncStore, check: () => void, errors: string[],
): Promise<LocalWrite | undefined> {
	if (!state.pendingMerge) return;
	const targets = new Map<string, string>();
	for (const action of actions) {
		if (action.kind === 'download' || action.kind === 'localCreateFolder') targets.set(action.path, action.remote.id);
	}
	if (!targets.size) return;
	const append = await store.beginReceipt(state, check);
	check();
	return async (path, write) => {
		// 只允许创建一次已批准的路径，子文件不能顺带重建已删除或结果不明的父目录。
		const id = targets.get(path);
		if (!id || state.base[path]) throw new Error('Local destination changed. Preview again.');
		targets.delete(path);
		check();
		await append([path]);
		check();
		const result = await write().catch((error: unknown) => {
			// 写入后抛错时，文件可能已被删除。最终快照也要保留这条意向。
			(state.receiptPaths ??= []).push(path);
			throw error;
		});
		// 卸载时也要写完回执。日志失败仍保留已确认的结果，但本轮不能推进游标。
		await append([path, id, result?.mtime ?? 0]).catch(() => errors.push(path));
		return result;
	};
}

export type ReceiptRecord = [string] | [string, string, number];
type ReceiptCheckpoint = Pick<SyncState, 'revision' | 'rootFolderId' | 'remoteNodes' | 'receiptPaths'>;

function matchesPath(state: ReceiptCheckpoint, path: string, id: string) {
	for (const part of path.split('/').reverse()) {
		const node = state.remoteNodes[id];
		if (!node || node.id !== id || node.trashed || node.name.normalize('NFC') !== part) return false;
		id = node.parentId;
	}
	return id === state.rootFolderId;
}

export function* replayReceipt(state: ReceiptCheckpoint, receipt: string) {
	const lines = receipt.split('\n');
	if (!state.revision || lines[0] !== state.revision) return;
	const started = new Set<string>();
	// 尾行可能未落盘。只有意向与本次快照的完整路径都匹配才能建立共同基线。
	for (const line of lines.slice(1, -1)) {
		const record = JSON.parse(line) as ReceiptRecord;
		if (!Array.isArray(record) || typeof record[0] !== 'string' || !record[0])
			throw new Error('Invalid download record.');
		const [path, id, mtime] = record;
		if (record.length === 1) {
			started.add(path);
			(state.receiptPaths ??= []).push(path);
		} else if (record.length === 3 && started.has(path) && typeof id === 'string' &&
			typeof mtime === 'number' && Number.isFinite(mtime) && matchesPath(state, path, id)) {
			yield record;
		}
	}
}
