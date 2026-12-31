import type GDriveVaultSyncPlugin from '../main';
import type { SyncResult, SyncState } from '../types';
import type { SyncRequest } from '../ui/sync-workflow';
import type { SyncExecutorOptions } from './executor';
import { md5 } from '../utils/md5';
import { normalizeVaultPath, syncFilter } from '../utils/path';

export type EditTracking = Pick<SyncExecutorOptions, 'dirtyPaths' | 'reviewChanges' | 'onCommitted'>;

type ExecuteSync = (tracking: EditTracking) => Promise<SyncResult | null>;

const MAX_PENDING = 512;

export class SyncScheduler {
	private editTimer?: number;
	private editDeadline?: number;
	private pollTimer?: number;
	private pauseTimer?: number;
	private pending = new Set<string>();
	private overflow = false;
	private verified = false;
	private lastFocus = 0;
	private filter!: ReturnType<typeof syncFilter>;

	constructor(private readonly plugin: GDriveVaultSyncPlugin) {}

	start() {
		const plugin = this.plugin;
		const vault = plugin.app.vault;
		this.refresh();
		plugin.register(() => this.stop());
		const edited = (path: string, kind: 'file' | 'folder') => {
			if (!this.filter(path, kind)) return;
			this.track(normalizeVaultPath(path));
			if (!plugin.settings.autoSync || !plugin.auth.hasCredentials()) return;
			this.editDeadline = Date.now() + Math.max(3, plugin.settings.autoSyncDelaySec) * 1000;
			if (!plugin.isBusy && !plugin.settings.automaticPause) this.schedule(this.editDeadline);
		};
		plugin.registerEvent(vault.on('create', (f) => edited(f.path, 'children' in f ? 'folder' : 'file')));
		plugin.registerEvent(vault.on('modify', (f) => edited(f.path, 'file')));
		plugin.registerEvent(vault.on('delete', (f) => edited(f.path, 'children' in f ? 'folder' : 'file')));
		plugin.registerEvent(
			vault.on('rename', (f, old) => {
				const kind = 'children' in f ? 'folder' : 'file';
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

	refresh() {
		const { settings, app, manifest } = this.plugin;
		this.filter = syncFilter(app.vault.configDir, manifest.id, settings);
		window.clearInterval(this.pollTimer);
		window.clearTimeout(this.pauseTimer);
		if (settings.automaticPause) {
			window.clearTimeout(this.editTimer);
			this.updatePause();
		} else if (settings.pollIntervalMin > 0) {
			this.pollTimer = window.setInterval(
				() => this.run(),
				Math.max(1, settings.pollIntervalMin) * 60000,
			);
		}
		if (!settings.autoSync) this.clearDeadline();
	}

	private updatePause() {
		const until = this.plugin.settings.automaticPause;
		if (typeof until !== 'number') return;
		const remaining = until - Date.now();
		if (remaining <= 0 && !this.plugin.isBusy) {
			void this.plugin.triggerSync({ manual: true, kind: 'resume' });
			return;
		}
		this.plugin.updateConnectionStatus();
		this.pauseTimer = window.setTimeout(() => this.updatePause(), remaining <= 0 ? 1000 : Math.min(remaining, 60000));
	}

	async withSync(request: SyncRequest, signal: AbortSignal, execute: ExecuteSync) {
		const lifetime = this.plugin.unloadSignal;
		try {
			if (request.kind === 'file' || request.kind === 'tool') return await execute({});
			return await this.syncVault(signal, execute);
		} finally {
			if (!lifetime.aborted) this.onIdle();
		}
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

	onIdle() {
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
			if (this.plugin.isBusy) return;
			this.editDeadline = undefined;
			this.run();
		}, Math.max(0, deadline - Date.now()));
	}

	private run() {
		if (!this.plugin.settings.automaticPause && this.plugin.auth.hasCredentials() && !this.plugin.isBusy)
			void this.plugin.triggerSync({ manual: false });
	}
}
