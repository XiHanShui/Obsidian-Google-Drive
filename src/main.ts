import { preference } from './sync/config-conflicts';
import { Notice, Platform, Plugin } from 'obsidian';
import { AuthError, GoogleAuthManager } from './drive/auth';
import { GoogleDriveClient } from './drive/client';
import { SyncStore } from './state/sync-store';
import { runSync } from './sync/executor';
import {
	DEFAULT_SETTINGS,
	type PluginSettings,
	type SyncProgress,
	type SyncResult,
} from './types';
import type { ExportedCredentials } from './drive/credentials';
import { SyncLogModal, confirmReset } from './ui/modals';
import { DriveSetupModal } from './ui/setup-modal';
import { GDriveSettingTab } from './ui/settings-tab';
import { reviewSync } from './ui/review-modal';
import { registerTools, showTool, type Tool } from './ui/file-tools';
import { normalizeVaultPath, RECOVERY_DIR } from './utils/path';
import { AutomaticSyncModal, confirmRecovery, pauseLabel } from './ui/pause-modal';
import { SyncScheduler } from './sync/scheduler';

function receipt(result: SyncResult) {
	const { uploads, downloads, folderCreates, folderRemovals, deletes, movedItems } = result;
	let text = `↑${uploads} ↓${downloads}`;
	if (movedItems) text += ` · ${movedItems} item${movedItems === 1 ? '' : 's'} moved`;
	if (folderCreates) text += ` · ${folderCreates} folder${folderCreates === 1 ? '' : 's'} created`;
	const files = deletes - folderRemovals;
	if (files) text += ` · ${files} file${files === 1 ? '' : 's'} trashed`;
	if (folderRemovals) text += ` · ${folderRemovals} folder${folderRemovals === 1 ? '' : 's'} removed`;
	return text;
}

export default class GDriveVaultSyncPlugin extends Plugin {
	settings: PluginSettings = { ...DEFAULT_SETTINGS };
	auth!: GoogleAuthManager;
	store!: SyncStore;

	private pauseModal?: AutomaticSyncModal;
	private setup?: DriveSetupModal;
	private settingsTab!: GDriveSettingTab;
	private ribbonEl: HTMLElement | null = null;
	private statusBarEl: HTMLElement | null = null;
	private active?: AbortController;
	private savingConnection = false;
	private disposed = false;
	private scheduler?: SyncScheduler;

	get isBusy() {
		return !!this.active || this.savingConnection;
	}

	cancelSync() {
		this.active?.abort();
	}

	async resetIndex() {
		if (this.disposed) return;
		if (this.isBusy) {
			new Notice('Wait for sync to finish.');
			return;
		}
		const controller = new AbortController();
		this.active = controller;
		try {
			if (!await confirmReset(this.app, controller.signal) || controller.signal.aborted) return;
			await this.store.reset();
			if (this.disposed) return;
			this.setStatus('Drive: Setup required', 'idle');
			this.settingsTab.redrawIfOpen();
			new Notice('Index reset. Start a manual sync to review the target and set up this vault.');
		} catch {
			if (!this.disposed) new Notice('Could not reset the index. Check local storage and try again.');
		} finally {
			this.active = undefined;
			if (!this.disposed) this.scheduler?.finish();
		}
	}

