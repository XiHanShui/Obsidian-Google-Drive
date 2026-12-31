import { readSettings } from './state/settings';
import { runWorkflow, type SyncRequest } from './ui/sync-workflow';
import { Notice, Platform, Plugin } from 'obsidian';
import { GoogleAuthManager } from './drive/auth';
import { SyncStore } from './state/sync-store';
import { DEFAULT_SETTINGS, type PluginSettings, type SyncResult } from './types';
import type { ExportedCredentials } from './drive/credentials';
import { SyncLogModal, confirmReset } from './ui/modals';
import { DriveSetupModal } from './ui/setup-modal';
import { GDriveSettingTab } from './ui/settings-tab';
import { registerTools } from './ui/file-tools';
import { normalizeVaultPath } from './utils/path';
import { AutomaticSyncModal, pauseLabel } from './ui/pause-modal';
import { type EditTracking, SyncScheduler } from './sync/scheduler';

export default class GDriveVaultSyncPlugin extends Plugin {
	settings: PluginSettings = { ...DEFAULT_SETTINGS };
	auth!: GoogleAuthManager;
	store!: SyncStore;

	private lifetime = new AbortController();
	private setup?: DriveSetupModal;
	private settingsTab!: GDriveSettingTab;
	private ribbonEl: HTMLElement | null = null;
	private statusBarEl: HTMLElement | null = null;
	private active?: AbortController;
	private savingConnection = false;
	private pendingSettings = 0;
	private settingsWrite = Promise.resolve();
	private disposed = false;
	private scheduler?: SyncScheduler;

	get unloadSignal() { return this.lifetime.signal; }

	get isBusy() {
		return !!this.active || this.savingConnection || this.pendingSettings > 0;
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
			if (!this.disposed) this.scheduler?.onIdle();
		}
	}

	async onload(): Promise<void> {
		this.disposed = false;
		this.lifetime = new AbortController();
		await this.loadSettings();

		this.store = new SyncStore(this.app.vault.adapter, this.app.vault.configDir, this.manifest.id);
		await this.store.loadFailure();
		if (this.disposed) return;
		this.auth = new GoogleAuthManager(
			() => this.settings,
			async (refreshToken) => {
				await this.persistSettings(() => ({ refreshToken }));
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
			callback: () => this.openLog(),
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
		this.lifetime.abort();
		this.cancelSync();
		this.scheduler?.stop();
	}

	async loadSettings(): Promise<void> {
		const { settings, needsReview } = readSettings(await this.loadData());
		this.settings = settings;
		if (needsReview) new Notice('Automatic sync paused. Some settings were invalid. Check sync content and paused paths before resuming.', 10000);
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
			await this.persistSettings(() => next);
			if (this.disposed) return;
			this.auth.clearCachedAccessToken();
		} finally {
			this.savingConnection = false;
			if (!this.disposed) this.scheduler?.onIdle();
		}
		this.updateConnectionStatus();
		this.settingsTab.redrawIfOpen();
	}

	openAutomaticSync() {
		new AutomaticSyncModal(this).openUntil(this.unloadSignal);
	}

	openLog() {
		new SyncLogModal(this.app, () => this.store.getLogs(), () => this.store.clearLogs()).openUntil(this.unloadSignal);
	}

	async pauseAutomatic(minutes?: number, reviewing = false) {
		if (this.disposed) return;
		if (this.active && !reviewing) new Notice('Finishing active operations and saving progress before stopping.');
		this.settings.automaticPause = minutes ? Date.now() + minutes * 60000 : 'manual';
		this.scheduler?.refresh();
		this.updateConnectionStatus();
		try {
			await this.persistSettings();
			this.settingsTab.redrawIfOpen();
			new Notice(pauseLabel(this.settings.automaticPause));
		} catch {
			new Notice('Paused for this session. Could not save the pause. Check local storage.');
		}
	}

	updateConnectionStatus() {
		if (this.settings.automaticPause) {
			const label = pauseLabel(this.settings.automaticPause);
			this.settingsTab.updatePauseLabel(label);
			this.statusBarEl?.setText('Drive: ' + label);
			return;
		}
		this.statusBarEl?.setText(this.auth.hasCredentials() ? 'Drive: Idle' : 'Connect Google Drive');
	}

	// 输入框可能连续提交。串行合并已保存的设置，失败时保持原调度与筛选规则。
	private persistSettings(change: () => Partial<PluginSettings> = () => ({})) {
		const signal = this.unloadSignal;
		const write = this.settingsWrite.then(async () => {
			signal.throwIfAborted();
			const patch = change();
			await this.saveData({ ...this.settings, ...patch, settingsVersion: 2 });
			signal.throwIfAborted();
			Object.assign(this.settings, patch);
		});
		this.settingsWrite = write.catch(() => {});
		return write;
	}

	async saveSettings(change: () => Partial<PluginSettings>) {
		if (this.disposed) return false;
		this.pendingSettings++;
		this.cancelSync();
		try {
			await this.persistSettings(change);
			this.scheduler?.refresh();
			return true;
		} catch {
			if (!this.disposed) {
				this.settingsTab.redrawIfOpen();
				new Notice('Could not save settings. Check local storage and try again.');
			}
			return false;
		} finally {
			this.pendingSettings--;
			if (!this.disposed && !this.isBusy) this.scheduler?.onIdle();
		}
	}

	setStatus(text: string, state: 'idle' | 'syncing' | 'conflict' | 'error'): void {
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
			const result = await this.triggerSync({ manual: true, kind: 'resume-path', path });
			if (result?.status !== 'ok' || this.disposed) return;
		}
		const pausedPaths = resume ? previous.filter(p => p !== path) : [...previous, path];
		if (!await this.saveSettings(() => ({ pausedPaths }))) return;
		this.settingsTab.redrawIfOpen();
		new Notice(resume ? 'Sync resumed for ' + path : 'Paused on this device · ' + path + '. Renaming creates a new path that can sync.');
	}

	async triggerSync(request: SyncRequest): Promise<SyncResult | null> {
		if (this.disposed || (this.settings.automaticPause && !request.manual) ||
			(request.kind === 'resume' && !this.settings.automaticPause)) return null;
		if (!this.auth.hasCredentials()) {
			if (request.manual) this.openSetup();
			return null;
		}

		if (this.isBusy) {
			if (request.manual) new Notice('Google Drive sync is already running.');
			return null;
		}
		const controller = new AbortController();
		this.active = controller;
		try {
			const execute = (tracking?: EditTracking) => runWorkflow(request, {
				tracking,
				plugin: this,
				scheduler: this.scheduler,
				signal: controller.signal,
				redraw: () => this.settingsTab.redrawIfOpen(),
				persistPause: automaticPause => this.persistSettings(() => ({ automaticPause })),
			});
			return await (this.scheduler?.withSync(request, controller.signal, execute) ?? execute());
		} finally {
			this.active = undefined;
		}
	}
}
