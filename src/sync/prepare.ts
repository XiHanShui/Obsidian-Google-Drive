import { type ConfigChoices, compareConfig, resolveConfig } from './config-conflicts';
import type { App } from 'obsidian';
import type { GoogleDriveClient } from '../drive/client';
import type { SyncStore } from '../state/sync-store';
import type { PluginSettings, SyncPlan, SyncProgress, SyncState } from '../types';
import { ancestorDirsOf, syncFilter } from '../utils/path';
import { foldDirectoryMove } from './directory-moves';
import { receiveOnly, reserveCopies } from './effects';
import { buildSyncPlan } from './planner';
import { changedFiles } from './incremental';
import { fetchRemote, remoteTree, requireRoot } from './remote';
import { scanLocalVault } from './scanner';

export type Decision = { config: ConfigChoices } | 'receive' | 'sync' | 'create' | false;
export interface ReviewData {
	compareConfig: (path: string) => ReturnType<typeof compareConfig>;
	plan: SyncPlan;
	receivePlan?: SyncPlan;
	folderName: string;
	accountId: string;
	vaultName: string;
	root: string;
	initial: boolean;
	pendingMerge: boolean;
	remoteCount: number;
	changed: boolean;
	resumePath?: string;
	missingBaseline?: boolean;
}

export interface SyncExecutorOptions {
	app: App;
	pluginId: string;
	drive: GoogleDriveClient;
	store: SyncStore;
	loaded?: SyncState;
	settings: PluginSettings;
	accountId: string;
	allowInitial?: boolean;
	resumeAutomatic?: boolean;
	pauseRequested?: () => boolean;
	preview?: boolean;
	resumePath?: string;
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
	const { resumePath } = options;
	if ((options.onlyFile || resumePath) && (initial || state.pendingMerge)) throw new Error('Complete vault setup first.');
	// 只保留筛选规则，不记录被忽略的本地文件名。重新纳入时也能识别从未建立基线的草稿。
	const { syncNotes, syncAttachments, syncConfigDir, configGroups, ignorePatterns, pausedPaths } = settings;
	const selection = { syncNotes, syncAttachments, syncConfigDir, configGroups, ignorePatterns, pausedPaths };
	const previous = state.selection && JSON.stringify(state.selection) !== JSON.stringify(selection)
		? syncFilter(configDir, pluginId, { ...settings, ...state.selection }) : undefined;
	if (!options.onlyFile) state.selection = selection;
	const returning = new Set<string>(resumePath ? [resumePath] : []);
	const includes = syncFilter(configDir, pluginId, settings);
	const protectedFolders = new Set<string>();
	const filter = (path: string, type: 'file' | 'folder') => {
		if (includes(path, type)) {
			if (previous && (!options.onlyFile || options.onlyFile === path) && !previous(path, type)) returning.add(path);
			return true;
		}
		for (const dir of ancestorDirsOf(path)) protectedFolders.add(dir);
		return false;
	};
	if (resumePath && !filter(resumePath, 'file')) throw new Error('Include this path in your sync settings first.');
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
		filter,
	);
	check();
	onProgress?.({ phase: 'scanning', completed: 0, total: 1, detail: 'Scanning local vault' });
	const cached = options.forceFullScan || options.dirtyPaths === null
		? {} : previous || resumePath ? { ...state.base } : state.base;
	if (previous) {
		for (const entry of Object.values(state.base)) {
			if (!previous(entry.path, entry.type)) delete cached[entry.path];
		}
	}
	if (resumePath) delete cached[resumePath];
	const { snapshot, hashedCount, reusedCount } = await scanLocalVault(
		vault,
		cached,
		filter,
		settings.syncConfigDir,
		options.onlyFile ? new Set([options.onlyFile]) : options.dirtyPaths ?? undefined,
	);
	store.log('info', 'Local scan: ' + reusedCount + ' cached, ' + hashedCount + ' hashed.');
	check();
	const subset =
		!options.onlyFile && !resumePath && !checkpoint.dirty && !settings.syncConfigDir ? changedFiles(state, snapshot) : undefined;
	const remote = subset
		? { snapshot: subset.remote, protectedFolders: new Set<string>() }
		: remoteTree(state, filter);
	if (resumePath) {
		if (!checkpoint.verified) await requireRoot(drive, state.rootFolderId);
		const current = remote.snapshot.files[resumePath];
		if (current) await drive.requireUnchanged(state.remoteNodes[current.id]!);
		check();
	}
	const localView = subset?.local ?? snapshot;
	for (const path of Object.keys(remote.snapshot.files)) {
		if (snapshot.folders[path] || remote.snapshot.folders[path])
			throw new Error('File and folder share path: ' + path);
	}
	for (const path of Object.keys(localView.files)) {
		if (remote.snapshot.folders[path]) throw new Error('File and folder share path: ' + path);
	}
	onProgress?.({ phase: 'planning', completed: 0, total: 1, detail: 'Planning sync actions' });
	// 排除项从三方视图一起移除，持久化基线仍保留最后一次共同版本。
	const base = subset?.base ?? Object.create(null) as SyncState['base'];
	if (!subset) {
		for (const entry of Object.values(state.base)) {
			if (filter(entry.path, entry.type)) base[entry.path] = entry;
		}
	}
	// 任一端回退到旧基线也不代表用户同意用另一端覆盖。
	for (const path of state.configConflicts ?? []) {
		if (localView.files[path]?.isConfig && remote.snapshot.files[path]) delete base[path];
	}
	for (const dir of protectedFolders) remote.protectedFolders.add(dir);
	const plan = buildSyncPlan(localView, base, remote.snapshot, {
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
	return { state, snapshot, checkpoint, plan, receivePlan, remote, initial, returning: [...returning], resumePath };
}

type Prepared = Awaited<ReturnType<typeof prepareSync>>;

function reviewData(p: Prepared, changed: boolean, options: SyncExecutorOptions): ReviewData {
	return {
		compareConfig: path => compareConfig(options, p.plan, path),
		resumePath: p.resumePath,
		missingBaseline: p.returning.some(path => !p.state.base[path]),
		initial: p.initial, plan: p.plan, receivePlan: p.receivePlan, changed,
		pendingMerge: !!p.state.pendingMerge,
		root: p.state.rootFolderId, folderName: p.checkpoint.folderName ?? p.state.target!.folderName,
		accountId: p.state.target!.accountId, vaultName: p.state.target!.vaultName,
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
		state.rootFolderId, state.revision, state.target, state.pendingMerge, data.checkpoint.folderName,
		plan.actions.map(a => JSON.stringify(a)).sort(), plan.deletePreview,
		data.receivePlan?.actions.map(a => JSON.stringify(a)).sort(),
	]);
}

