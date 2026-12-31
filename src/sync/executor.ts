import type { App } from 'obsidian';
import type { GoogleDriveClient } from '../drive/client';
import type { SyncStore } from '../state/sync-store';
import type {
	PluginSettings,
	SyncAction,
	SyncPlan,
	SyncProgress,
	SyncResult,
	SyncState,
} from '../types';
import { mapBySize, mapConcurrent } from '../utils/async';
import { baseNameOf, createPathFilter, parentPathOf, parseIgnorePatterns } from '../utils/path';
import { foldDirectoryMove, renameDirectory } from './directory-moves';
import { trashRemote } from './deletions';
import { remoteFolders } from './folders';
import { localFiles } from './local';
import { buildSyncPlan } from './planner';
import { changedFiles } from './incremental';
import { fetchRemote, remoteTree, requireRoot } from './remote';
import { scanLocalVault } from './scanner';
import { rememberFile, transfers } from './transfers';

export interface SyncExecutorOptions {
	app: App;
	pluginId: string;
	drive: GoogleDriveClient;
	store: SyncStore;
	settings: PluginSettings;
	accountId: string;
	allowInitial?: boolean;
	signal?: AbortSignal;
	forceFullScan?: boolean;
	dirtyPaths?: ReadonlySet<string> | null;
	onCommitted?: (base: SyncState['base']) => Promise<void> | undefined;
	onProgress?: (progress: SyncProgress) => void;
	confirmMassDelete?: (plan: SyncPlan) => Promise<boolean>;
}

