import type { App } from 'obsidian';
import type { GoogleDriveClient } from '../drive/client';
import type { SyncStore } from '../state/sync-store';
import type { PluginSettings, SyncPlan, SyncProgress, SyncState } from '../types';
import { syncFilter } from '../utils/path';
import { foldDirectoryMove } from './directory-moves';
import { receiveOnly, reserveCopies } from './effects';
import { buildSyncPlan } from './planner';
import { changedFiles } from './incremental';
import { fetchRemote, remoteTree, requireRoot } from './remote';
import { scanLocalVault } from './scanner';

export type Decision = 'receive' | 'sync' | 'create' | false;
export interface ReviewData {
	plan: SyncPlan;
	receivePlan?: SyncPlan;
	folderName: string;
	root: string;
	initial: boolean;
	pendingMerge: boolean;
	remoteCount: number;
	changed: boolean;
}

export interface SyncExecutorOptions {
	app: App;
	pluginId: string;
	drive: GoogleDriveClient;
	store: SyncStore;
	settings: PluginSettings;
	accountId: string;
	allowInitial?: boolean;
	preview?: boolean;
	onlyFile?: string;
	review?: (data: ReviewData) => Promise<Decision>;
	signal?: AbortSignal;
	forceFullScan?: boolean;
	dirtyPaths?: ReadonlySet<string> | null;
	onCommitted?: (base: SyncState['base']) => Promise<void> | undefined;
	onProgress?: (progress: SyncProgress) => void;
}

export async function prepareSync(options: SyncExecutorOptions, loaded?: SyncState, copyDate = new Date()) {
	const { app, store, settings, pluginId, drive, accountId, onProgress, signal } = options;
	const check = () => signal?.throwIfAborted();
	const { vault } = app;
	const { configDir } = vault;
	const state = loaded ?? await store.load();
	// 路径来自用户文件名，不能与 Object 原型上的键混淆。
	Object.setPrototypeOf(state.base, null);
	check();
	const initial = !state.rootFolderId;
	if (options.onlyFile && (initial || state.pendingMerge)) throw new Error('Complete vault setup first.');
	const filter = syncFilter(configDir, pluginId, settings);
	if (options.onlyFile && !filter(options.onlyFile, 'file')) throw new Error('File is paused or excluded.');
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
		options.onlyFile ? new Set([options.onlyFile]) : options.dirtyPaths ?? undefined,
	);
	store.log('info', 'Local scan: ' + reusedCount + ' cached, ' + hashedCount + ' hashed.');
	check();
	const subset =
		!options.onlyFile && !checkpoint.dirty && !settings.syncConfigDir ? changedFiles(state, snapshot) : undefined;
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
		configDir, deviceName: settings.deviceName, copyDate,
		protectedFolders: remote.protectedFolders,
	});
	if (!subset) foldDirectoryMove(plan, state, snapshot, remote.snapshot, remote.protectedFolders);
	const file = options.onlyFile;
	if (file) {
		if (!snapshot.files[file]) throw new Error('Local file unavailable.');
		if (plan.actions.some(a => 'fromPath' in a && [a.fromPath, a.toPath].some(
			path => file === path || file.startsWith(path + '/'),
		))) throw new Error('File is part of a move. Preview the whole vault.');
		plan.actions = plan.actions.filter(a => 'path' in a && a.path === file);
		if (plan.actions.some(a => !['converge', 'uploadCreate', 'uploadUpdate', 'download', 'conflict'].includes(a.kind)))
			throw new Error('Review the deletion in a full vault preview.');
		plan.deletePreview = { local: [], remote: [] };
	}
	await reserveCopies(plan, vault, state, remote.snapshot);
	const receivePlan = initial && state.rootFolderId ? await receiveOnly(plan, vault, copyDate) : undefined;
	return { state, snapshot, checkpoint, plan, receivePlan, remote, initial };
}

type Prepared = Awaited<ReturnType<typeof prepareSync>>;

function reviewData(p: Prepared, changed: boolean): ReviewData {
	return {
		initial: p.initial, plan: p.plan, receivePlan: p.receivePlan, changed,
		pendingMerge: !!p.state.pendingMerge,
		root: p.state.rootFolderId, folderName: p.state.target!.folderName,
		remoteCount: Object.keys(p.state.remoteNodes).length,
	};
}

// 异步读盘完成顺序可能不同，比较内容时忽略动作排列顺序。
function signature(data: Prepared) {
	const { state, plan, snapshot } = data;
	// 合并目录操作后，动作本身不再携带各子项的版本。
	const versions: string[] = [];
	const capture = (source: string, local = source) => {
		const path = source.replace(/\/$/, '');
		const base = state.base[path];
		versions.push(JSON.stringify([path, base && state.remoteNodes[base.id], snapshot.files[local]]));
	};
	for (const path of [...plan.deletePreview.local, ...plan.deletePreview.remote]) capture(path);
	for (const action of plan.actions) {
		if (action.kind !== 'renameFolder') continue;
		const { fromPath, toPath, onDrive, descendants } = action;
		for (const path of [fromPath, ...descendants]) {
			capture(path, onDrive ? toPath + path.slice(fromPath.length) : path);
		}
	}
	return JSON.stringify([
		versions.sort(),
		state.rootFolderId, state.revision, state.target, state.pendingMerge,
		plan.actions.map(a => JSON.stringify(a)).sort(), plan.deletePreview,
		data.receivePlan?.actions.map(a => JSON.stringify(a)).sort(),
	]);
}

export async function approvedSync(options: SyncExecutorOptions) {
	const { drive, review, signal, settings } = options;
	const saved = await options.store.load();
	if (saved.pendingMerge && !options.allowInitial) return 'paused' as const;
	const copyDate = new Date();
	let current = await prepareSync(options, saved, copyDate);
	const { local, remote } = current.plan.deletePreview;
	const count = local.length + remote.length;
	const bulk = settings.massDeleteThreshold > 0 && count >= settings.massDeleteThreshold;
	const directory = local.some(p => p.endsWith('/')) || remote.some(p => p.endsWith('/'));
	const required = options.preview || current.initial || current.state.pendingMerge || bulk || directory;
	if (!required) return current;
	if (!review) return;
	let changed = false;
	for (;;) {
		signal?.throwIfAborted();
		const decision = await review(reviewData(current, changed));
		signal?.throwIfAborted();
		if (!decision) return;
		const before = signature(current);
		current = await prepareSync({ ...options, dirtyPaths: null }, undefined, copyDate);
		signal?.throwIfAborted();
		if (before !== signature(current)) {
			changed = true;
			continue;
		}
		const { state, checkpoint, initial } = current;
		if (!state.rootFolderId) {
			if (!initial || decision !== 'create') throw new Error('Choose an existing Drive folder.');
			state.rootFolderId = await drive.createRootFolder(state.target!.folderName);
			await requireRoot(drive, state.rootFolderId);
			checkpoint.token = await drive.getStartPageToken();
			if (!checkpoint.token) throw new Error('Missing Drive checkpoint.');
			checkpoint.verified = true;
		} else if (decision === 'create' || (decision === 'receive' && !initial)) {
			throw new Error('The sync target changed. Preview again.');
		}
		if (decision === 'receive') {
			if (!current.receivePlan) throw new Error('Preview downloads again.');
			state.pendingMerge = true;
			current.plan = current.receivePlan;
		} else if (state.pendingMerge) {
			delete state.pendingMerge;
			checkpoint.dirty = true;
		}
		return current;
	}
}