	async onload(): Promise<void> {
		this.disposed = false;
		await this.loadSettings();

		this.store = new SyncStore(this.app.vault.adapter, this.app.vault.configDir, this.manifest.id);
		this.auth = new GoogleAuthManager(
			() => this.settings,
			async (refreshToken) => {
				this.settings.refreshToken = refreshToken;
				await this.saveData({ ...this.settings, settingsVersion: 2 });
			},
		);
		this.register(() => this.auth.dispose());

		this.settingsTab = new GDriveSettingTab(this.app, this);
		this.addSettingTab(this.settingsTab);
		registerTools(this);

		this.ribbonEl = this.addRibbonIcon('refresh-cw', 'Sync vault with Google Drive', () => {
			void this.triggerSync({ manual: true });
		});

		if (Platform.isDesktopApp) {
			this.statusBarEl = this.addStatusBarItem();
			this.statusBarEl.addClass('gdrive-status-bar');
			this.updateConnectionStatus();
			this.registerDomEvent(this.statusBarEl, 'click', () => {
				if (this.auth.hasCredentials()) this.openAutomaticSync();
				else this.openSetup();
			});
		}

		this.addCommand({
			id: 'sync-now',
			name: 'Sync now',
			callback: () => {
				void this.triggerSync({ manual: true });
			},
		});

		this.addCommand({
			id: 'full-rescan-sync',
			name: 'Full rescan and sync',
			callback: () => {
				void this.triggerSync({ manual: true, forceFullScan: true });
			},
		});

		this.addCommand({
			id: 'open-sync-log',
			name: 'View sync log',
			callback: () => {
				new SyncLogModal(
					this.app,
					() => this.store.getLogs(),
					() => this.store.clearLogs(),
				).open();
			},
		});

		this.app.workspace.onLayoutReady(() => {
			if (this.disposed) return;
			this.scheduler = new SyncScheduler(this);
			this.scheduler.start();
		});
	}

	onunload(): void {
		this.disposed = true;
		this.setup?.close();
		this.pauseModal?.close();
		this.cancelSync();
		this.scheduler?.stop();
	}

	async loadSettings(): Promise<void> {
		const saved = (await this.loadData()) as
			| (Partial<PluginSettings> & { settingsVersion?: number })
			| null;
		this.settings = { ...DEFAULT_SETTINGS, ...saved };
		this.settings.pausedPaths = [...new Set(this.settings.pausedPaths.map(normalizeVaultPath))];
		// 旧版默认开启后台同步，迁移时等待用户主动选择。
		if (saved?.settingsVersion !== 2) {
			this.settings.autoSync = this.settings.syncOnFocus = this.settings.syncOnStartup = false;
			this.settings.pollIntervalMin = 0;
		}
		if (!Number.isInteger(this.settings.massDeleteThreshold) || this.settings.massDeleteThreshold < 0) {
			this.settings.massDeleteThreshold = DEFAULT_SETTINGS.massDeleteThreshold;
		}
	}

	openSetup(importJson = false) {
		if (this.disposed || this.setup) return;
		this.setup = new DriveSetupModal(this, () => {
			this.setup = undefined;
		});
		this.setup.open();
		if (importJson) this.setup.openImport();
	}

	async applyCredentials(data: ExportedCredentials) {
		if (this.disposed) return;
		const next = {
			clientId: data.clientId.trim(),
			clientSecret: data.clientSecret.trim(),
			refreshToken: data.refreshToken.trim(),
			oauthScope: data.oauthScope ?? 'drive.file',
			remoteFolderName: data.remoteFolderName?.trim() ?? '',
		};
		if (this.isBusy) throw new Error('Wait for sync to finish.');
		this.savingConnection = true;
		try {
			await this.saveData({ ...this.settings, ...next, settingsVersion: 2 });
			if (this.disposed) return;
			this.auth.clearCachedAccessToken();
			Object.assign(this.settings, next);
		} finally {
			this.savingConnection = false;
			if (!this.disposed) this.scheduler?.finish();
		}
		this.updateConnectionStatus();
		this.settingsTab.redrawIfOpen();
	}

	openAutomaticSync() {
		this.pauseModal = new AutomaticSyncModal(this);
		this.pauseModal.open();
	}

