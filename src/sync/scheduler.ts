import type GDriveVaultSyncPlugin from '../main';
import type { SyncState } from '../types';
import { md5 } from '../utils/md5';
import { normalizeVaultPath, syncFilter } from '../utils/path';

const MAX_PENDING = 512;

export class SyncScheduler {
	private editTimer?: number;
	private editDeadline?: number;
	private inFlightDeadline?: number;
	private pollTimer?: number;
	private pending = new Set<string>();
	private overflow = false;
	private inFlight?: Set<string> | null;
	private lastFocus = 0;
	private filter!: ReturnType<typeof syncFilter>;

	constructor(private readonly plugin: GDriveVaultSyncPlugin) {}

	start() {
		const plugin = this.plugin;
		const vault = plugin.app.vault;
		this.refresh();
		plugin.register(() => this.stop());
		const edited = (path: string, kind: 'file' | 'folder') => {
			if (!plugin.settings.autoSync || !plugin.auth.hasCredentials() || !this.filter(path, kind)) return;
			this.track(normalizeVaultPath(path));
			this.editDeadline = Date.now() + Math.max(3, plugin.settings.autoSyncDelaySec) * 1000;
			if (!plugin.isBusy) this.schedule(this.editDeadline);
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
		if (settings.pollIntervalMin > 0) {
			this.pollTimer = window.setInterval(
				() => this.run(),
				Math.max(1, settings.pollIntervalMin) * 60000,
			);
		}
		if (!settings.autoSync) this.clearEdits();
	}

	begin() {
		window.clearTimeout(this.editTimer);
		this.inFlightDeadline = this.editDeadline;
		this.editDeadline = undefined;
		const dirty = this.overflow ? null : this.pending;
		this.pending = new Set();
		this.overflow = false;
		this.inFlight = dirty;
		return dirty;
	}

	// 写入触发的事件也会进入队列。只消除与已提交结果完全一致的事件。
	async reconcile(base: SyncState['base']) {
		this.inFlight = undefined;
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

	finish(schedule = true, closedPreview = false) {
		if (closedPreview && this.inFlightDeadline !== undefined) this.editDeadline = this.inFlightDeadline;
		this.inFlightDeadline = undefined;
		// 未提交的编辑在下次同步时仍要核对，不因失败自动无限重试。
		if (this.inFlight === null) this.overflow = true;
		for (const path of this.inFlight ?? []) this.track(path);
		this.inFlight = undefined;
		if (schedule && this.editDeadline !== undefined && (this.pending.size || this.overflow))
			this.schedule(this.editDeadline);
		else this.editDeadline = undefined;
	}

	private track(path: string) {
		if (this.pending.size < MAX_PENDING) this.pending.add(path);
		else this.overflow = true;
	}

	private clearEdits() {
		this.inFlightDeadline = undefined;
		this.editDeadline = undefined;
		window.clearTimeout(this.editTimer);
		this.inFlight = undefined;
		this.pending.clear();
		this.overflow = false;
	}

	stop() {
		this.clearEdits();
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
		if (this.plugin.auth.hasCredentials() && !this.plugin.isBusy)
			void this.plugin.triggerSync({ manual: false });
	}
}
