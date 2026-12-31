import { type ConfigChoices, compareConfig, resolveConfig } from './config-conflicts';
import type { App } from 'obsidian';
import type { GoogleDriveClient } from '../drive/client';
import type { SyncStore } from '../state/sync-store';
import type { PluginSettings, SyncPlan, SyncProgress, SyncState } from '../types';
import { ancestorDirsOf, isConfigPath, syncFilter } from '../utils/path';
import { foldDirectoryMove } from './directory-moves';
import { receiveOnly, reserveCopies } from './effects';
import { buildSyncPlan } from './planner';
import { changedFiles } from './incremental';
import { fetchRemote, remoteTree, requireRoot } from './remote';
import { prepareFile } from './single-file';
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
	reviewChanges?: () => ReadonlySet<string> | null;
	onCommitted?: (base: SyncState['base']) => Promise<void> | undefined;
	onProgress?: (progress: SyncProgress) => void;
}

export async function prepareSync(options: SyncExecutorOptions, loaded?: SyncState, copyDate = new Date(), reviewed?: SyncPlan) {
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
	if ((options.onlyFile !== undefined || resumePath) && (initial || state.pendingMerge)) throw new Error('Complete vault setup first.');
	// 只保留筛选规则，不记录被忽略的本地文件名。重新纳入时也能识别从未建立基线的草稿。
	const { syncNotes, syncAttachments, syncConfigDir, configGroups, ignorePatterns, pausedPaths } = settings;
	const selection = { syncNotes, syncAttachments, syncConfigDir, configGroups, ignorePatterns, pausedPaths };
	const previous = state.selection && JSON.stringify(state.selection) !== JSON.stringify(selection)
		? syncFilter(configDir, pluginId, { ...settings, ...state.selection }) : undefined;
	const returning = new Set<string>(resumePath ? [resumePath] : []);
	const includes = syncFilter(configDir, pluginId, settings);
	const protectedFolders = new Set<string>();
	const filter = (path: string, type: 'file' | 'folder') => {
		if (includes(path, type)) {
			if (previous && !previous(path, type)) returning.add(path);
			return true;
		}
		for (const dir of ancestorDirsOf(path)) protectedFolders.add(dir);
		return false;
	};
	if (resumePath && !filter(resumePath, 'file')) throw new Error('Include this path in your sync settings first.');
	if (options.onlyFile !== undefined) {
		if (!filter(options.onlyFile, 'file')) throw new Error('File is paused or excluded.');
		return { ...await prepareFile(options, state, options.onlyFile, copyDate), returning: [...returning] };
	}
	state.selection = selection;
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
	const dirtyPaths = reviewed ? options.reviewChanges?.() ?? null : options.dirtyPaths;
	const cached = options.forceFullScan || dirtyPaths === null
		? {} : previous || resumePath || reviewed ? { ...state.base } : state.base;
	if (reviewed) {
		// 受影响文件和无 Vault 事件的配置不能只靠时间戳判断。
		for (const action of reviewed.actions) {
			if ('path' in action) delete cached[action.path];
			else {
				delete cached[action.fromPath];
				delete cached[action.toPath];
				if (action.kind === 'renameFolder') {
					for (const path of action.descendants) delete cached[path];
				}
			}
		}
		if (syncConfigDir) {
			for (const path of Object.keys(cached)) if (isConfigPath(path, configDir)) delete cached[path];
		}
	}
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
		dirtyPaths ?? undefined,
	);
	store.log('info', 'Local scan: ' + reusedCount + ' cached, ' + hashedCount + ' hashed.');
	check();
	const subset =
		!resumePath && !checkpoint.dirty && !settings.syncConfigDir ? changedFiles(state, snapshot) : undefined;
	const remote = subset
		? { snapshot: subset.remote, protectedFolders: new Set<string>() }
		: remoteTree(state, filter);
	if (resumePath) {
		await verifyReviewRoot(drive, { state, checkpoint });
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
	await reserveCopies(plan, vault, state, remote.snapshot);
	const receivePlan = (initial || state.pendingMerge) && state.rootFolderId
		? await receiveOnly(plan, vault, copyDate, state, snapshot) : undefined;
	return { state, snapshot, checkpoint, plan, targetFile: undefined, receivePlan, remote, initial, returning: [...returning], resumePath };
}

type Prepared = Awaited<ReturnType<typeof prepareSync>>;

async function verifyReviewRoot(drive: GoogleDriveClient, { state, checkpoint }: Pick<Prepared, 'state' | 'checkpoint'>) {
	if (!state.rootFolderId || checkpoint.verified) return;
	checkpoint.folderName = await requireRoot(drive, state.rootFolderId);
	checkpoint.verified = true;
}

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
		if ('remote' in action) {
			const { id } = action.remote;
			versions.push(JSON.stringify([id, state.remoteNodes[id]?.version]));
		}
		if (action.kind === 'remoteMove') capture(action.fromPath, action.toPath);
		if (action.kind !== 'renameFolder') continue;
		const { fromPath, toPath, onDrive, descendants } = action;
		for (const path of [fromPath, ...descendants]) {
			capture(path, onDrive ? toPath + path.slice(fromPath.length) : path);
		}
	}
	return JSON.stringify([
		versions.sort(), data.targetFile?.nodes,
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
		await verifyReviewRoot(drive, current);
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
	await verifyReviewRoot(drive, current);
	let changed = false;
	for (;;) {
		signal?.throwIfAborted();
		const decision = await review(reviewData(current, changed, options));
		signal?.throwIfAborted();
		if (!decision) return;
		const before = signature(current);
		current = await prepareSync(options, undefined, copyDate, current.plan);
		await verifyReviewRoot(drive, current);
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
		} else if (decision === 'create') {
			throw new Error('The sync target changed. Preview again.');
		}
		if (decision === 'receive') {
			if (!current.receivePlan) throw new Error('Preview downloads again.');
			state.pendingMerge = true;
			checkpoint.dirty = true;
			state.receiptPaths = [...new Set([
				...(state.receiptPaths ?? []), ...Object.keys(current.snapshot.files), ...Object.keys(current.snapshot.folders),
			])].filter(path => !state.base[path]);
			current.plan = current.receivePlan;
		} else if (state.pendingMerge) {
			delete state.pendingMerge;
			delete state.receiptPaths;
			checkpoint.dirty = true;
		}
		if (typeof decision === 'object') current.plan = resolveConfig(current.plan, decision.config);
		return current;
	}
}
