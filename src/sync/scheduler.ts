import type { TAbstractFile } from 'obsidian';
import type GDriveVaultSyncPlugin from '../main';
import type { PluginSettings, SyncResult, SyncState } from '../types';
import type { SyncRequest } from '../ui/sync-workflow';
import type { SyncExecutorOptions } from './executor';
import { md5 } from '../utils/md5';
import { normalizeVaultPath, syncFilter } from '../utils/path';
import { SelfWriteLedger } from './self-writes';

export type EditTracking = Pick<
	SyncExecutorOptions,
	'folderRename' | 'dirtyPaths' | 'reviewChanges' | 'onCommitted' | 'pauseRequested' | 'canShortCircuitIdle' | 'selfWrites'
>;

type ExecuteSync = (tracking: EditTracking) => Promise<SyncResult | null>;
type AutoTrigger = 'poll' | 'edit' | 'focus' | 'online' | 'startup';

const MAX_PENDING = 512;
const ACTIVE_POLL_MS = 25_000;
const WAKE_COOLDOWN_MS = 30_000;
const FLUSH_DEBOUNCE_MS = 250;

export class SyncScheduler {
	private editTimer?: number;
	private flushTimer?: number;
	private editDeadline?: number;
	private pollTimer?: number;
	private pollMinutes = 0;
	private pollAdaptive = false;
	private pollDelayMs = ACTIVE_POLL_MS;
	private pauseTimer?: number;
	private folderRename?: { from: string; to: string };
	private pending = new Set<string>();
	private overflow = false;
	private verified = false;
	private idleReady = false;
	private readonly selfWrites = new SelfWriteLedger();
	private lastWake = -Infinity;
	private filter!: ReturnType<typeof syncFilter>;
	private active?: AbortController;
	private background?: { controller: AbortController; promise: Promise<void> };
	private settingsWrites = 0;
	private started = false;

	constructor(
		private readonly plugin: GDriveVaultSyncPlugin,
		private readonly persistPause: (pause: PluginSettings['automaticPause']) => Promise<void>,
	) {}

	get isBusy() {
		return !!this.active || this.settingsWrites > 0;
	}

	private async cancelBackground(): Promise<void> {
		const current = this.background;
		if (!current) return;
		current.controller.abort();
		await current.promise.catch(() => {});
	}

	// 后台低优先级任务（如例行冷启动快照刷新）：不阻塞前台同步与 isBusy，但任何前台操作或卸载前都会先中止并等待其退出。
	scheduleBackground(task: (signal: AbortSignal) => Promise<void>): void {
		if (this.plugin.unloadSignal.aborted || this.isBusy || this.background) return;
		const controller = new AbortController();
		const onUnload = () => controller.abort();
		this.plugin.unloadSignal.addEventListener('abort', onUnload, { once: true });
		const entry = {
			controller,
			promise: Promise.resolve()
				.then(() => {
					if (controller.signal.aborted || this.isBusy || this.plugin.unloadSignal.aborted) return;
					return task(controller.signal);
				})
				.catch(() => {})
				.finally(() => {
					this.plugin.unloadSignal.removeEventListener('abort', onUnload);
					if (this.background === entry) this.background = undefined;
				}),
		};
		this.background = entry;
	}

	async withOperation<T>(operation: (signal: AbortSignal) => Promise<T>) {
		if (this.isBusy) throw new Error('Wait for sync to finish.');
		const active = new AbortController();
		this.active = active;
		try {
			await this.cancelBackground();
			active.signal.throwIfAborted();
			return await operation(active.signal);
		} finally {
			if (this.active === active) this.active = undefined;
			this.onIdle();
		}
	}

