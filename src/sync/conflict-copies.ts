import { mergeNote, type MarkdownBases } from './markdown';
import type { App, Vault } from 'obsidian';
import type { SyncStore } from '../state/sync-store';
import type { RemoteNode, RemoteSnapshot, SyncAction, SyncPlan, SyncResult, SyncState } from '../types';
import { md5 } from '../utils/md5';
import { baseNameOf, numberedRecoveryPath, parentPathOf, recoveryPath, RECOVERY_DIR } from '../utils/path';
import type { localFiles } from './local';
import type { SelfWriteLedger } from './self-writes';
import { rememberFile, type transfers } from './transfers';

type Conflict = Extract<SyncAction, { kind: 'conflict' }>;

export function conflictEffect({ copyPath: path, copyId, reuse, receive }: Conflict) {
	if (!path) return { mode: 'config', items: 0, uploads: 0, downloads: 0, moves: 0 } as const;
	if (receive) return { mode: 'receive', path, items: 1, uploads: 0, downloads: 1, moves: 0 } as const;
	if (copyId) return { mode: 'saved', path, copyId, reuse, items: reuse ? 1 : 2, uploads: 1, downloads: reuse ? 0 : 1, moves: 0 } as const;
	if (reuse && reuse !== path)
		return { mode: 'move', path, reuse, items: 2, uploads: 2, downloads: 0, moves: 1 } as const;
	return { mode: 'copy', path, reuse, items: 2, uploads: 2, downloads: reuse ? 0 : 1, moves: 0 } as const;
}

// 并发读取顺序会变化，同名副本必须始终按原路径顺序分配。
function sortedConflicts(plan: SyncPlan) {
	return plan.actions.filter(a => a.kind === 'conflict').sort((a, b) => a.path.localeCompare(b.path));
}

export async function reserveRecoveryCopies(plan: SyncPlan, vault: Vault, date: Date, state: SyncState) {
	const copies: Conflict[] = [];
	const reserved = new Set<string>();
	for (const action of sortedConflicts(plan)) {
		if (action.reuse) continue;
		const preferred = recoveryPath(action.path, date);
		let path = preferred;
		for (let i = 2; reserved.has(path) || await vault.adapter.exists(path); i++) {
			path = numberedRecoveryPath(preferred, i);
		}
		reserved.add(path);
		copies.push({ ...action, copyPath: path, receive: true });
	}
	return { copies, protectsOriginal: (id: string) => !!state.recoveryCopies?.[id] };
}

export function refreshRecoveryEvidence(state: SyncState, previous: SyncState['remoteNodes']) {
	if (!state.recoveryCopies || previous === state.remoteNodes) return;
	for (const [id, saved] of Object.entries(state.recoveryCopies)) {
		const before = previous[id];
		const after = state.remoteNodes[id];
		// 版本号只存在于节点快照。失效时保留原件 ID，避免只接收重试重建已删除的原件。
		if (!before || !after || before.version !== after.version || before.parentId !== after.parentId ||
			before.name !== after.name || before.size !== after.size || before.md5 !== after.md5 || before.modifiedTime !== after.modifiedTime)
			saved.md5 = '';
	}
}

function matchingReservation(state: SyncState, version: Conflict['remote']) {
	const saved = state.recoveryCopies?.[version.id];
	if (saved && version.md5 && saved.md5 === version.md5 && saved.modifiedTime === version.modifiedTime &&
		saved.path !== version.path) return saved;
	return undefined;
}

async function reusableCopy(
	action: Conflict, plan: SyncPlan, vault: Vault, state: SyncState, remote: RemoteSnapshot,
) {
	const version = action.remote;
	const saved = matchingReservation(state, version);
	if (!saved) return;
	const { path, copyId } = saved;
	if (!copyId && parentPathOf(path) === RECOVERY_DIR) {
		const stat = await vault.adapter.stat(path);
		if (stat?.type !== 'file' || stat.size !== version.size || md5(await vault.adapter.readBinary(path)) !== version.md5) return;
		return { path, recovery: true as const };
	}
	if (parentPathOf(path) !== parentPathOf(action.path)) return;
	const copy = remote.files[path];
	const base = state.base[path];
	const validCopy = copy && copy.id !== version.id && copy.parentId === version.parentId && copy.md5 === version.md5;
	const localExists = await vault.adapter.exists(path);
	if (!localExists) {
		// 并发服务端复制已成功但本地下载中断时，认领已有云端副本，重试仅补齐本地下载。
		if (!validCopy || base || (copyId && copy.id !== copyId)) return;
		const pending = plan.actions.find(a => a.kind === 'download' && a.path === path && a.remote.id === copy.id);
		return { path, recovery: false as const, copyId: copy.id, local: false as const, pending };
	}
	const pending = plan.actions.find(a => a.kind === 'uploadCreate' && a.path === path && a.local.md5 === version.md5);
	const localOnly = !copyId && !base && !copy && !remote.folders[path] && !!pending;
	// 响应丢失时，只认领两端内容一致、尚未建立共同基线的副本。
	const onBoth = validCopy && (copyId
		? copy.id === copyId && (base ? base.id === copyId : plan.actions.some(a => a.kind === 'converge' && a.path === path))
		: !base && plan.actions.some(a => a.kind === 'converge' && a.path === path));
	if (!onBoth && !localOnly) return;
	if (md5(await vault.adapter.readBinary(path)) !== version.md5) return;
	return { path, recovery: false as const, copyId: onBoth ? copy.id : undefined, local: true as const, pending };
}

