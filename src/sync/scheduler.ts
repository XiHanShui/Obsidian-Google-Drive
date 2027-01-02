import type GDriveVaultSyncPlugin from '../main';
import type { PluginSettings, SyncResult, SyncState } from '../types';
import type { SyncRequest } from '../ui/sync-workflow';
import type { SyncExecutorOptions } from './executor';
import { md5 } from '../utils/md5';
import { normalizeVaultPath, syncFilter } from '../utils/path';

export type EditTracking = Pick<SyncExecutorOptions, 'folderRename' | 'dirtyPaths' | 'reviewChanges' | 'onCommitted' | 'pauseRequested'>;

type ExecuteSync = (tracking: EditTracking) => Promise<SyncResult | null>;

const MAX_PENDING = 512;

export class SyncScheduler {
	private editTimer?: number;
	private editDeadline?: number;
	private pollTimer?: number;
	private pollMinutes = 0;
	private pauseTimer?: number;
	private folderRename?: { from: string; to: string };
	private pending = new Set<string>();
	private overflow = false;
	private verified = false;
	private lastFocus = 0;
	private filter!: ReturnType<typeof syncFilter>;
	private active?: AbortController;
	private settingsWrites = 0;
	private started = false;

	constructor(
		private readonly plugin: GDriveVaultSyncPlugin,
		private readonly persistPause: (pause: PluginSettings['automaticPause']) => Promise<void>,
	) {}

	get isBusy() {
		return !!this.active || this.settingsWrites > 0;
	}

	async withOperation<T>(operation: (signal: AbortSignal) => Promise<T>) {
		if (this.isBusy) throw new Error('Wait for sync to finish.');
		this.active = new AbortController();
		try {
			return await operation(this.active.signal);
		} finally {
			this.active = undefined;
			this.onIdle();
		}
	}

	async saveSettings(write: () => Promise<void>) {
		this.settingsWrites++;
		this.active?.abort();
		try {
			await write();
			this.refresh();
		} finally {
			this.settingsWrites--;
			this.onIdle();
		}
	}

	async pause(minutes?: number) {
		const pause = minutes ? Date.now() + minutes * 60000 : 'manual';
		// 立即阻止下一批操作，即使暂停偏好无法保存，本次会话仍保持暂停。
		this.plugin.settings.automaticPause = pause;
		this.refresh();
		this.plugin.updateConnectionStatus();
		await this.persistPause(pause);
	}

	start() {
		if (this.started) return;
		this.started = true;
		const plugin = this.plugin;
		const vault = plugin.app.vault;
		this.refresh();
		plugin.register(() => this.stop());
		const edited = (path: string, kind: 'file' | 'folder') => {
			if (!this.started || !this.filter(path, kind)) return;
			this.track(normalizeVaultPath(path));
			if (!plugin.settings.autoSync || !plugin.auth.hasCredentials()) return;
			this.editDeadline = Date.now() + Math.max(3, plugin.settings.autoSyncDelaySec) * 1000;
			if (!this.isBusy && !plugin.settings.automaticPause) this.schedule(this.editDeadline);
		};
		plugin.registerEvent(vault.on('create', (f) => edited(f.path, 'children' in f ? 'folder' : 'file')));
		plugin.registerEvent(vault.on('modify', (f) => edited(f.path, 'file')));
		plugin.registerEvent(vault.on('delete', (f) => edited(f.path, 'children' in f ? 'folder' : 'file')));
		plugin.registerEvent(
			vault.on('rename', (f, old) => {
				const kind = 'children' in f ? 'folder' : 'file';
				if (kind === 'folder') this.folderRename = { from: normalizeVaultPath(old), to: normalizeVaultPath(f.path) };
				edited(old, kind);
				edited(f.path, kind);
			}),
		);
		const focus = () => {
			if (
				plugin.settings.automaticPause ||
				!plugin.settings.syncOnFocus ||
				document.visibilityState !== 'visible' ||
				Date.now() - this.lastFocus < 30000
			)
				return;
			this.lastFocus = Date.now();
			this.run();
		};
		plugin.registerDomEvent(window, 'focus', focus);
		plugin.registerDomEvent(document, 'visibilitychange', focus);
		if (plugin.settings.syncOnStartup) this.run();
	}

	private refresh() {
		if (!this.started) return;
		const { settings, app, manifest } = this.plugin;
		this.filter = syncFilter(app.vault.configDir, manifest.id, settings);
		const minutes = settings.automaticPause ? 0 : settings.pollIntervalMin;
		if (this.pollMinutes !== minutes) {
			window.clearInterval(this.pollTimer);
			this.pollMinutes = minutes;
			if (minutes > 0) this.pollTimer = window.setInterval(() => this.run(), minutes * 60000);
		}
		window.clearTimeout(this.pauseTimer);
		if (settings.automaticPause) {
			window.clearTimeout(this.editTimer);
			this.updatePause();
		}
		if (!settings.autoSync) this.clearDeadline();
	}

	private updatePause() {
		const until = this.plugin.settings.automaticPause;
		if (!this.started || typeof until !== 'number') return;
		const remaining = until - Date.now();
		if (remaining <= 0) {
			if (!this.isBusy) void this.plugin.triggerSync({ manual: true, kind: 'resume' });
			return;
		}
		this.plugin.updateConnectionStatus();
		this.pauseTimer = window.setTimeout(() => this.updatePause(), Math.min(remaining, 60000));
	}

