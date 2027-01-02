import { Platform } from 'obsidian';
import { DRIVE_BATCH_MAX_SIZE } from '../drive/batch';
import { sameRemote } from '../drive/client';
import type { RemoteNode, SyncAction, SyncResult } from '../types';
import { approvedSync, deletionApproval, type SyncExecutorOptions } from './approval';
export type { SyncExecutorOptions } from './approval';
import { createTransferAimd, mapBySize, mapConcurrent } from '../utils/async';
import { baseNameOf, parentPathOf } from '../utils/path';
import { renameDirectory } from './directory-moves';
import { trashRemoteBatch } from './deletions';
import { remoteFolders } from './folders';
import { localFiles } from './local';
import { prepareLocalWrites } from './receive-only';
import { requireRoot } from './remote';
import { rememberFile, transfers } from './transfers';
import { saveRecoveryCopy } from './recovery';
import { restoreInterruptedMoves, syncConflict } from './conflict-copies';
import { RevisionRescueError } from './revisions-rescue';
import {
	extractBootstrapEntry,
	publishBootstrapSnapshot,
	shouldPublishBootstrapSnapshot,
	tryDownloadBootstrapSnapshot,
	type BootstrapManifestEntry,
} from './bootstrap-snapshot';

export async function runSync(options: SyncExecutorOptions): Promise<SyncResult> {
	const started = Date.now();
	const { app, drive, store, onProgress, signal } =
		options;
	const check = () => signal?.throwIfAborted();
	const { vault } = app;
	const { adapter } = vault;
	const result: SyncResult = {
		status: 'ok',
		uploads: 0,
		skipped: 0,
		downloads: 0,
		moves: 0,
		movedItems: 0,
		deletes: 0,
		folderRemovals: 0,
		folderCreates: 0,
		conflicts: [],
		errors: [],
		durationMs: 0,
	};
	const finish = (status: SyncResult['status']) => ({
		...result,
		status,
		durationMs: Date.now() - started,
	});
	const prepared = await approvedSync(options);
	if (prepared === 'paused') return { ...finish('cancelled'), pendingMerge: true };
	if (!prepared) return finish('cancelled');
	check();
	const { state, plan, snapshot, checkpoint, remote } = prepared;
	if (state.pendingMerge) result.pendingMerge = true;
	result.skipped = plan.summary.skipped;
	const { actions } = plan;
	const unresolved = actions.flatMap(a => a.kind === 'conflict' && !a.receive && a.local.isConfig ? [a.path] : []);
	const pending = new Set(unresolved);
	for (const path of unresolved) store.log('warn', '', { path, action: 'conflict' });
	for (const a of actions) if ('configResolution' in a && a.configResolution) pending.add(a.path);
	// 未纳入本次比较的配置仍须保留上次的选择提示。
	const deferred = state.configConflicts?.filter(path => !snapshot.files[path] || !remote.snapshot.files[path]) ?? [];
	if (!actions.length) {
		if (options.onlyFile) return finish('ok');
		onProgress?.({ phase: 'saving', completed: 0, total: 0, detail: 'Saving sync state' });
		state.lastSyncAt = Date.now();
		state.changesPageToken = checkpoint.token;
		check();
		if (checkpoint.dirty || !state.revision) {
			await store.commit(state, check, { compact: Boolean(options.forceFullScan || prepared.initial || state.pendingMerge) });
		} else {
			await store.saveCursor(state, check);
		}
		if (!signal?.aborted) await options.onCommitted?.(state.base);
		if (
			options.settings.enableBootstrapSnapshot &&
			!state.pendingMerge &&
			!signal?.aborted &&
			shouldPublishBootstrapSnapshot(state, Date.now())
		) {
			try {
				await publishBootstrapSnapshot({
					app,
					pluginId: options.pluginId,
					drive,
					store,
					settings: options.settings,
					state,
					check,
				});
			} catch {
				if (!signal?.aborted) store.log('warn', 'Could not update bootstrap snapshot.');
			}
		}
		return finish('ok');
	}

	const deletes = deletionApproval(prepared, drive);
	check();
	// 刚通过 listChanges 核实云端无变更的常规文件更新与冲突解决无需重复校验根目录。
	const skipRootCheck =
		!checkpoint.verified &&
		!deletes &&
		actions.every(
			(a) =>
				(a.kind === 'uploadUpdate' && !a.local.isConfig && !a.configResolution) ||
				(a.kind === 'conflict' && !a.receive && !a.local.isConfig),
		);
	if ((!checkpoint.verified && !skipRootCheck) || deletes) await requireRoot(drive, state.rootFolderId);
	check();
	const commit = await prepareLocalWrites(state, actions, store, check, result.errors);
	const folderCreated = () => { result.folderCreates++; };
	const local = localFiles(app, snapshot, check, folderCreated, commit, options.selfWrites);
	const folders = remoteFolders(state, remote.snapshot, drive, check, folderCreated);
	const ensureRemote = folders.ensure;
	const markdown = options.settings.autoMergeMarkdown ? store.markdown : undefined;
	const transfer = transfers(state, drive, local, ensureRemote, check, markdown);
	const byKind = <K extends SyncAction['kind']>(kind: K) =>
		actions.filter((a): a is Extract<SyncAction, { kind: K }> => a.kind === kind);
	let completed = unresolved.length;
	const total = actions.length;
	onProgress?.({ phase: 'executing', completed, total });
	const attempt = async (act: SyncAction, work: () => Promise<void | false>) => {
		// 只在动作之间暂停，让已发出的写入和冲突副本完整落盘。
		if (options.pauseRequested?.()) return;
		const path = 'path' in act ? act.path : act.toPath;
		try {
			check();
			const applied = await work();
			if (applied !== false && act.kind !== 'convergeFolder') store.log('info', '', {
				path, from: 'fromPath' in act ? act.fromPath : undefined,
				action: act.kind === 'conflict' && result.merged?.includes(path) ? 'merged' : act.kind,
			});
			pending.delete(path);
		} catch (error) {
			// Drive 和磁盘异常可能包含响应正文或凭据。只传递计划中的相对路径。
			result.errors.push(path);
			if (error instanceof RevisionRescueError) {
				(result.revisionRescueFailures ??= []).push(path);
				store.log('error', '', { path, action: 'revisionRescue' });
			} else {
				store.log('error', '', { path, action: act.kind });
			}
		}
		if (!signal?.aborted)
			onProgress?.({ phase: 'executing', completed: ++completed, total, detail: path });
	};

	for (const act of byKind('renameFolder')) {
		await attempt(act, async () => {
			await renameDirectory(act, app, drive, state, snapshot, local.verify, check, options.selfWrites, options.dirtyPaths);
			result.moves++;
			result.movedItems += 1 + act.descendants.length;
		});
	}
	for (const act of byKind('converge')) {
		rememberFile(state, act.path, act.remote, act.local);
		completed++;
	}
	for (const act of byKind('pruneBase')) {
		delete state.base[act.path];
		completed++;
	}
	for (const act of [...byKind('convergeFolder'), ...byKind('localCreateFolder')]) {
		await attempt(act, async () => {
			if (act.kind === 'localCreateFolder') await local.ensureLocalFolder(act.path, act.isConfig);
			const { id, parentId, modifiedTime } = act.remote;
			state.base[act.path] = {
				id,
				parentId,
				path: act.path,
				type: 'folder',
				localMtime: 0,
				localSize: 0,
				md5: '',
				remoteModifiedTime: modifiedTime,
			};
		});
	}
	const transferAimd = createTransferAimd(Boolean(Platform.isDesktopApp));
	drive.setRateLimitHandler?.(() => transferAimd.onRateLimit());
	let seededBootstrapFromArchive = false;
	try {
	await folders.createByLevel(byKind('remoteCreateFolder'), attempt, options.pauseRequested);
	for (const act of byKind('localMove')) {
		await attempt(act, async () => {
			const { fromPath, toPath, isConfig } = act;
			await local.ensureLocalFolder(parentPathOf(toPath), isConfig);
			await local.verify(fromPath);
			if (await adapter.exists(toPath)) throw new Error('Destination already exists.');
			check();
			const existing = vault.getFileByPath(fromPath);
			if (!isConfig && existing) {
				const token = options.selfWrites?.record({
					path: toPath,
					fromPath,
					kind: 'file',
					op: 'rename',
					mtime: existing.stat.mtime,
					size: existing.stat.size,
				});
				try {
					await app.fileManager.renameFile(existing, toPath);
				} catch (error) {
					if (token) options.selfWrites?.cancel(token);
					throw error;
				}
				const movedStat = await adapter.stat(toPath);
				if (token && movedStat) options.selfWrites?.update(token, { mtime: movedStat.mtime, size: movedStat.size });
			} else await adapter.rename(fromPath, toPath);
			const stat = await adapter.stat(toPath);
			if (!stat) throw new Error('Moved file missing.');
			rememberFile(state, toPath, act.remote, { ...stat, md5: act.remote.md5 });
			delete state.base[fromPath];
			result.moves++;
			result.movedItems++;
		});
	}
	const remoteMoves = byKind('remoteMove');
	if (remoteMoves.length >= 2 && typeof drive.batchMoveOrRename === 'function') {
		const candidates: { act: (typeof remoteMoves)[number]; parent: string; source: RemoteNode }[] = [];
		for (const act of remoteMoves) {
			if (options.pauseRequested?.()) break;
			try {
				check();
				const parent = await ensureRemote(parentPathOf(act.toPath));
				const source = state.remoteNodes[act.fileId];
				if (!source) throw new Error('Missing move source.');
				candidates.push({ act, parent, source });
			} catch (err) {
				check();
				await attempt(act, async () => {
					throw err;
				});
			}
		}
		if (candidates.length && !options.pauseRequested?.()) {
			const verified: typeof candidates = [];
			if (candidates.length >= 2 && typeof drive.batchGetNodes === 'function') {
				check();
				let fetched: Awaited<ReturnType<typeof drive.batchGetNodes>> | undefined;
				try {
					fetched = await drive.batchGetNodes(candidates.map((c) => c.source.id));
				} catch (err) {
					check();
					for (const c of candidates) {
						await attempt(c.act, async () => {
							throw err;
						});
					}
				}
				if (fetched) {
					for (let i = 0; i < candidates.length; i++) {
						const c = candidates[i]!;
						const res = fetched[i];
						if (!res?.ok || !res.node || !sameRemote(c.source, res.node)) {
							await attempt(c.act, async () => {
								throw res?.error ?? new Error('Drive item changed during sync: ' + c.source.name);
							});
							continue;
						}
						verified.push(c);
					}
				}
			} else {
				for (const c of candidates) {
					if (options.pauseRequested?.()) break;
					try {
						check();
						await drive.requireUnchanged(c.source);
						verified.push(c);
					} catch (err) {
						check();
						await attempt(c.act, async () => {
							throw err;
						});
					}
				}
			}
			for (let offset = 0; offset < verified.length; offset += DRIVE_BATCH_MAX_SIZE) {
				if (options.pauseRequested?.()) break;
				const chunk = verified.slice(offset, offset + DRIVE_BATCH_MAX_SIZE);
				if (chunk.length === 1) {
					const v = chunk[0]!;
					await attempt(v.act, async () => {
						check();
						const node = await drive.moveOrRename(v.act.fileId, {
							name: baseNameOf(v.act.toPath),
							addParentId: v.parent,
							removeParentId: v.source.parentId,
						});
						rememberFile(state, v.act.toPath, node, v.act.local);
						state.remoteNodes[node.id] = node;
						delete state.base[v.act.fromPath];
						result.moves++;
						result.movedItems++;
					});
					continue;
				}
				check();
				let moved: Awaited<ReturnType<typeof drive.batchMoveOrRename>> | undefined;
				try {
					moved = await drive.batchMoveOrRename(
						chunk.map((v) => ({
							fileId: v.act.fileId,
							name: baseNameOf(v.act.toPath),
							addParentId: v.parent,
							removeParentId: v.source.parentId,
						})),
					);
				} catch (err) {
					check();
					for (const v of chunk) {
						await attempt(v.act, async () => {
							throw err;
						});
					}
					continue;
				}
				for (let i = 0; i < chunk.length; i++) {
					const v = chunk[i]!;
					const res = moved[i];
					await attempt(v.act, async () => {
						if (!res?.ok || !res.node) {
							throw res?.error ?? new Error('Drive move failed.');
						}
						rememberFile(state, v.act.toPath, res.node, v.act.local);
						state.remoteNodes[res.node.id] = res.node;
						delete state.base[v.act.fromPath];
						result.moves++;
						result.movedItems++;
					});
				}
			}
		}
	} else {
		await mapConcurrent(remoteMoves, 4, (act) =>
			attempt(act, async () => {
				const parent = await ensureRemote(parentPathOf(act.toPath));
				const source = state.remoteNodes[act.fileId];
				if (!source) throw new Error('Missing move source.');
				await drive.requireUnchanged(source);
				check();
				const node = await drive.moveOrRename(act.fileId, {
					name: baseNameOf(act.toPath),
					addParentId: parent,
					removeParentId: source.parentId,
				});
				rememberFile(state, act.toPath, node, act.local);
				state.remoteNodes[node.id] = node;
				delete state.base[act.fromPath];
				result.moves++;
				result.movedItems++;
			}),
		);
	}
	const downloadActions = byKind('download');
	let remainingDownloads = downloadActions;
	if (
		options.settings.enableBootstrapSnapshot &&
		(prepared.initial || Boolean(state.pendingMerge)) &&
		downloadActions.some((a) => !a.local && !a.isConfig && !a.configResolution && Boolean(a.remote.md5))
	) {
		const bundle = await tryDownloadBootstrapSnapshot({ drive, store, state, check, signal });
		if (bundle) {
			const fromSnapshot: { act: (typeof downloadActions)[number]; entry: BootstrapManifestEntry }[] = [];
			const rest: (typeof downloadActions)[number][] = [];
			for (const act of downloadActions) {
				const entry =
					!act.local && !act.isConfig && !act.configResolution && act.remote.md5 && !snapshot.files[act.path]
						? bundle.decoded.entriesByPath.get(act.path) ?? bundle.decoded.entriesById.get(act.remote.id)
						: undefined;
				if (entry && entry.id === act.remote.id && entry.md5 === act.remote.md5 && entry.size === act.remote.size) {
					fromSnapshot.push({ act, entry });
				} else {
					rest.push(act);
				}
			}
			for (const { act, entry } of fromSnapshot) {
				if (options.pauseRequested?.()) break;
				let content: ArrayBuffer;
				try {
					content = extractBootstrapEntry(bundle.decoded, entry);
				} catch {
					// 单条校验异常时透明回退到普通单文件下载，绝不阻断初始化。
					rest.push(act);
					continue;
				}
				await attempt(act, async () => {
					const mtime = Date.parse(act.remote.modifiedTime) || Date.now();
					const stat = await local.writeLocalBinary(act.path, content, mtime, false);
					rememberFile(state, act.path, act.remote, { ...stat, md5: entry.md5 });
					markdown?.remember(act.path, entry.md5, content);
					result.downloads++;
				});
			}
			remainingDownloads = rest;
			if (!state.bootstrapSnapshot) {
				state.bootstrapSnapshot = {
					fileId: bundle.node.id,
					createdAt: bundle.decoded.manifest.createdAt,
					changesCount: remainingDownloads.length,
					changesPageToken: bundle.decoded.manifest.changesPageToken,
				};
				seededBootstrapFromArchive = true;
			}
		}
	}
	await mapBySize(
		remainingDownloads,
		(a) => a.remote.size,
		transferAimd,
		(act) =>
			attempt(act, async () => {
				await transfer.download(act);
				result.downloads++;
			}),
	);
	const optimisticRescue = {
		deviceName: options.settings.deviceName,
		onRescued: (copyPath: string) => {
			result.conflicts.push(copyPath);
			result.downloads++;
			result.uploads++;
			store.log('info', '', { path: copyPath, action: 'conflict' });
		},
	};
	await mapBySize(
		byKind('conflict').filter(a => a.receive || !a.local.isConfig),
		(a) => Math.max(a.local.size, a.remote.size),
		// 不同目录的同名文件可能同时恢复到同一个本地目录。
		state.pendingMerge ? 1 : 2,
		(act) => attempt(act, () => syncConflict(act, {
			state, local, transfer, result, app, check,
			selfWrites: options.selfWrites,
			optimistic: !act.receive && !act.local.isConfig ? optimisticRescue : undefined,
			markdown: 'direct' in prepared ? markdown : undefined,
			saveRecovery: (file, path) => saveRecoveryCopy(app, drive, file, check, path),
		})),
	);
	await mapBySize(
		[...byKind('uploadCreate'), ...byKind('uploadUpdate')],
		(a) => a.local.size,
		transferAimd,
		(act) =>
			attempt(act, async () => {
				const optimistic =
					act.kind === 'uploadUpdate' &&
					!act.local.isConfig &&
					!act.configResolution
						? optimisticRescue
						: undefined;
				await transfer.upload(
					act.local,
					act.kind === 'uploadUpdate' ? act.fileId : undefined,
					{ optimistic },
				);
				result.uploads++;
			}),
	);

	if (signal?.aborted) await restoreInterruptedMoves(state, actions, store);
	// 前置操作失败时，不能按预计会成功的移动结果回收源目录。
	check();
	if (deletes && !result.errors.length) {
		if (
			actions.some((a) =>
				[
					'renameFolder',
					'download',
					'uploadCreate',
					'uploadUpdate',
					'conflict',
					'remoteMove',
					'localMove',
				].includes(a.kind),
			)
		) {
			await requireRoot(drive, state.rootFolderId);
			check();
		}
		await trashRemoteBatch(
			byKind('remoteTrash'),
			drive,
			state,
			deletes.remote,
			adapter,
			check,
			attempt,
			(removed) => {
				result.deletes += removed.items;
				result.folderRemovals += removed.folders;
			},
			options.pauseRequested,
		);
		for (const act of [...byKind('localTrash'), ...byKind('localRemoveEmptyDir')]) {
			if (result.errors.length) break;
			await attempt(act, async () => {
				if (!await deletes.removeLocal(act, local)) return false;
				if (act.kind === 'localRemoveEmptyDir') result.folderRemovals++;
				result.deletes++;
				return;
			});
		}
	}
	} finally {
		drive.setRateLimitHandler?.(undefined);
	}

	check();
	onProgress?.({ phase: 'saving', completed, total, detail: 'Saving sync state' });
	const paused = options.pauseRequested?.() && completed < total;
	if (pending.size) result.configConflicts = [...pending];
	if (!options.onlyFile) {
		const remaining = [...deferred, ...pending];
		state.configConflicts = remaining.length ? remaining : undefined;
	}
	const { changesPageToken, lastSyncAt } = state;
	const cleanFullSync = !paused && !result.errors.length && !pending.size && !unresolved.length && !options.onlyFile;
	if (!paused && !result.errors.length && !pending.size && !options.onlyFile) {
		state.changesPageToken = checkpoint.token;
		state.lastSyncAt = Date.now();
	}
	if (cleanFullSync && !state.pendingMerge && options.settings.enableBootstrapSnapshot && state.bootstrapSnapshot && !seededBootstrapFromArchive) {
		const changedFilesCount = result.uploads + result.downloads + result.moves + result.deletes;
		if (changedFilesCount > 0) {
			state.bootstrapSnapshot = {
				...state.bootstrapSnapshot,
				changesCount: state.bootstrapSnapshot.changesCount + changedFilesCount,
			};
		}
	}
	const compact = Boolean(options.forceFullScan || prepared.initial || state.pendingMerge);
	try {
		await store.commit(state, check, { compact });
	} catch {
		check();
		// 索引替换未完成。只补存已完成的动作，保留旧游标供下次重放。
		result.errors.push('Local index');
		await store.save({ ...state, changesPageToken, lastSyncAt }, check);
	}
	if (paused && !result.errors.length) return finish('paused');
	if (!result.errors.length && !options.onlyFile && !signal?.aborted) await options.onCommitted?.(state.base);
	if (
		cleanFullSync &&
		!state.pendingMerge &&
		!signal?.aborted &&
		options.settings.enableBootstrapSnapshot &&
		shouldPublishBootstrapSnapshot(state, Date.now())
	) {
		try {
			await publishBootstrapSnapshot({
				app,
				pluginId: options.pluginId,
				drive,
				store,
				settings: options.settings,
				state,
				check,
			});
		} catch {
			if (!signal?.aborted) store.log('warn', 'Could not update bootstrap snapshot.');
		}
	}
	return finish(result.errors.length || unresolved.length ? 'partial' : 'ok');
}
