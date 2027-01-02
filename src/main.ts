import { tr } from './ui/language';
import { readSettings } from './state/settings';
import { runWorkflow, type SyncRequest } from './ui/sync-workflow';
import { Notice, Platform, Plugin } from 'obsidian';
import { GoogleAuthManager } from './drive/auth';
import { DriveIdPool, GoogleDriveClient } from './drive/client';
import { SyncStore } from './state/sync-store';
import { publishBootstrapSnapshot } from './sync/bootstrap-snapshot';
import { DEFAULT_SETTINGS, type PluginSettings, type SyncResult } from './types';
import type { ExportedCredentials } from './drive/credentials';
import { SyncLogModal } from './ui/sync-log';
import { confirmReset } from './ui/modals';
import { DriveSetupModal } from './ui/setup-modal';
import { GDriveSettingTab } from './ui/settings-tab';
import { registerTools } from './ui/file-tools';
import { normalizeVaultPath } from './utils/path';
import { AutomaticSyncModal, pauseLabel } from './ui/pause-modal';
import { SyncScheduler } from './sync/scheduler';

export default class GDriveVaultSyncPlugin extends Plugin {
	settings: PluginSettings = { ...DEFAULT_SETTINGS };
	auth!: GoogleAuthManager;
	idPool = new DriveIdPool();
	store!: SyncStore;

	private lifetime = new AbortController();
	private setup?: DriveSetupModal;
	private settingsTab!: GDriveSettingTab;
	private ribbonEl: HTMLElement | null = null;
	private statusBarEl: HTMLElement | null = null;
	private settingsWrite = Promise.resolve();
	private disposed = false;
	private scheduler!: SyncScheduler;

	get unloadSignal() { return this.lifetime.signal; }

	get isBusy() {
		return this.scheduler.isBusy;
	}

	async resetIndex() {
		if (this.disposed) return;
		if (this.isBusy) {
			new Notice(tr('Wait for sync to finish.', '请等待当前同步完成。'));
			return;
		}
		try {
			await this.scheduler.withOperation(async signal => {
				if (!await confirmReset(this.app, signal) || signal.aborted) return;
				await this.store.reset();
				if (this.disposed) return;
				this.setStatus(tr('Drive: Setup required', '云端硬盘 · 待设置'), 'idle');
				this.settingsTab.redrawIfOpen();
				new Notice(tr('Index reset. Start a manual sync to review the target and set up this vault.', '索引已重置。请手动同步，核对目标并完成设置。'));
			});
		} catch {
			if (!this.disposed) new Notice(tr('Could not reset the index. Check local storage and try again.', '无法重置索引。请检查本地存储后重试。'));
		}
	}

	async onload(): Promise<void> {
		this.disposed = false;
		this.lifetime = new AbortController();
		await this.loadSettings();

		this.store = new SyncStore(this.app.vault.adapter, this.app.vault.configDir, this.manifest.id);
		await this.store.loadFailure();
		if (this.disposed) return;
		this.idPool = new DriveIdPool();
		this.auth = new GoogleAuthManager(
			() => this.settings,
			async (refreshToken) => {
				await this.persistSettings(() => ({ refreshToken }));
			},
			() => this.idPool.clear(),
		);
		this.register(() => this.auth.dispose());

		this.scheduler = new SyncScheduler(this, automaticPause => this.persistSettings(() => ({ automaticPause })));
		this.settingsTab = new GDriveSettingTab(this.app, this);
		this.addSettingTab(this.settingsTab);
		registerTools(this);

		this.ribbonEl = this.addRibbonIcon('refresh-cw', tr('Sync vault with Google Drive', '将本库与 Google Drive 同步'), () => {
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
			name: tr('Sync now', '立即同步'),
			callback: () => {
				void this.triggerSync({ manual: true });
			},
		});

		this.addCommand({
			id: 'full-rescan-sync',
			name: tr('Full rescan and sync', '完整扫描并同步'),
			callback: () => {
				void this.triggerSync({ manual: true, forceFullScan: true });
			},
		});

		this.addCommand({
			id: 'open-sync-log',
			name: tr('View sync log', '查看同步日志'),
			callback: () => this.openLog(),
		});

		const lifetime = this.unloadSignal;
		this.app.workspace.onLayoutReady(() => {
			if (!lifetime.aborted) this.scheduler.start();
		});
	}

	onunload(): void {
		this.disposed = true;
		this.setup?.close();
		this.lifetime.abort();
		this.scheduler?.stop();
		this.store?.clearCache();
		this.store?.markdown.clear();
	}

	async loadSettings(): Promise<void> {
		const { settings, needsReview } = readSettings(await this.loadData());
		this.settings = settings;
		if (needsReview) new Notice(tr('Automatic sync paused. Some settings were invalid. Check sync content and paused paths before resuming.', '已暂停自动同步。部分设置无效，请核对同步内容和暂停路径后再恢复。'), 10000);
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
		await this.scheduler.withOperation(async () => {
			await this.persistSettings(() => next);
			this.auth.clearCachedAccessToken();
		});
		if (this.disposed) return;
		this.updateConnectionStatus();
		this.settingsTab.redrawIfOpen();
	}

	openAutomaticSync() {
		new AutomaticSyncModal(this).openUntil(this.unloadSignal);
	}