	async withSync(request: SyncRequest, signal: AbortSignal, execute: ExecuteSync) {
		const { settings } = this.plugin;
		const paused = !!settings.automaticPause;
		const run: ExecuteSync = tracking => execute({
			...tracking, pauseRequested: () => !paused && !!settings.automaticPause,
		});
		if (request.kind === 'file' || request.kind === 'tool') {
			// 单文件写入产生的事件不能推迟其他路径的截止时间。
			const deadline = this.editDeadline;
			try {
				return await run({});
			} finally {
				if (this.started && deadline !== undefined) this.editDeadline = deadline;
			}
		}
		const resume = request.kind === 'resume';
		if (resume && typeof settings.automaticPause === 'number') {
			// 到期只提醒一次，关闭预览或重启后继续暂停。
			await this.pause();
			signal.throwIfAborted();
		}
		const rename = this.folderRename;
		this.folderRename = undefined;
		const result = this.started ? await this.syncVault(signal, tracking => run({ ...tracking, folderRename: rename })) : await run({});
		if (resume && result?.status === 'ok' && !result.pendingMerge) {
			signal.throwIfAborted();
			await this.persistPause(null);
			this.refresh();
		}
		return result;
	}

	private async syncVault(signal: AbortSignal, execute: ExecuteSync) {
		window.clearTimeout(this.editTimer);
		let deadline = this.editDeadline;
		this.editDeadline = undefined;
		const dirtyPaths = this.overflow ? null : this.pending;
		this.pending = new Set();
		this.overflow = false;
		let reviewed = false;
		let committed = false;
		let result: SyncResult | null = null;
		try {
			result = await execute({
				dirtyPaths,
				reviewChanges: () => {
					// 复核会覆盖此前的编辑。保留原截止时间供关闭预览时恢复，失败本身不触发重试。
					reviewed = true;
					deadline ??= this.editDeadline;
					this.editDeadline = undefined;
					// 重启后的首次确认补查离线编辑，空闲轮询仍按元数据增量扫描。
					if (!this.verified || !dirtyPaths || this.overflow) return null;
					return new Set([...dirtyPaths, ...this.pending]);
				},
				onCommitted: async base => {
					committed = true;
					this.verified ||= reviewed || dirtyPaths === null;
					await this.reconcile(base);
				},
			});
			return result;
		} finally {
			if (!committed && !this.plugin.unloadSignal.aborted) {
				if (!dirtyPaths) this.overflow = true;
				else for (const path of dirtyPaths) this.track(path);
				const dismissed = result?.status === 'cancelled' && !result.pendingMerge;
				if ((signal.aborted || dismissed) && deadline !== undefined) this.editDeadline = deadline;
			}
		}
	}

	// 写入触发的事件也会进入队列。只消除与已提交结果完全一致的事件。
	private async reconcile(base: SyncState['base']) {
		if (this.overflow) return;
		const vault = this.plugin.app.vault;
		for (const path of [...this.pending]) {
			const expected = base[path];
			const file = vault.getAbstractFileByPath(path);
			if (!file && !expected) this.pending.delete(path);
			if (!file || !expected) continue;
			if ('children' in file && expected.type === 'folder') this.pending.delete(path);
			if (expected.type !== 'file') continue;
			const current = vault.getFileByPath(path);
			if (
				!current ||
				current.stat.mtime !== expected.localMtime ||
				current.stat.size !== expected.localSize ||
				current.stat.size >= 5 * 1024 * 1024
			)
				continue;
			// 先移除再异步核对，期间发生的新编辑会重新入队。
			this.pending.delete(path);
			try {
				if (md5(await vault.readBinary(current)) !== expected.md5) this.track(path);
			} catch {
				this.track(path);
			}
		}
	}

	private onIdle() {
		if (!this.started || this.isBusy) return;
		const until = this.plugin.settings.automaticPause;
		if (typeof until === 'number' && until <= Date.now()) {
			this.updatePause();
			return;
		}
		if (this.plugin.settings.autoSync && !this.plugin.settings.automaticPause &&
			this.editDeadline !== undefined && (this.pending.size || this.overflow))
			this.schedule(this.editDeadline);
		else this.clearDeadline();
	}

	private track(path: string) {
		if (this.pending.size < MAX_PENDING) this.pending.add(path);
		else this.overflow = true;
	}

	private clearDeadline() {
		this.editDeadline = undefined;
		window.clearTimeout(this.editTimer);
	}

	stop() {
		this.active?.abort();
		if (!this.started) return;
		this.started = false;
		this.clearDeadline();
		this.pending.clear();
		this.overflow = false;
		window.clearTimeout(this.pauseTimer);
		window.clearInterval(this.pollTimer);
	}

	private schedule(deadline: number) {
		window.clearTimeout(this.editTimer);
		this.editTimer = window.setTimeout(() => {
			// 编辑触发的预览已消耗本次倒计时，关闭后不能再次触发自己。
			if (this.isBusy) return;
			this.editDeadline = undefined;
			this.run();
		}, Math.max(0, deadline - Date.now()));
	}

	private run() {
		if (this.started && !this.plugin.settings.automaticPause && this.plugin.auth.hasCredentials() && !this.isBusy)
			void this.plugin.triggerSync({ manual: false });
	}
}