export async function planConflictCopies(
	plan: SyncPlan, vault: Vault, state: SyncState, remote: RemoteSnapshot,
) {
	const reserved = new Set<string>();
	const reused = new Set<SyncAction>();
	for (const action of sortedConflicts(plan)) {
		const saved = await reusableCopy(action, plan, vault, state, remote);
		if (saved) {
			if (saved.recovery || saved.local) action.reuse = saved.path;
			if (action.copyPath && !saved.recovery) {
				if (saved.pending) reused.add(saved.pending);
				action.copyPath = saved.path;
				action.copyId = saved.copyId;
				continue;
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
}

// 先保存目的地，即使写入完成后立即卸载，重试也能找回同一份副本。
export async function checkpointCopies(state: SyncState, actions: SyncAction[], save: () => Promise<void>) {
	let changed = false;
	const confirmed = new Map<string, string>();
	const moves = new Map<string, string>();
	for (const action of actions) {
		if (action.kind !== 'conflict') continue;
		const effect = conflictEffect(action);
		if (effect.mode === 'config') continue;
		const { id, md5, modifiedTime } = action.remote;
		if (effect.mode === 'saved') {
			confirmed.set(id, effect.copyId);
			continue;
		}
		if (effect.mode === 'move') moves.set(id, effect.reuse);
		(state.recoveryCopies ??= {})[id] = { path: effect.path, md5, modifiedTime };
		changed = true;
	}
	if (changed) await save();
	// 预存新位置以防移动后立即卸载，但暂停或移动失败时仍保留原位置。
	for (const [id, source] of moves) state.recoveryCopies![id]!.path = source;
	// 丢失响应后认领的副本 ID 应与共同基线一起保存，即便执行阶段暂停。
	for (const [id, copyId] of confirmed) state.recoveryCopies![id]!.copyId = copyId;
}

// 卸载跳过最终保存时，只在原检查点上还原未完成的移动，不提交其他进行中的结果。
export async function restoreInterruptedMoves(state: SyncState, actions: SyncAction[], store: SyncStore) {
	let checkpoint: SyncState | undefined;
	for (const action of actions) {
		if (action.kind !== 'conflict') continue;
		const effect = conflictEffect(action);
		const id = action.remote.id;
		if (effect.mode !== 'move' || state.recoveryCopies?.[id]?.path !== effect.reuse) continue;
		checkpoint ??= await store.load();
		const saved = checkpoint.recoveryCopies?.[id];
		if (checkpoint.revision !== state.revision || saved?.path !== effect.path) return;
		saved.path = effect.reuse;
	}
	if (checkpoint) await store.save(checkpoint);
}

interface CopyContext {
	app: App;
	markdown?: MarkdownBases;
	selfWrites?: SelfWriteLedger;
	optimistic?: { deviceName: string; onRescued: (copyPath: string) => void };
	check: () => void;
	state: SyncState;
	local: ReturnType<typeof localFiles>;
	transfer: ReturnType<typeof transfers>;
	saveRecovery: (remote: Conflict['remote'], path: string) => Promise<string>;
	result: SyncResult;
}

function verifyServerCopy(
	copy: RemoteNode,
	remote: Conflict['remote'],
	parentId: string,
	path: string,
	expectedHash: string,
) {
	if (
		!expectedHash ||
		!copy.id ||
		copy.id === remote.id ||
		copy.trashed ||
		copy.parentId !== parentId ||
		copy.name.normalize('NFC') !== baseNameOf(path) ||
		!copy.md5 ||
		copy.md5 !== expectedHash
	) {
		throw new Error('Cannot verify conflict copy.');
	}
}

export async function syncConflict(action: Conflict, context: CopyContext) {
	const { state, local, transfer, saveRecovery, result } = context;
	const { local: file, remote } = action;
	const effect = conflictEffect(action);
	if (effect.mode === 'receive') {
		const path = await saveRecovery(remote, effect.path);
		result.downloads++;
		result.conflicts.push(path);
		return;
	}
	if (effect.mode === 'config' || file.isConfig) throw new Error('Configuration conflict. Review both copies before syncing.');
	const { path } = effect;
	let original = file;
	const reservations = state.recoveryCopies;
	const reservation = reservations?.[remote.id];
	const expected = effect.mode === 'move' ? effect.reuse : path;
	if (!reservations || !reservation || reservation.path !== expected) throw new Error('Conflict copy destination changed.');
	if (effect.mode === 'saved') {
		await local.verify(file.path);
		if (!effect.reuse) {
			const savedCopy = state.remoteNodes[effect.copyId];
			if (!savedCopy) throw new Error('Cannot verify conflict copy.');
			const download = await transfer.fetchFile(remote);
			result.downloads += effect.downloads;
			verifyServerCopy(savedCopy, remote, remote.parentId, path, download.hash);
			const stat = await local.writeLocalBinary(path, download.content, download.mtime, false, true);
			result.conflicts.push(path);
			rememberFile(state, path, savedCopy, { ...stat, md5: download.hash });
			reservation.md5 = download.hash;
		}
	} else {
		if (state.base[path]) throw new Error('Conflict copy exists: ' + path);
		await local.verify(file.path);
		let content: ArrayBuffer;
		let stat: { mtime: number; size: number };
		let hash = remote.md5;
		let copy: RemoteNode;
		let downloaded = false;
		if (effect.mode === 'move') {
			try {
				({ stat, content } = await local.moveRecovery(effect.reuse, path, hash));
				reservation.path = path;
			} catch (error) {
				// 重命名可能已经生效，重试时仍须重新验证目标文件。
				if (!await local.exists(effect.reuse)) reservation.path = path;
				throw error;
			}
			result.moves += effect.moves;
			result.movedItems += effect.moves;
			result.conflicts.push(path);
			copy = await transfer.copyRemote(remote.id, path, remote.parentId);
			verifyServerCopy(copy, remote, remote.parentId, path, hash);
			rememberFile(state, path, copy, { ...stat, md5: hash });
			state.remoteNodes[copy.id] = copy;
		} else if (!effect.reuse) {
			// 并发执行云端服务端复制（零上传字节）与本地副本下载，缩短冲突解决延迟。
			const downloadTask = (async () => {
				const fetched = await transfer.fetchFile(remote);
				result.downloads += effect.downloads;
				const written = await local.writeLocalBinary(path, fetched.content, fetched.mtime, false, true);
				result.conflicts.push(path);
				return { ...fetched, stat: written };
			})();
			const copyTask = transfer.copyRemote(remote.id, path, remote.parentId);
			const [downloadOutcome, copyOutcome] = await Promise.allSettled([downloadTask, copyTask]);
			if (copyOutcome.status === 'fulfilled' && downloadOutcome.status === 'rejected') {
				const remoteCopy = copyOutcome.value;
				if (remote.md5 && remoteCopy.id !== remote.id && !remoteCopy.trashed &&
					remoteCopy.parentId === remote.parentId && remoteCopy.name.normalize('NFC') === baseNameOf(path) &&
					remoteCopy.md5 === remote.md5) {
					state.remoteNodes[remoteCopy.id] = remoteCopy;
					reservation.md5 = remote.md5;
					reservation.copyId = remoteCopy.id;
					result.uploads++;
				}
				throw downloadOutcome.reason;
			}
			if (downloadOutcome.status === 'rejected') throw downloadOutcome.reason;
			if (copyOutcome.status === 'rejected') throw copyOutcome.reason;
			context.check();
			content = downloadOutcome.value.content;
			stat = downloadOutcome.value.stat;
			hash = downloadOutcome.value.hash;
			downloaded = true;
			copy = copyOutcome.value;
			verifyServerCopy(copy, remote, remote.parentId, path, hash);
			rememberFile(state, path, copy, { ...stat, md5: hash });
			state.remoteNodes[copy.id] = copy;
		} else {
			content = await local.readLocalBinary(path, false);
			if (md5(content) !== hash) throw new Error('Recovery copy changed. Preview again.');
			stat = { mtime: Date.parse(remote.modifiedTime) || Date.now(), size: content.byteLength };
			copy = await transfer.copyRemote(remote.id, path, remote.parentId);
			verifyServerCopy(copy, remote, remote.parentId, path, hash);
			rememberFile(state, path, copy, { ...stat, md5: hash });
			state.remoteNodes[copy.id] = copy;
		}
		reservation.md5 = hash;
		reservation.copyId = copy.id;
		result.uploads++;
		const base = state.base[file.path];
		const ancestor = base && context.markdown?.get(base.md5);
		if (ancestor && base && base.id === remote.id && downloaded && remote.md5 && copy.id !== remote.id &&
			copy.md5 === hash && /\.md$/i.test(file.path)) {
			const merged = await mergeNote(context.app, file, base, ancestor, content, context.check, context.selfWrites);
			if (merged) {
				original = merged;
				(result.merged ??= []).push(file.path);
			}
		}
	}
	// 确认两端副本校验和一致后，才允许更新原件。
	const copy = reservation.copyId && state.remoteNodes[reservation.copyId];
	if (!copy || !reservation.md5 || copy.id === remote.id || copy.trashed || copy.parentId !== remote.parentId ||
		copy.name.normalize('NFC') !== baseNameOf(path) || copy.md5 !== reservation.md5) {
		throw new Error('Cannot verify conflict copy.');
	}
	await transfer.upload(original, remote.id, {
		optimistic: context.optimistic,
		async verifyCopy() {
			if (md5(await local.readLocalBinary(path, false)) !== reservation.md5)
				throw new Error('Conflict copy changed. Preview again.');
		},
	});
	result.uploads++;
	delete reservations[remote.id];
}
