import { Notice, Platform, Plugin } from 'obsidian';
import { AuthError, GoogleAuthManager } from './drive/auth';
import { GoogleDriveClient } from './drive/client';
import { SyncStore } from './state/sync-store';
import { runSync } from './sync/executor';
import {
	DEFAULT_SETTINGS,
	type PluginSettings,
	type SyncPlan,
	type SyncProgress,
	type SyncResult,
} from './types';
import { MassDeleteConfirmModal, SyncLogModal } from './ui/modals';
import { GDriveSettingTab } from './ui/settings-tab';
import { SyncScheduler } from './sync/scheduler';

export default class GDriveVaultSyncPlugin extends Plugin {
	settings: PluginSettings = { ...DEFAULT_SETTINGS };
	auth!: GoogleAuthManager;
	store!: SyncStore;

	private ribbonEl: HTMLElement | null = null;
	private statusBarEl: HTMLElement | null = null;
	private active?: AbortController;
	private resetting = false;
	private disposed = false;
	private scheduler?: SyncScheduler;

	get isBusy() {
		return !!this.active || this.resetting;
	}

	cancelSync() {
		this.active?.abort();
	}

	async resetIndex() {
		if (this.isBusy || this.disposed) return false;
		this.resetting = true;
		try {
			await this.store.reset();
			return true;
		} finally {
			this.resetting = false;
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

		this.addSettingTab(new GDriveSettingTab(this.app, this));

		this.ribbonEl = this.addRibbonIcon('refresh-cw', 'Sync vault with Google Drive', () => {
			void this.triggerSync({ manual: true });
		});

		if (Platform.isDesktopApp) {
			this.statusBarEl = this.addStatusBarItem();
			this.statusBarEl.addClass('gdrive-status-bar');
			this.statusBarEl.setText('Drive: Idle');
			this.registerDomEvent(this.statusBarEl, 'click', () => {
				void this.triggerSync({ manual: true });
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
		this.cancelSync();
		this.scheduler?.stop();
	}

	async loadSettings(): Promise<void> {
		const saved = (await this.loadData()) as
			| (Partial<PluginSettings> & { settingsVersion?: number })
			| null;
		this.settings = { ...DEFAULT_SETTINGS, ...saved };
		// 旧版默认开启后台同步，迁移时等待用户主动选择。
		if (saved?.settingsVersion !== 2) {
			this.settings.autoSync = this.settings.syncOnFocus = this.settings.syncOnStartup = false;
			this.settings.pollIntervalMin = 0;
		}
		if (!Number.isInteger(this.settings.massDeleteThreshold) || this.settings.massDeleteThreshold < 0) {
			this.settings.massDeleteThreshold = DEFAULT_SETTINGS.massDeleteThreshold;
		}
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
		this.statusBarEl.setText(text);
		this.statusBarEl.toggleClass('is-error', state === 'error');
		this.statusBarEl.toggleClass('is-conflict', state === 'conflict');
	}

	async triggerSync(opts: { manual: boolean; forceFullScan?: boolean }): Promise<SyncResult | null> {
		if (this.disposed) return null;
		if (!this.auth.hasCredentials()) {
			if (opts.manual) {
				new Notice('Google Drive credentials are not configured yet. Open plugin settings to sign in.');
			}
			return null;
		}

		if (this.isBusy) {
			if (opts.manual) new Notice('Google Drive sync is already running.');
			return null;
		}
		const controller = new AbortController();
		this.active = controller;
		const { signal } = controller;
		const dirtyPaths = this.scheduler?.begin();
		this.setStatus('GDrive: Syncing...', 'syncing');

		const progressNotice = opts.manual ? new Notice('Syncing with Google Drive...', 0) : null;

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
			const accountId = await this.auth.getAccountId();
			signal.throwIfAborted();
			const result = await runSync({
				accountId,
				signal,
				allowInitial: opts.manual,
				dirtyPaths,
				onCommitted: (base) => this.scheduler?.reconcile(base),
				app: this.app,
				pluginId: this.manifest.id,
				drive: new GoogleDriveClient(this.auth, signal),
				store: this.store,
				settings: { ...this.settings },
				forceFullScan: opts.forceFullScan,
				onProgress: handleProgress,
				confirmMassDelete: (plan: SyncPlan) =>
					new Promise<boolean>((resolve) => {
						const modal = new MassDeleteConfirmModal(this.app, plan, resolve);
						signal.addEventListener('abort', () => modal.close(), { once: true });
						modal.open();
					}),
			});

			signal.throwIfAborted();
			this.handleSyncResult(result, opts.manual);
			return result;
		} catch (err) {
			if (signal.aborted) {
				if (!this.disposed) this.setStatus('GDrive: Cancelled', 'idle');
				return null;
			}
			const message = err instanceof Error ? err.message : String(err);
			this.store.log('error', `Sync failed: ${message}`);
			this.setStatus('GDrive: Sync error', 'error');

			if (err instanceof AuthError && err.isFatal) {
				new Notice('Google Drive authentication failed. Please re-sign in via plugin settings.', 8000);
			} else if (opts.manual) {
				new Notice(`Google Drive sync failed: ${message}`, 6000);
			}
			return null;
		} finally {
			progressNotice?.hide();
			this.active = undefined;
			if (!this.disposed) this.scheduler?.finish(!signal.aborted);
		}
	}

	private handleSyncResult(result: SyncResult, manual: boolean): void {
		const timeLabel = new Date().toLocaleTimeString([], {
			hour: '2-digit',
			minute: '2-digit',
		});

		if (result.status === 'cancelled') {
			this.setStatus('GDrive: Cancelled', 'idle');
			if (manual) new Notice('Sync cancelled.');
			return;
		}

		if (result.conflicts.length > 0 && result.status !== 'partial') {
			this.setStatus(`GDrive: ${result.conflicts.length} conflict(s)`, 'conflict');
			new Notice(
				`Sync completed with ${result.conflicts.length} conflict copy(s) saved. Check your vault or sync log.`,
				8000,
			);
			return;
		}

		if (result.status === 'partial') {
			this.setStatus(`GDrive: ${result.errors.length} error(s)`, 'error');
			if (manual) {
				new Notice(
					`Sync finished with ${result.errors.length} error(s). Checkpoint was kept for safe retry.`,
					6000,
				);
			}
			return;
		}

		const totalOps = result.uploads + result.downloads + result.moves + result.deletes;
		this.setStatus(`GDrive: Synced ${timeLabel}`, 'idle');

		if (manual) {
			if (totalOps === 0) {
				new Notice('Vault is already up to date.');
			} else {
				new Notice(
					`Synced (↑${result.uploads} ↓${result.downloads} ⇄${result.moves} ✕${result.deletes}) in ${(result.durationMs / 1000).toFixed(1)}s.`,
				);
			}
		}
	}
}