export async function runSync(options: SyncExecutorOptions): Promise<SyncResult> {
	const started = Date.now();
	const { app, drive, store, settings, pluginId, accountId, onProgress, confirmMassDelete, signal } =
		options;
	const check = () => signal?.throwIfAborted();
	const { vault } = app;
	const { configDir, adapter } = vault;
	const result: SyncResult = {
		status: 'ok',
		uploads: 0,
		downloads: 0,
		moves: 0,
		deletes: 0,
		conflicts: [],
		errors: [],
		durationMs: 0,
	};
	const finish = (status: SyncResult['status']) => ({
		...result,
		status,
		durationMs: Date.now() - started,
	});
	const state = await store.load();
	// 路径来自用户文件名，不能与 Object 原型上的键混淆。
	Object.setPrototypeOf(state.base, null);
	check();
	const filter = createPathFilter({
		configDir,
		pluginId,
		syncConfigDir: settings.syncConfigDir,
		ignorePatterns: parseIgnorePatterns(settings.ignorePatterns),
	});
	const vaultName = vault.getName();
	onProgress?.({ phase: 'fetching', completed: 0, total: 1, detail: 'Fetching Drive changes' });
	const checkpoint = await fetchRemote(
		state,
		drive,
		{
			vaultName,
			accountId,
			clientId: settings.clientId,
			scope: settings.oauthScope,
			folderName: settings.remoteFolderName.trim() || vaultName,
		},
		!!options.forceFullScan,
		!!options.allowInitial,
	);
	check();
	onProgress?.({ phase: 'scanning', completed: 0, total: 1, detail: 'Scanning local vault' });
	const { snapshot, hashedCount, reusedCount } = await scanLocalVault(
		vault,
		options.forceFullScan || options.dirtyPaths === null ? {} : state.base,
		filter,
		settings.syncConfigDir,
		options.dirtyPaths ?? undefined,
	);
	store.log('info', 'Local scan: ' + reusedCount + ' cached, ' + hashedCount + ' hashed.');
	check();
	const subset =
		!checkpoint.dirty && !settings.syncConfigDir ? changedFiles(state, snapshot) : undefined;
	const remote = subset
		? { snapshot: subset.remote, protectedFolders: new Set<string>() }
		: remoteTree(state, filter);
	const localView = subset?.local ?? snapshot;
	for (const path of Object.keys(remote.snapshot.files)) {
		if (snapshot.folders[path] || remote.snapshot.folders[path])
			throw new Error('File and folder share path: ' + path);
	}
	for (const path of Object.keys(localView.files)) {
		if (remote.snapshot.folders[path]) throw new Error('File and folder share path: ' + path);
	}
	onProgress?.({ phase: 'planning', completed: 0, total: 1, detail: 'Planning sync actions' });
	const plan = buildSyncPlan(localView, subset?.base ?? state.base, remote.snapshot, {
		configDir,
		protectedFolders: remote.protectedFolders,
	});
	if (!subset) foldDirectoryMove(plan, state, snapshot, remote.snapshot, remote.protectedFolders);
	const { actions, deletePreview } = plan;
	if (!actions.length) {
		state.lastSyncAt = Date.now();
		state.changesPageToken = checkpoint.token;
		check();
		if (checkpoint.dirty || !state.revision) await store.save(state, check);
		else await store.saveCursor(state);
		if (!signal?.aborted) await options.onCommitted?.(state.base);
		return finish('ok');
	}

	const deletes = deletePreview.local.length + deletePreview.remote.length;
	if (settings.massDeleteThreshold > 0 && deletes >= settings.massDeleteThreshold) {
		if (!(await confirmMassDelete?.(plan))) return finish('cancelled');
	}
	check();
	const parallelCheck =
		!checkpoint.verified && actions.length === 1 && actions[0]?.kind === 'uploadUpdate';
	if ((!checkpoint.verified && !parallelCheck) || deletes) await requireRoot(drive, state.rootFolderId);
	check();
	const local = localFiles(app, snapshot, check);
	const ensureRemote = remoteFolders(state, remote.snapshot, drive, check);
	const transfer = transfers(state, drive, local, ensureRemote, check);
	const byKind = <K extends SyncAction['kind']>(kind: K) =>
		actions.filter((a): a is Extract<SyncAction, { kind: K }> => a.kind === kind);
	let completed = 0;
	const total = actions.length;
	const attempt = async (act: SyncAction, work: () => Promise<void>) => {
		const path = 'path' in act ? act.path : act.toPath;
		try {
			check();
			await work();
		} catch (error) {
			const message =
				act.kind + ' ' + path + ': ' + (error instanceof Error ? error.message : String(error));
			result.errors.push(message);
			store.log('error', message);
		}
		if (!signal?.aborted)
			onProgress?.({ phase: 'executing', completed: ++completed, total, detail: path });
	};

	for (const act of byKind('renameFolder')) {
		await attempt(act, async () => {
			await renameDirectory(act, app, drive, state, snapshot, local.verify, check);
			result.moves++;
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
	await mapConcurrent(byKind('remoteCreateFolder'), 4, (act) =>
		attempt(act, async () => {
			await ensureRemote(act.path);
		}),
	);
	for (const act of byKind('localMove')) {
		await attempt(act, async () => {
			const { fromPath, toPath, isConfig } = act;
			await local.ensureLocalFolder(parentPathOf(toPath), isConfig);
			await local.verify(fromPath);
			if (await adapter.exists(toPath)) throw new Error('Destination already exists.');
			check();
			const existing = vault.getFileByPath(fromPath);
			if (!isConfig && existing) await app.fileManager.renameFile(existing, toPath);
			else await adapter.rename(fromPath, toPath);
			const stat = await adapter.stat(toPath);
			if (!stat) throw new Error('Moved file missing.');
			rememberFile(state, toPath, act.remote, { ...stat, md5: act.remote.md5 });
			delete state.base[fromPath];
			result.moves++;
		});
	}
	await mapConcurrent(byKind('remoteMove'), 4, (act) =>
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
		}),
	);
	await mapBySize(
		byKind('download'),
		(a) => a.remote.size,
		4,
		(act) =>
			attempt(act, async () => {
				await transfer.download(act.remote, act.isConfig);
				result.downloads++;
			}),
	);
	await mapBySize(
		byKind('conflict'),
		(a) => Math.max(a.local.size, a.remote.size),
		2,
		(act) =>
			attempt(act, async () => {
				const copy = await transfer.conflict(act.local, act.remote, settings.deviceName);
				result.conflicts.push(copy);
				result.uploads += 2;
				store.log('warn', 'Saved conflict copy: ' + copy);
			}),
	);
	await mapBySize(
		[...byKind('uploadCreate'), ...byKind('uploadUpdate')],
		(a) => a.local.size,
		4,
		(act) =>
			attempt(act, async () => {
				await transfer.upload(
					act.local,
					act.kind === 'uploadUpdate' ? act.fileId : undefined,
					parallelCheck,
				);
				result.uploads++;
			}),
	);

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
		const approved = new Set(deletePreview.remote);
		await mapConcurrent(byKind('remoteTrash'), 4, (act) =>
			attempt(act, async () => {
				if (await adapter.exists(act.path)) throw new Error('Local path was restored.');
				await trashRemote(drive, state, act, approved, check);
				result.deletes++;
			}),
		);
		for (const act of byKind('localTrash')) {
			if (result.errors.length) break;
			await attempt(act, async () => {
				await local.trashLocalPath(act.path, act.isConfig);
				delete state.base[act.path];
				result.deletes++;
			});
		}
		for (const act of byKind('localRemoveEmptyDir')) {
			if (result.errors.length) break;
			await attempt(act, async () => {
				if (await local.removeLocalEmptyDir(act.path, act.isConfig)) {
					delete state.base[act.path];
					result.deletes++;
				}
			});
		}
	}

	check();
	onProgress?.({ phase: 'saving', completed, total, detail: 'Saving sync state' });
	if (!result.errors.length) {
		state.changesPageToken = checkpoint.token;
		state.lastSyncAt = Date.now();
	}
	await store.save(state, check);
	if (!result.errors.length && !signal?.aborted) await options.onCommitted?.(state.base);
	return finish(result.errors.length ? 'partial' : 'ok');
}