	async pauseAutomatic(minutes?: number, reviewing = false) {
		if (this.disposed) return;
		if (this.active && !reviewing) new Notice('Finishing active operations and saving progress before stopping.');
		this.settings.automaticPause = minutes ? Date.now() + minutes * 60000 : 'manual';
		this.scheduler?.refresh();
		this.updateConnectionStatus();
		try {
			await this.saveData({ ...this.settings, settingsVersion: 2 });
			this.settingsTab.redrawIfOpen();
			new Notice(pauseLabel(this.settings.automaticPause));
		} catch {
			new Notice('Paused for this session. Could not save the pause. Check local storage.');
		}
	}

	updateConnectionStatus() {
		if (this.settings.automaticPause) {
			this.statusBarEl?.setText('Drive: ' + pauseLabel(this.settings.automaticPause));
			return;
		}
		this.statusBarEl?.setText(this.auth.hasCredentials() ? 'Drive: Idle' : 'Connect Google Drive');
	}

	async saveSettings(): Promise<void> {
		if (this.disposed) return;
		this.cancelSync();
		this.scheduler?.refresh();
		await this.saveData({ ...this.settings, settingsVersion: 2 });
	}

	private setStatus(text: string, state: 'idle' | 'syncing' | 'conflict' | 'error'): void {
		if (this.ribbonEl) {
			this.ribbonEl.toggleClass('gdrive-sync-spin', state === 'syncing');
		}
		if (!this.statusBarEl) return;
		if (this.settings.automaticPause && state === 'idle') this.updateConnectionStatus();
		else this.statusBarEl.setText(this.settings.automaticPause && state !== 'syncing'
			? text + ' · ' + pauseLabel(this.settings.automaticPause) : text);
		this.statusBarEl.toggleClass('is-error', state === 'error');
		this.statusBarEl.toggleClass('is-conflict', state === 'conflict');
	}

	async togglePaused(path: string) {
		if (this.isBusy || this.disposed) {
			new Notice('Wait for sync to finish.');
			return;
		}
		path = normalizeVaultPath(path);
		const previous = this.settings.pausedPaths;
		const resume = previous.includes(path);
		if (resume) {
			const result = await this.triggerSync({ manual: true, preview: true, resumePath: path });
			if (result?.status !== 'ok' || this.disposed) return;
		}
		this.settings.pausedPaths = resume ? previous.filter(p => p !== path) : [...previous, path];
		try {
			await this.saveSettings();
			this.settingsTab.redrawIfOpen();
			new Notice(resume ? 'Sync resumed for ' + path : 'Paused on this device · ' + path + '. Renaming creates a new path that can sync.');
		} catch {
			this.settings.pausedPaths = previous;
			this.scheduler?.refresh();
			new Notice('Unable to save the paused path.');
		}
	}

