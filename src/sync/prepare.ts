import type { App } from 'obsidian';
import type { GoogleDriveClient } from '../drive/client';
import type { SyncStore } from '../state/sync-store';
import type { PluginSettings, SyncPlan, SyncProgress, SyncState } from '../types';
import { ancestorDirsOf, isConfigPath, syncFilter } from '../utils/path';
import { foldDirectoryMove } from './directory-moves';
import { reserveCopies } from './effects';
import { receiveOnly } from './receive-only';
import { buildSyncPlan } from './planner';
import { changedFiles } from './incremental';
import { fetchRemote, remoteTree, requireRoot, syncTarget } from './remote';
import { prepareFile } from './single-file';
import { scanLocalVault } from './scanner';

export interface SyncContext {
	app: App;
	pluginId: string;
	drive: GoogleDriveClient;
	store: SyncStore;
	settings: PluginSettings;
	accountId: string;
	allowInitial?: boolean;
	resumePath?: string;
	onlyFile?: string;
	signal?: AbortSignal;
	forceFullScan?: boolean;
	dirtyPaths?: ReadonlySet<string> | null;
	reviewChanges?: () => ReadonlySet<string> | null;
	onProgress?: (progress: SyncProgress) => void;
}

export async function prepareSync(options: SyncContext, state: SyncState, copyDate = new Date(), reviewed?: SyncPlan) {
	const { app, store, settings, pluginId, drive, accountId, onProgress, signal } = options;
	const check = () => signal?.throwIfAborted();
	const { vault } = app;
	const { configDir } = vault;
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
		syncTarget(settings, vaultName, accountId),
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

export type Prepared = Awaited<ReturnType<typeof prepareSync>>;

export async function verifyReviewRoot(drive: GoogleDriveClient, { state, checkpoint }: Pick<Prepared, 'state' | 'checkpoint'>) {
	if (!state.rootFolderId || checkpoint.verified) return;
	checkpoint.folderName = await requireRoot(drive, state.rootFolderId);
	checkpoint.verified = true;
}
