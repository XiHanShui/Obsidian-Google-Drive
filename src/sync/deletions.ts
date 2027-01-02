import type { DataAdapter } from 'obsidian';
import { DRIVE_BATCH_MAX_SIZE } from '../drive/batch';
import { sameRemote, type GoogleDriveClient } from '../drive/client';
import type { RemoteNode, SyncAction, SyncState } from '../types';
import { mapConcurrent } from '../utils/async';

type Trash = Extract<SyncAction, { kind: 'remoteTrash' }>;
type AttemptFn = (act: SyncAction, work: () => Promise<void | false>) => Promise<void | boolean>;

interface PreparedTrash {
	action: Trash;
	node: RemoteNode;
	children: Map<string, string>;
	folders: number;
}

async function prepareTrash(
	drive: GoogleDriveClient,
	state: SyncState,
	action: Trash,
	approved: Set<string>,
): Promise<PreparedTrash> {
	const { path, fileId, itemType } = action;
	const node = state.remoteNodes[fileId];
	if (!node) throw new Error('Missing remote entry: ' + path);
	let folders = itemType === 'folder' ? 1 : 0;
	const children = new Map<string, string>();
	if (itemType === 'folder') {
		for (const entry of Object.values(state.base)) {
			if (!entry.path.startsWith(path + '/')) continue;
			const key = entry.path + (entry.type === 'folder' ? '/' : '');
			if (!approved.has(key)) throw new Error('Protected child: ' + entry.path);
			if (entry.type === 'folder') folders++;
			children.set(entry.id, entry.path);
		}
		// 计划生成后另一端可能新增或修改文件，级联回收前重新核对完整子树。
		await verifyChildren(drive, state, fileId, path, children);
	}
	return { action, node, children, folders };
}

function applyTrashState(state: SyncState, prepared: PreparedTrash) {
	const { fileId, path } = prepared.action;
	delete state.remoteNodes[fileId];
	delete state.base[path];
	for (const [id, child] of prepared.children) {
		delete state.remoteNodes[id];
		delete state.base[child];
	}
	return { items: prepared.children.size + 1, folders: prepared.folders };
}

export async function trashRemote(
	drive: GoogleDriveClient,
	state: SyncState,
	action: Trash,
	approved: Set<string>,
	adapter: Pick<DataAdapter, 'exists'>,
	check: () => void,
) {
	const prepared = await prepareTrash(drive, state, action, approved);
	await drive.requireUnchanged(prepared.node);
	if (await adapter.exists(action.path)) throw new Error('Local path was restored.');
	check();
	await drive.trashFile(action.fileId);
	return applyTrashState(state, prepared);
}

/**
 * 批量移入 Drive 回收站：保留全部 verifyChildren、requireUnchanged 与本地路径复查安全约束，
 * 通过批量 GET + 批量 PATCH 合并多文件删除请求。
 */
export async function trashRemoteBatch(
	actions: readonly Trash[],
	drive: GoogleDriveClient,
	state: SyncState,
	approved: Set<string>,
	adapter: Pick<DataAdapter, 'exists'>,
	check: () => void,
	runAttempt: AttemptFn,
	onRemoved: (removed: { items: number; folders: number }) => void,
	pauseRequested?: () => boolean,
) {
	if (actions.length < 2 || typeof drive.batchTrashFiles !== 'function') {
		await mapConcurrent(actions, 4, (act) =>
			runAttempt(act, async () => {
				const removed = await trashRemote(drive, state, act, approved, adapter, check);
				onRemoved(removed);
			}),
		);
		return;
	}

	const candidates: PreparedTrash[] = [];
	for (const act of actions) {
		if (pauseRequested?.()) return;
		try {
			check();
			candidates.push(await prepareTrash(drive, state, act, approved));
		} catch (err) {
			check();
			await runAttempt(act, async () => {
				throw err;
			});
		}
	}
	if (!candidates.length || pauseRequested?.()) return;

	const verified: PreparedTrash[] = [];
	if (candidates.length >= 2 && typeof drive.batchGetNodes === 'function') {
		check();
		let fetched: Awaited<ReturnType<GoogleDriveClient['batchGetNodes']>>;
		try {
			fetched = await drive.batchGetNodes(candidates.map((c) => c.node.id));
		} catch (err) {
			check();
			for (const c of candidates) {
				await runAttempt(c.action, async () => {
					throw err;
				});
			}
			return;
		}
		for (let i = 0; i < candidates.length; i++) {
			const c = candidates[i]!;
			const res = fetched[i];
			if (!res?.ok || !res.node || !sameRemote(c.node, res.node)) {
				await runAttempt(c.action, async () => {
					throw res?.error ?? new Error('Drive item changed during sync: ' + c.node.name);
				});
				continue;
			}
			if (await adapter.exists(c.action.path)) {
				await runAttempt(c.action, async () => {
					throw new Error('Local path was restored.');
				});
				continue;
			}
			verified.push(c);
		}
	} else {
		for (const c of candidates) {
			if (pauseRequested?.()) return;
			try {
				check();
				await drive.requireUnchanged(c.node);
				if (await adapter.exists(c.action.path)) throw new Error('Local path was restored.');
				verified.push(c);
			} catch (err) {
				check();
				await runAttempt(c.action, async () => {
					throw err;
				});
			}
		}
	}

	if (!verified.length || pauseRequested?.()) return;
	if (verified.length === 1) {
		const single = verified[0]!;
		await runAttempt(single.action, async () => {
			check();
			await drive.trashFile(single.action.fileId);
			onRemoved(applyTrashState(state, single));
		});
		return;
	}

	for (let offset = 0; offset < verified.length; offset += DRIVE_BATCH_MAX_SIZE) {
		if (pauseRequested?.()) return;
		const chunk = verified.slice(offset, offset + DRIVE_BATCH_MAX_SIZE);
		if (chunk.length === 1) {
			const single = chunk[0]!;
			await runAttempt(single.action, async () => {
				check();
				await drive.trashFile(single.action.fileId);
				onRemoved(applyTrashState(state, single));
			});
			continue;
		}

		check();
		let batchResults: Awaited<ReturnType<GoogleDriveClient['batchTrashFiles']>>;
		try {
			batchResults = await drive.batchTrashFiles(chunk.map((v) => v.action.fileId));
		} catch (err) {
			check();
			for (const v of chunk) {
				await runAttempt(v.action, async () => {
					throw err;
				});
			}
			continue;
		}

		for (let i = 0; i < chunk.length; i++) {
			const v = chunk[i]!;
			const res = batchResults[i];
			await runAttempt(v.action, async () => {
				if (!res?.ok) {
					throw res?.error ?? new Error('Drive trash failed.');
				}
				onRemoved(applyTrashState(state, v));
			});
		}
	}
}

export async function verifyChildren(
	drive: GoogleDriveClient,
	state: SyncState,
	fileId: string,
	path: string,
	children: Map<string, string>,
) {
	const actual = await drive.listSubtree(fileId);
	if (
		Object.keys(actual).length !== children.size ||
		Object.values(actual).some((child) => {
			const expected = state.remoteNodes[child.id];
			return !children.has(child.id) || !expected || !sameRemote(expected, child);
		})
	)
		throw new Error('Drive folder changed during sync: ' + path);
}