	async triggerSync(opts: {
		manual: boolean; resumeAutomatic?: boolean; forceFullScan?: boolean; preview?: boolean; resumePath?: string; onlyFile?: string; tool?: Tool;
	}): Promise<SyncResult | null> {
		if (this.disposed || (this.settings.automaticPause && !opts.manual) ||
			(opts.resumeAutomatic && !this.settings.automaticPause)) return null;
		if (!this.auth.hasCredentials()) {
			if (opts.manual) this.openSetup();
			return null;
		}

		if (this.isBusy) {
			if (opts.manual) new Notice('Google Drive sync is already running.');
			return null;
		}
		const controller = new AbortController();
		this.active = controller;
		const { signal } = controller;
		const dirtyPaths = opts.tool || opts.onlyFile ? undefined : this.scheduler?.begin();
		const paused = !!this.settings.automaticPause;
		const preview = opts.preview || paused;
		const inspecting = opts.tool || preview;
		const fileTool = !!opts.onlyFile || (opts.tool && opts.tool.kind !== 'health');
		let closedPreview = false;
		this.setStatus(inspecting ? 'GDrive: Checking…' : 'GDrive: Syncing...', 'syncing');

		const progressNotice = opts.manual ? new Notice(inspecting ? 'Checking Google Drive…' : 'Syncing with Google Drive...', 0) : null;

		const handleProgress = (p: SyncProgress) => {
			if (p.phase === 'executing' && p.total > 0) {
				const label = `GDrive: Syncing (${p.completed}/${p.total})`;
				this.setStatus(label, 'syncing');
				progressNotice?.setMessage(`${label}${p.detail ? ` — ${p.detail}` : ''}`);
			} else if (p.detail) {
				this.setStatus(`GDrive: ${p.detail}`, 'syncing');
			}
		};

		try {
			if (opts.resumeAutomatic && typeof this.settings.automaticPause === 'number') {
				// 先把到期转为手动暂停，关闭预览或重启都不再触发。
				this.settings.automaticPause = 'manual';
				this.scheduler?.refresh();
				await this.saveData({ ...this.settings, settingsVersion: 2 });
			}
			const loaded = opts.manual && !opts.resumeAutomatic ? undefined : await this.store.load();
			signal.throwIfAborted();
			if (loaded?.pendingMerge && opts.resumeAutomatic) {
				this.setStatus('Drive: Review required', 'idle');
				new Notice('Receive only is still active. Review two-way sync first.');
				return null;
			}
			if (loaded && !loaded.rootFolderId) {
				if (opts.resumeAutomatic) new Notice('Run a manual sync to finish setup before resuming.');
				this.setStatus('Drive: Setup required', 'idle');
				return null;
			}
			const accountId = await this.auth.getAccountId(!!opts.tool || !!opts.onlyFile || opts.resumeAutomatic);
			signal.throwIfAborted();
			const context = {
				accountId, signal, app: this.app, pluginId: this.manifest.id,
				drive: new GoogleDriveClient(this.auth, signal),
				store: this.store, settings: { ...this.settings },
			};
			if (opts.resumePath)
				context.settings.pausedPaths = context.settings.pausedPaths.filter(path => path !== opts.resumePath);
			if (opts.tool) {
				if (this.settings.automaticPause && opts.tool.kind === 'recover') {
					this.setStatus('Drive: Review', 'idle');
					if (!await confirmRecovery(this.app, opts.tool.path, signal)) return null;
					signal.throwIfAborted();
					if (await this.auth.getAccountId(true) !== accountId) throw new Error('Google account changed. Review again.');
				}
				await showTool(context, opts.tool);
				signal.throwIfAborted();
				this.setStatus('Drive: Idle', 'idle');
				return null;
			}
			const result = await runSync({
				...context, dirtyPaths, loaded,
				reviewChanges: () => this.scheduler?.reviewChanges() ?? null,
				allowInitial: opts.manual && !opts.resumeAutomatic,
				resumeAutomatic: opts.resumeAutomatic,
				pauseRequested: () => !paused && !!this.settings.automaticPause,
				preview,
				resumePath: opts.resumePath,
				onlyFile: opts.onlyFile,
				onCommitted: (base) => this.scheduler?.reconcile(base),
				forceFullScan: opts.forceFullScan,
				onProgress: handleProgress,
				review: async (data) => {
					progressNotice?.hide();
					this.setStatus('Drive: Review', 'idle');
					const decision = await reviewSync(this, data, signal, context.settings, opts.resumeAutomatic);
					closedPreview = !decision;
					if (decision && await this.auth.getAccountId(true) !== accountId)
						throw new Error('Google account changed. Preview again.');
					return decision;
				},
			});

			signal.throwIfAborted();
			if (opts.resumeAutomatic && result.status === 'ok' && !result.pendingMerge) {
				await this.saveData({ ...this.settings, automaticPause: null, settingsVersion: 2 });
				signal.throwIfAborted();
				this.settings.automaticPause = null;
				this.scheduler?.refresh();
				new Notice('Automatic sync resumed.');
			}
			if (opts.manual) this.settingsTab.redrawIfOpen();
			if (result.pendingMerge) {
				this.setStatus('Drive: Review required', 'idle');
				if (opts.manual) new Notice(`${receipt(result)} · ${result.skipped} skipped · ${result.errors.length} failed. ` +
					(result.conflicts.length ? `Open “${RECOVERY_DIR}” in the file explorer to inspect Drive copies. ` : '') +
					'Automatic sync paused. Select Sync now to retry downloads, view copies or review two-way sync.', 10000);
				return result;
			}
			if (opts.onlyFile && result.status === 'ok') {
				this.setStatus('Drive: Idle', 'idle');
				const copy = result.conflicts[0];
				new Notice('File synced · ' + opts.onlyFile + (copy ? ' · Drive version saved as ' + copy : ''));
			} else if (opts.onlyFile && result.status === 'partial') {
				this.setStatus('Drive: File sync incomplete', 'error');
				new Notice('Could not finish syncing ' + opts.onlyFile + '. Check access and preview vault sync.');
			} else this.handleSyncResult(result, opts.manual);
			return result;
		} catch (err) {
			if (signal.aborted) {
				if (!this.disposed) this.setStatus('GDrive: Cancelled', 'idle');
				return null;
			}
			const message = fileTool
				? 'Unable to verify or open this copy. Check access and preview vault sync to review the account and file path.'
				: err instanceof Error ? err.message : String(err);
			this.store.log('error', `Sync failed: ${message}`);
			this.setStatus('GDrive: Sync error', 'error');

			if (err instanceof AuthError && err.isFatal) {
				if (opts.manual) this.openSetup();
				else new Notice('Google Drive sign-in expired. Select sync to reconnect.', 8000);
			} else if (opts.manual) {
				new Notice(`Google Drive sync failed: ${message}`, 6000);
			}
			return null;
		} finally {
			progressNotice?.hide();
			this.active = undefined;
			if (!this.disposed) this.scheduler?.finish(!signal.aborted, closedPreview);
		}
	}