export async function approvedSync(options: SyncExecutorOptions) {
	const { drive, review, signal, settings } = options;
	const saved = options.loaded ?? await options.store.load();
	if (saved.pendingMerge && !options.allowInitial) return 'paused' as const;
	const copyDate = new Date();
	let current = await prepareSync(options, saved, copyDate);
	if (options.pauseRequested?.()) return;
	if (options.resumeAutomatic) {
		if (!current.checkpoint.verified) {
			await requireRoot(drive, current.state.rootFolderId);
			current.checkpoint.verified = true;
		}
		if (!current.returning.length && current.plan.actions.every(a =>
			a.kind === 'converge' || a.kind === 'convergeFolder' || a.kind === 'pruneBase')) return current;
	}
	const { local, remote } = current.plan.deletePreview;
	const count = local.length + remote.length;
	const bulk = settings.massDeleteThreshold > 0 && count >= settings.massDeleteThreshold;
	const directory = local.some(p => p.endsWith('/')) || remote.some(p => p.endsWith('/'));
	const required = options.resumeAutomatic || current.returning.length || options.forceFullScan || options.preview || current.initial || current.state.pendingMerge || bulk || directory;
	if (!required) return current;
	if (!review) return;
	let changed = false;
	for (;;) {
		signal?.throwIfAborted();
		const decision = await review(reviewData(current, changed, options));
		signal?.throwIfAborted();
		if (!decision) return;
		const before = signature(current);
		current = await prepareSync({ ...options, dirtyPaths: null }, undefined, copyDate);
		signal?.throwIfAborted();
		if (options.pauseRequested?.()) return;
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
		if (typeof decision === 'object') current.plan = resolveConfig(current.plan, decision.config);
		return current;
	}
}