	async saveSettings(write: () => Promise<void>) {
		this.settingsWrites++;
		this.idleReady = false;
		this.active?.abort();
		this.background?.controller.abort();
		try {
			await this.cancelBackground();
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
		const statOf = (file: TAbstractFile, normPath: string) => {
			if ('stat' in file) {
				const stat = (file as { stat?: { mtime: number; size: number } }).stat;
				if (stat && typeof stat.mtime === 'number' && typeof stat.size === 'number') return stat;
			}
			return typeof vault.getFileByPath === 'function' ? vault.getFileByPath(normPath)?.stat : undefined;
		};
		const edited = (path: string, kind: 'file' | 'folder') => {
			if (!this.started || !this.filter(path, kind)) return;
			this.track(normalizeVaultPath(path));
			this.markActivity();
			if (!plugin.settings.autoSync || !plugin.auth.hasCredentials()) return;
			this.clearFlush();
			this.editDeadline = Date.now() + Math.max(3, plugin.settings.autoSyncDelaySec) * 1000;
			if (!this.isBusy && !plugin.settings.automaticPause) this.schedule(this.editDeadline);
		};
		const onEvent = (f: TAbstractFile, kind: 'file' | 'folder', op: 'create' | 'modify' | 'delete') => {
			const norm = normalizeVaultPath(f.path);
			if (
				this.selfWrites.has(norm) &&
				this.selfWrites.consume(norm, kind, op, kind === 'file' && op !== 'delete' ? statOf(f, norm) : undefined)
			)
				return;
			edited(f.path, kind);
		};
		plugin.registerEvent(vault.on('create', (f) => onEvent(f, 'children' in f ? 'folder' : 'file', 'create')));
		plugin.registerEvent(vault.on('modify', (f) => onEvent(f, 'file', 'modify')));
		plugin.registerEvent(vault.on('delete', (f) => onEvent(f, 'children' in f ? 'folder' : 'file', 'delete')));
		plugin.registerEvent(
			vault.on('rename', (f, old) => {
				const kind = 'children' in f ? 'folder' : 'file';
				const oldNorm = normalizeVaultPath(old);
				const newNorm = normalizeVaultPath(f.path);
				if (
					this.selfWrites.has(newNorm) &&
					this.selfWrites.consumeRename(oldNorm, newNorm, kind, kind === 'file' ? statOf(f, newNorm) : undefined)
				)
					return;
				// 目录改名会级联触发所有子项 rename 事件；子项内容并未修改，不将其标脏以免破坏零读取改名或溢出队列。
				const active = this.folderRename;
				if (active && oldNorm.startsWith(active.from + '/') && newNorm === active.to + oldNorm.slice(active.from.length))
					return;
				if (kind === 'folder') this.folderRename = { from: oldNorm, to: newNorm };
				edited(old, kind);
				edited(f.path, kind);
			}),
		);
		const onVisibility = () => {
			if (!this.started) return;
			if (this.isHidden()) {
				if (this.pollAdaptive) this.clearPollTimer();
				return;
			}
			this.onWake('focus');
		};
		const flushPending = () => this.scheduleFlush();
		plugin.registerDomEvent(window, 'focus', () => this.onWake('focus'));
		plugin.registerDomEvent(window, 'online', () => this.onWake('online'));
		plugin.registerDomEvent(document, 'visibilitychange', onVisibility);
		plugin.registerDomEvent(window, 'blur', flushPending);
		if (plugin.app.workspace?.on) {
			plugin.registerEvent(plugin.app.workspace.on('active-leaf-change', flushPending));
		}
		if (plugin.settings.syncOnStartup) this.run('startup');
	}

	private refresh() {
		if (!this.started) return;
		const { settings, app, manifest } = this.plugin;
		this.filter = syncFilter(app.vault.configDir, manifest.id, settings);
		const minutes = settings.automaticPause ? 0 : settings.pollIntervalMin;
		const adaptive = minutes > 0 && settings.adaptivePolling;
		if (this.pollMinutes !== minutes || this.pollAdaptive !== adaptive) {
			this.clearPollTimer();
			this.pollMinutes = minutes;
			this.pollAdaptive = adaptive;
			if (minutes > 0) {
				if (adaptive) {
					this.pollDelayMs = this.activePollMs();
					if (!this.isBusy) this.scheduleAdaptivePoll();
				} else {
					this.pollTimer = window.setInterval(() => this.run('poll'), minutes * 60000);
				}
			}
		}
		window.clearTimeout(this.pauseTimer);
		if (settings.automaticPause) {
			window.clearTimeout(this.editTimer);
			this.clearFlush();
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
			...tracking, selfWrites: this.selfWrites, pauseRequested: () => !paused && !!settings.automaticPause,
		});
		if (request.kind === 'file' || request.kind === 'tool' || request.kind === 'bootstrap-snapshot') {
			// 单文件写入产生的事件不能推迟其他路径的截止时间。
			if (request.kind === 'file') this.idleReady = false;
			const deadline = this.editDeadline;
			try {
				const fileResult = await run({});
				if (request.kind === 'file' && this.pollAdaptive && SyncScheduler.hadChanges(fileResult)) {
					this.pollDelayMs = this.activePollMs();
				}
				return fileResult;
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
		const trigger = request.kind === undefined && !request.manual ? request.trigger : undefined;
		const canShortCircuitIdle =
			request.kind === undefined && !request.manual && (trigger === 'poll' || trigger === 'online') && this.idleReady;
		let syncResult: SyncResult | null = null;
		try {
			const result = this.started
				? await this.syncVault(signal, tracking => run({ ...tracking, folderRename: rename, canShortCircuitIdle }))
				: await run({});
			syncResult = result;
			if (resume && result?.status === 'ok' && !result.pendingMerge) {
				signal.throwIfAborted();
				await this.persistPause(null);
				this.refresh();
			}
			return result;
		} finally {
			if (this.started && this.pollAdaptive) this.finishAdaptiveCycle(trigger, syncResult);
		}
	}

	private async syncVault(signal: AbortSignal, execute: ExecuteSync) {
		window.clearTimeout(this.editTimer);
		this.clearFlush();
		if (this.pollAdaptive) this.clearPollTimer();
		let deadline = this.editDeadline;
		this.editDeadline = undefined;
		const dirtyPaths = this.overflow ? null : this.pending;
		this.pending = new Set();
		this.overflow = false;
		// 本轮同步未干净提交（失败、暂停或取消）时禁止下轮空闲短路，确保重试未完成的远端变更。
		this.idleReady = false;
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
					this.idleReady = true;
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
		if (this.pollAdaptive && this.pollMinutes > 0 && !this.plugin.settings.automaticPause && !this.pollTimer)
			this.scheduleAdaptivePoll();
	}

	private track(path: string) {
		if (this.pending.size < MAX_PENDING) this.pending.add(path);
		else this.overflow = true;
	}

	private clearFlush() {
		window.clearTimeout(this.flushTimer);
		this.flushTimer = undefined;
	}

	private clearDeadline() {
		this.editDeadline = undefined;
		window.clearTimeout(this.editTimer);
		this.clearFlush();
	}

	private clearPollTimer() {
		if (this.pollTimer === undefined) return;
		if (this.pollAdaptive) window.clearTimeout(this.pollTimer);
		else window.clearInterval(this.pollTimer);
		this.pollTimer = undefined;
	}

	private maxPollMs() {
		return Math.max(1, this.pollMinutes) * 60_000;
	}

	private activePollMs() {
		return Math.min(ACTIVE_POLL_MS, this.maxPollMs());
	}

	private isHidden() {
		return typeof document !== 'undefined' && document.visibilityState === 'hidden';
	}

	private static hadChanges(result: SyncResult | null) {
		if (!result) return false;
		return (
			result.uploads > 0 ||
			result.downloads > 0 ||
			result.moves > 0 ||
			result.deletes > 0 ||
			result.folderCreates > 0 ||
			result.folderRemovals > 0 ||
			result.conflicts.length > 0 ||
			(result.merged?.length ?? 0) > 0
		);
	}

	private markActivity() {
		if (!this.pollAdaptive || this.pollMinutes <= 0 || this.plugin.settings.automaticPause) return;
		const active = this.activePollMs();
		if (this.pollDelayMs <= active && this.pollTimer !== undefined) return;
		this.pollDelayMs = active;
		if (!this.isBusy && !this.isHidden()) this.scheduleAdaptivePoll();
	}

	private finishAdaptiveCycle(trigger: AutoTrigger | undefined, result: SyncResult | null) {
		if (!this.pollAdaptive || this.pollMinutes <= 0) return;
		if (trigger === 'poll') {
			this.pollDelayMs = SyncScheduler.hadChanges(result)
				? this.activePollMs()
				: Math.min(this.pollDelayMs * 2, this.maxPollMs());
		} else {
			this.pollDelayMs = this.activePollMs();
		}
	}

	private scheduleAdaptivePoll() {
		if (!this.started || !this.pollAdaptive || this.pollMinutes <= 0 || this.plugin.settings.automaticPause || this.isHidden())
			return;
		this.clearPollTimer();
		this.pollDelayMs = Math.min(Math.max(this.pollDelayMs, this.activePollMs()), this.maxPollMs());
		this.pollTimer = window.setTimeout(() => {
			this.pollTimer = undefined;
			if (!this.started || !this.pollAdaptive || this.pollMinutes <= 0 || this.plugin.settings.automaticPause || this.isHidden())
				return;
			if (this.isBusy) return;
			if (!this.plugin.auth.hasCredentials()) {
				this.scheduleAdaptivePoll();
				return;
			}
			this.run('poll');
		}, this.pollDelayMs);
	}

	private onWake(trigger: 'focus' | 'online') {
		if (!this.started || this.plugin.settings.automaticPause || this.isHidden()) return;
		const adaptiveActive = this.pollAdaptive && this.pollMinutes > 0;
		if (adaptiveActive) {
			this.pollDelayMs = this.activePollMs();
			if (!this.isBusy && this.pollTimer === undefined) this.scheduleAdaptivePoll();
		}
		const allowSync = adaptiveActive || (trigger === 'focus' && this.plugin.settings.syncOnFocus);
		if (!allowSync) return;
		const now = Date.now();
		if (now - this.lastWake < WAKE_COOLDOWN_MS) return;
		this.lastWake = now;
		this.run(trigger);
	}

	private scheduleFlush() {
		if (
			!this.started ||
			this.isBusy ||
			this.plugin.settings.automaticPause ||
			!this.plugin.settings.autoSync ||
			!this.plugin.auth.hasCredentials() ||
			this.editDeadline === undefined ||
			(!this.pending.size && !this.overflow)
		)
			return;
		this.clearFlush();
		this.flushTimer = window.setTimeout(() => {
			this.flushTimer = undefined;
			if (
				!this.started ||
				this.isBusy ||
				this.plugin.settings.automaticPause ||
				!this.plugin.settings.autoSync ||
				!this.plugin.auth.hasCredentials() ||
				this.editDeadline === undefined ||
				(!this.pending.size && !this.overflow)
			)
				return;
			this.clearDeadline();
			this.run('edit');
		}, FLUSH_DEBOUNCE_MS);
	}

	stop() {
		this.active?.abort();
		this.background?.controller.abort();
		if (!this.started) return;
		this.started = false;
		this.clearDeadline();
		this.pending.clear();
		this.overflow = false;
		this.idleReady = false;
		this.selfWrites.clear();
		window.clearTimeout(this.pauseTimer);
		this.clearPollTimer();
		this.pollMinutes = 0;
		this.pollAdaptive = false;
	}

	private schedule(deadline: number) {
		window.clearTimeout(this.editTimer);
		this.editTimer = window.setTimeout(() => {
			// 编辑触发的预览已消耗本次倒计时，关闭后不能再次触发自己。
			if (this.isBusy) return;
			this.clearDeadline();
			this.run('edit');
		}, Math.max(0, deadline - Date.now()));
	}

	private run(trigger?: AutoTrigger) {
		if (!this.started || this.plugin.settings.automaticPause || !this.plugin.auth.hasCredentials() || this.isBusy) return;
		if (this.pollAdaptive) this.clearPollTimer();
		const pending = this.plugin.triggerSync({ manual: false, trigger });
		// 真实运行时 triggerSync 会同步进入 withOperation；若单测桩未进入 withOperation，在此兜底推进退避。
		if (!this.isBusy && this.pollAdaptive) {
			const reschedule = (res: SyncResult | null) => {
				if (!this.started || this.isBusy || !this.pollAdaptive) return;
				this.finishAdaptiveCycle(trigger, res);
				this.scheduleAdaptivePoll();
			};
			void Promise.resolve(pending).then(res => reschedule(res ?? null), () => reschedule(null));
		}
	}
}