	private handleSyncResult(result: SyncResult, manual: boolean): void {
		const timeLabel = new Date().toLocaleTimeString([], {
			hour: '2-digit',
			minute: '2-digit',
		});

		if (result.status === 'paused') {
			this.setStatus('Drive: Paused', 'idle');
			new Notice(receipt(result) + ' · Progress saved. Review remaining changes before resuming.');
			return;
		}

		if (result.status === 'cancelled') {
			this.setStatus('Drive: Preview closed', 'idle');
			if (manual) new Notice('Preview closed. No changes applied.');
			return;
		}

		if (result.conflicts.length > 0 && result.status !== 'partial') {
			this.setStatus(`GDrive: ${result.conflicts.length} conflict(s)`, 'conflict');
			new Notice(
				`Sync completed with ${result.conflicts.length} conflict copy(s) saved. ${receipt(result)}. Check your vault or sync log.`,
				8000,
			);
			return;
		}

		if (result.configConflicts?.length) {
			const paths = result.configConflicts.map(preference);
			const failed = result.errors.length ? ' · ' + result.errors.length + ' failed' : '';
			this.setStatus('Drive: Review ' + paths[0] + failed, failed ? 'error' : 'conflict');
			if (manual) new Notice(receipt(result) + failed + ' · Review ' + paths.join(', ') + ' in Preview sync.', 10000);
			return;
		}

		if (result.status === 'partial') {
			this.setStatus(`GDrive: ${result.errors.length} error(s)`, 'error');
			if (manual) {
				new Notice(
					`${receipt(result)} · ${result.errors.length} failed. Checkpoint was kept for safe retry.`,
					6000,
				);
			}
			return;
		}

		const totalOps = result.uploads + result.downloads + result.moves + result.deletes + result.folderCreates;
		this.setStatus(`GDrive: Synced ${timeLabel}`, 'idle');

		if (manual) {
			if (totalOps === 0) {
				new Notice('Vault is already up to date.');
			} else {
				new Notice(
					`Synced (${receipt(result)}) in ${(result.durationMs / 1000).toFixed(1)}s.`,
				);
			}
		}
	}
}