	openLog(path?: string) {
		const mask = (value?: string) => {
			if (!value) return value;
			for (const secret of [this.settings.clientSecret, this.settings.refreshToken])
				if (secret) value = value.replaceAll(secret, '•••');
			return value.replace(/[\r\n\t]/g, ' ');
		};
		const entries = () => this.store.getLogs().filter(entry => !path || entry.path === path || entry.from === path)
			.map(entry => ({ ...entry, path: mask(entry.path), from: mask(entry.from) }));
		new SyncLogModal(this.app, entries, () => this.store.clearLogs(), mask(path)).openUntil(this.unloadSignal);
	}

	async pauseAutomatic(minutes?: number, reviewing = false) {
		if (this.disposed) return;
		if (this.isBusy && !reviewing) new Notice(tr('Finishing active operations and saving progress before stopping.', '正在完成当前操作并保存进度，随后将暂停。'));
		try {
			await this.scheduler.pause(minutes);
			if (this.disposed) return;
			this.settingsTab.redrawIfOpen();
			new Notice(pauseLabel(this.settings.automaticPause));
		} catch {
			if (!this.disposed) new Notice(tr('Paused for this session. Could not save the pause. Check local storage.', '仅本次会话已暂停。无法保存暂停状态，请检查本地存储。'));
		}
	}

	updateConnectionStatus() {
		if (this.settings.automaticPause) {
			const label = pauseLabel(this.settings.automaticPause);
			this.settingsTab.updatePauseLabel(label);
			this.statusBarEl?.setText(tr('Drive: ', '云端硬盘 · ') + label);
			return;
		}
		this.statusBarEl?.setText(this.auth.hasCredentials() ? tr('Drive: Idle', '云端硬盘 · 空闲') : tr('Connect Google Drive', '连接 Google Drive'));
	}

	// 输入框可能连续提交。串行合并已保存的设置，失败时保持原调度与筛选规则。
	private persistSettings(change: () => Partial<PluginSettings>) {
		const signal = this.unloadSignal;
		const write = this.settingsWrite.then(async () => {
			signal.throwIfAborted();
			const patch = change();
			await this.saveData({ ...this.settings, ...patch, settingsVersion: 2 });
			signal.throwIfAborted();
			if (patch.autoMergeMarkdown === false || 'clientId' in patch || 'refreshToken' in patch ||
				'remoteFolderName' in patch || 'oauthScope' in patch) this.store.markdown.clear();
			Object.assign(this.settings, patch);
		});
		this.settingsWrite = write.catch(() => {});
		return write;
	}

	async saveSettings(change: () => Partial<PluginSettings>) {
		if (this.disposed) return false;
		try {
			await this.scheduler.saveSettings(() => this.persistSettings(change));
			return true;
		} catch {
			if (!this.disposed) {
				this.settingsTab.redrawIfOpen();
				new Notice(tr('Could not save settings. Check local storage and try again.', '无法保存设置。请检查本地存储后重试。'));
			}
			return false;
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
			new Notice(tr('Wait for sync to finish.', '请等待当前同步完成。'));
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
		new Notice(resume ? tr('Sync resumed for ', '已恢复同步 · ') + path : tr('Paused on this device · ', '本设备已暂停 · ') + path + tr('. Renaming creates a new path that can sync.', '。改名后的新路径可参与同步。'));
	}

	private scheduleBackgroundBootstrapSnapshot(hadVaultChanges: boolean): void {
		if (this.disposed || this.unloadSignal.aborted || !this.settings.enableBootstrapSnapshot) return;
		this.scheduler.scheduleBackground(async (bgSignal) => {
			const state = await this.store.load();
			bgSignal.throwIfAborted();
			if (!this.settings.enableBootstrapSnapshot || state.pendingMerge || !state.rootFolderId) return;
			const drive = new GoogleDriveClient(this.auth, bgSignal, this.idPool);
			try {
				await publishBootstrapSnapshot({
					app: this.app,
					pluginId: this.manifest.id,
					drive,
					store: this.store,
					settings: { ...this.settings },
					state,
					check: () => bgSignal.throwIfAborted(),
					hadVaultChanges,
				});
			} catch {
				if (!bgSignal.aborted) this.store.log('warn', 'Could not update bootstrap snapshot.');
			}
		});
	}

	async triggerSync(request: SyncRequest): Promise<SyncResult | null> {
		if (this.disposed || (this.settings.automaticPause && !request.manual) ||
			(request.kind === 'resume' && !this.settings.automaticPause)) return null;
		if (!this.auth.hasCredentials()) {
			if (request.manual) this.openSetup();
			return null;
		}

		if (this.isBusy) {
			if (request.manual) new Notice(tr('Google Drive sync is already running.', '正在同步，请稍候。'));
			return null;
		}
		let pendingBootstrap: { hadVaultChanges: boolean } | undefined;
		const result = await this.scheduler.withOperation(signal => runWorkflow(request, {
			plugin: this,
			scheduler: this.scheduler,
			signal,
			redraw: () => this.settingsTab.redrawIfOpen(),
			onBootstrapSnapshotDue: (hadVaultChanges) => {
				pendingBootstrap = { hadVaultChanges };
			},
		}));
		if (pendingBootstrap && !this.disposed && !this.unloadSignal.aborted) {
			this.scheduleBackgroundBootstrapSnapshot(pendingBootstrap.hadVaultChanges);
		}
		return result;
	}
}
