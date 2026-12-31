import { readSettings } from './state/settings';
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
import { normalizeVaultPath } from './utils/path';
import { AutomaticSyncModal, confirmRecovery, pauseLabel } from './ui/pause-modal';
import { SyncScheduler } from './sync/scheduler';
import { failureAdvice, failureSummary, receipt, savedCopies } from './ui/receipt';

export default class GDriveVaultSyncPlugin extends Plugin {
	settings: PluginSettings = { ...DEFAULT_SETTINGS };
	auth!: GoogleAuthManager;
	store!: SyncStore;

	private lifetime = new AbortController();

	get unloadSignal() { return this.lifetime.signal; }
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
			if (!this.disposed) this.scheduler?.finish();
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
			if (!this.disposed) this.scheduler?.finish();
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
			if (!this.disposed && !this.isBusy) this.scheduler?.finish();
		}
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
		const pausedPaths = resume ? previous.filter(p => p !== path) : [...previous, path];
		if (!await this.saveSettings(() => ({ pausedPaths }))) return;
		this.settingsTab.redrawIfOpen();
		new Notice(resume ? 'Sync resumed for ' + path : 'Paused on this device · ' + path + '. Renaming creates a new path that can sync.');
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

		let progressNotice = opts.manual ? new Notice(inspecting ? 'Checking Google Drive…' : 'Syncing with Google Drive...', 0) : null;

		const hideProgress = () => {
			progressNotice?.hide();
			progressNotice = null;
		};
		signal.addEventListener('abort', hideProgress, { once: true });
		const handleProgress = (p: SyncProgress) => {
			if (signal.aborted) return;
			const label = p.phase === 'executing'
				? `Transferring changes (${p.completed}/${p.total})` : p.detail;
			if (!label) return;
			this.setStatus('Drive: ' + label, 'syncing');
			progressNotice?.setMessage(label);
		};

		try {
			if (opts.resumeAutomatic && typeof this.settings.automaticPause === 'number') {
				// 先把到期转为手动暂停，关闭预览或重启都不再触发。
				this.settings.automaticPause = 'manual';
				this.scheduler?.refresh();
				await this.persistSettings();
			}
			const loaded = opts.manual && !opts.resumeAutomatic ? undefined : await this.store.load();
			signal.throwIfAborted();
			if (loaded?.pendingMerge && opts.resumeAutomatic) {
				this.setStatus('Drive: Review required', 'idle');
				new Notice('Receive only is still active. Review two-way sync first.');
				return null;
			}
			if (loaded && (!loaded.rootFolderId || !loaded.target?.accountId)) {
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
				const check = await showTool(context, opts.tool, this.unloadSignal);
				signal.throwIfAborted();
				if (check === 'incomplete') this.setStatus('Drive: Check incomplete', 'error');
				else this.setStatus('Drive: Idle', 'idle');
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
					hideProgress();
					this.setStatus('Drive: Review', 'idle');
					const decision = await reviewSync(this, data, signal, context.settings, opts.resumeAutomatic);
					closedPreview = !decision;
					if (!decision || signal.aborted) return false;
					progressNotice = new Notice('Verifying approved changes…', 0);
					this.setStatus('Drive: Verifying…', 'syncing');
					if (await this.auth.getAccountId(true) !== accountId)
						throw new Error('Google account changed. Preview again.');
					return decision;
				},
			});

			signal.throwIfAborted();
			if (opts.resumeAutomatic && result.status === 'ok' && !result.pendingMerge) {
				await this.persistSettings(() => ({ automaticPause: null }));
				signal.throwIfAborted();
				this.scheduler?.refresh();
				new Notice('Automatic sync resumed.');
			}
			if (result.errors.length) {
				const message = failureSummary(result, this.settings);
				await this.store.saveFailure(message);
				if (signal.aborted) return null;
				this.settingsTab.redrawIfOpen();
				const review = result.configConflicts?.[0];
				this.setStatus('Drive: ' + result.errors.length + ' failed' + (review ? ' · Review ' + preference(review) : ''), 'error');
				if (opts.manual) new Notice(message, 10000);
				return result;
			}
			if (!opts.onlyFile && result.status === 'ok') await this.store.saveFailure();
			if (signal.aborted) return null;
			if (opts.manual) this.settingsTab.redrawIfOpen();
			if (result.pendingMerge) {
				this.setStatus('Drive: Review required', 'idle');
				if (opts.manual) new Notice(`${receipt(result)} · ${result.skipped} skipped. ` +
					savedCopies(result, this.settings) +
					'Automatic sync paused. Select Sync now to retry downloads, view copies or review two-way sync.', 10000);
				return result;
			}
			if (opts.onlyFile && result.status === 'ok') {
				this.setStatus('Drive: Idle', 'idle');
				const copy = result.conflicts[0];
				new Notice('File synced · ' + opts.onlyFile + (copy ? ' · Drive version saved as ' + copy : ''));
			} else this.handleSyncResult(result, opts.manual);
			return result;
		} catch (err) {
			if (signal.aborted) {
				if (!this.disposed) this.setStatus('GDrive: Cancelled', 'idle');
				return null;
			}
			const expired = err instanceof AuthError && err.isFatal;
			const message = failureAdvice(err, expired, !!fileTool);
			const summary = (opts.tool ? 'Drive action failed. ' : 'Sync failed. ') + message;
			if (opts.tool) this.store.log('error', summary);
			else await this.store.saveFailure(summary);
			if (signal.aborted) return null;
			this.settingsTab.redrawIfOpen();
			this.setStatus(opts.tool ? 'Drive: Check failed' : 'GDrive: Sync error', 'error');

			if (expired) {
				if (opts.manual) this.openSetup();
				else new Notice('Google Drive sign-in expired. Select sync to reconnect.', 8000);
			} else if (opts.manual) {
				new Notice(summary, 6000);
			}
			return null;
		} finally {
			signal.removeEventListener('abort', hideProgress);
			hideProgress();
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
			new Notice(receipt(result) + ' · ' + savedCopies(result, this.settings) + 'Progress saved. Review remaining changes before resuming.');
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
				`Sync completed · ${receipt(result)}. ${savedCopies(result, this.settings)}`,
				8000,
			);
			return;
		}

		if (result.configConflicts?.length) {
			const paths = result.configConflicts.map(preference);
			this.setStatus('Drive: Review ' + paths[0], 'conflict');
			if (manual) new Notice(receipt(result) + ' · ' + savedCopies(result, this.settings) + 'Review ' + paths.join(', ') + ' in Preview sync.', 10000);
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
