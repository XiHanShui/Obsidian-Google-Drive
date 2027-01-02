import { mergeNote, type MarkdownBases } from './markdown';
import type { App, Vault } from 'obsidian';
import type { SyncStore } from '../state/sync-store';
import type { GoogleDriveClient } from '../drive/client';
import { sameRemote } from '../drive/tree';
import type { RemoteNode, RemoteSnapshot, SyncAction, SyncPlan, SyncResult, SyncState } from '../types';
import { md5 } from '../utils/md5';
import { baseNameOf, numberedRecoveryPath, parentPathOf, recoveryPath, RECOVERY_DIR } from '../utils/path';
import type { localFiles } from './local';
import type { SelfWriteLedger } from './self-writes';
import type { transfers } from './transfers';

type Conflict = Extract<SyncAction, { kind: 'conflict' }>;

export function conflictEffect({ copyPath: path, copyId, reuse, receive }: Conflict) {
	if (!path) return { mode: 'config', items: 0, uploads: 0, downloads: 0, moves: 0 } as const;
	if (receive) return { mode: 'receive', path, items: 1, uploads: 0, downloads: 1, moves: 0 } as const;
	if (copyId) return { mode: 'saved', path, copyId, items: 1, uploads: 1, downloads: 0, moves: 0 } as const;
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

interface SiblingEvidence {
	path: string;
	remote: RemoteNode;
	local: { mtime: number; size: number; md5: string };
}

export interface SiblingSource {
	paths: Set<string>;
	includes: (path: string, kind: 'file') => boolean;
	inspect: (path: string) => Promise<SiblingEvidence>;
}

async function reusableCopy(
	action: Conflict, plan: SyncPlan, vault: Vault, state: SyncState, remote: RemoteSnapshot, siblings?: SiblingSource,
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
	if (siblings && !siblings.includes(path, 'file')) return;
	const sibling = siblings && (copyId || siblings.paths.has(path)) ? await siblings.inspect(path) : undefined;
	const copy = sibling?.remote ?? remote.files[path];
	const base = state.base[path];
	const pending = plan.actions.find(a => a.kind === 'uploadCreate' && a.path === path && a.local.md5 === version.md5);
	const localOnly = !copyId && !base && !copy && !remote.folders[path] && (!!pending || !!siblings);
	// 上传响应丢失时，只认领两端内容一致、尚未建立共同基线的副本。
	const onBoth = copy && copy.id !== version.id && copy.parentId === version.parentId && copy.md5 === version.md5 && (copyId
		? copy.id === copyId && base?.id === copyId
		: !base && (!!sibling || plan.actions.some(a => a.kind === 'converge' && a.path === path)));
	if (sibling && (!onBoth || sibling.local.md5 !== version.md5))
		throw new Error('Conflict copy changed. Preview vault sync to review it.');
	if (!onBoth && !localOnly) return;
	if (!sibling && (!await vault.adapter.exists(path) || md5(await vault.adapter.readBinary(path)) !== version.md5)) return;
	return { path, recovery: false as const, copyId: onBoth ? copy.id : undefined, pending, sibling };
}

export async function planConflictCopies(
	plan: SyncPlan, vault: Vault, state: SyncState, remote: RemoteSnapshot, siblings?: SiblingSource,
) {
	const reserved = siblings?.paths ?? new Set<string>();
	const reused = new Set<SyncAction>();
	let verified: SiblingEvidence | undefined;
	for (const action of sortedConflicts(plan)) {
		const saved = await reusableCopy(action, plan, vault, state, remote, siblings);
		if (saved) {
			action.reuse = saved.path;
			if (action.copyPath && !saved.recovery) {
				if (saved.pending) reused.add(saved.pending);
				action.copyPath = saved.path;
				action.copyId = saved.copyId;
				verified = saved.sibling;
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
	return verified;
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
	check: () => void;
	drive: GoogleDriveClient;
	state: SyncState;
	local: ReturnType<typeof localFiles>;
	transfer: ReturnType<typeof transfers>;
	saveRecovery: (remote: Conflict['remote'], path: string) => Promise<string>;
	result: SyncResult;
}

export function verifyCopyDestination(siblings: RemoteNode[], path: string, expected?: RemoteNode) {
	const name = baseNameOf(path);
	const copies = siblings.filter(n => n.name.normalize('NFC') === name);
	if (expected ? copies.length !== 1 || !sameRemote(expected, copies[0]!) || expected.size !== copies[0]!.size : copies.length > 0)
		throw new Error('Conflict copy destination changed. Preview again.');
}

export async function syncConflict(action: Conflict, context: CopyContext) {
	const { drive, state, local, transfer, saveRecovery, result } = context;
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
	} else {
		if (state.base[path]) throw new Error('Conflict copy exists: ' + path);
		const download = effect.reuse ? undefined : await transfer.fetchFile(remote);
		result.downloads += effect.downloads;
		await transfer.verifyDestination(remote.parentId, path);
		await local.verify(file.path);
		let content: ArrayBuffer;
		let stat: { mtime: number; size: number };
		const hash = download?.hash ?? remote.md5;
		if (effect.mode === 'move') {
			try {
				({ stat, content } = await local.moveRecovery(effect.reuse, path, hash));
				reservation.path = path;
			} catch (error) {
				// 重命名可能已经生效，重试时仍须重新验证目标文件。
				if (!await local.exists(effect.reuse)) reservation.path = path;
				throw error;
			}
		} else if (download) {
			content = download.content;
			stat = await local.writeLocalBinary(path, content, download.mtime, false, true);
		} else {
			content = await local.readLocalBinary(path, false);
			if (md5(content) !== hash) throw new Error('Recovery copy changed. Preview again.');
			stat = { mtime: Date.parse(remote.modifiedTime) || Date.now(), size: content.byteLength };
		}
		result.moves += effect.moves;
		result.movedItems += effect.moves;
		if (effect.reuse !== path) result.conflicts.push(path);
		const copy = await transfer.create(path, content, stat, hash);
		reservation.md5 = hash;
		reservation.copyId = copy.id;
		result.uploads++;
		const base = state.base[file.path];
		const ancestor = base && context.markdown?.get(base.md5);
		if (ancestor && base && base.id === remote.id && download && remote.md5 && copy.id !== remote.id &&
			copy.md5 === download.hash && /\.md$/i.test(file.path)) {
			await drive.requireUnchanged(state.remoteNodes[remote.id]!);
			const merged = await mergeNote(context.app, file, base, ancestor, content, context.check, context.selfWrites);
			if (merged) {
				original = merged;
				(result.merged ??= []).push(file.path);
			}
		}
	}
	// 副本上传期间两端都可能被编辑。确认副本后才允许更新原件。
	const copy = reservation.copyId && state.remoteNodes[reservation.copyId];
	if (!copy || copy.id === remote.id || copy.md5 !== reservation.md5) throw new Error('Cannot verify conflict copy.');
	// 最终目录列表同时核对副本的唯一性、版本、大小和校验和。
	await transfer.upload(original, remote.id, {
		async verifyCopy(siblings) {
			verifyCopyDestination(siblings ?? await drive.listChildren(remote.parentId), path, copy);
			if (md5(await local.readLocalBinary(path, false)) !== reservation.md5)
				throw new Error('Conflict copy changed. Preview again.');
		},
	});
	result.uploads++;
	delete reservations[remote.id];
}
