import { tr } from './language';
import { ScopedModal } from './scoped-modal';
import { Notice, TFile, type App, type Menu } from 'obsidian';
import type GDriveVaultSyncPlugin from '../main';
import { DriveApiError } from '../drive/client';
import { matchesTarget, ROOT_ERROR, syncTarget, SyncCheckError } from '../sync/remote';
import { checkHealth } from '../sync/health';
import type { Tool } from '../sync/approval';
import type { SyncContext } from '../sync/prepare';
import { cloudFile, readCurrentCopy, readRevision, canRestore, writeRecoveryCopy } from '../sync/recovery';
import { normalizeVaultPath, syncFilter } from '../utils/path';
import { folderLink } from './review-modal';

class ReportModal extends ScopedModal {
	actions = new Map<string, () => void>();
	constructor(app: App, private heading: string, private lines: string[], private root?: string, private text?: string) {
		super(app);
	}
	onOpen() {
		this.setTitle(this.heading);
		for (const text of this.lines) this.contentEl.createEl('p', { text });
		const actions = this.actions.size ? this.contentEl.createDiv({ cls: 'gdrive-file-actions' }) : this.contentEl;
		for (const [text, action] of this.actions) {
			actions.createEl('button', { text }).addEventListener('click', () => {
				this.close();
				action();
			}, { signal: this.lifetime.signal });
		}
		if (this.root) folderLink(this.contentEl, this.root);
		if (this.text !== undefined)
			this.contentEl.createEl('pre', { cls: 'gdrive-modal-list gdrive-note', text: this.text });
	}
}

async function openCopy(app: App, path: string, original?: string) {
	try {
		const copy = app.vault.getFileByPath(path);
		const source = original ? app.vault.getFileByPath(original) : null;
		if (!copy || (original && !source)) throw new Error();
		if (source) await app.workspace.getLeaf('tab').openFile(source, { active: true });
		await app.workspace.getLeaf(source ? 'split' : 'tab').openFile(copy);
	} catch {
		new Notice(tr('Could not open the file. Check the original and the saved copy in ', '无法打开文件。请检查原件和已保存的副本 · ') + path);
	}
}

function checkMessage(message: string) {
	if (message === ROOT_ERROR) return tr(message, '无法访问云端文件夹或目标已更改。重置前请检查账号和文件夹。');
	for (const [prefix, translated] of [
		['Resolve duplicate names in Drive first: ', '请先处理云端重名项 · '],
		['Drive item moved under an excluded path: ', '云端项目已移入排除路径 · '],
		['Drive item unavailable. Check access and location before syncing: ', '无法访问云端项目，请检查权限和位置 · '],
	] as const) {
		if (message.startsWith(prefix)) return tr(prefix, translated) + message.slice(prefix.length);
	}
	return message;
}

export async function showTool(options: SyncContext, tool: Tool, unload: AbortSignal, run: (tool: Tool) => void) {
	const { app, signal } = options;
	const check = () => signal?.throwIfAborted();
	if (tool.kind === 'health') {
		try {
			const { messages, root, incomplete } = await checkHealth(options, tool.mode, tr);
			check();
			new ReportModal(app, incomplete ? tr('Check incomplete', '检查未完成') : tr('Sync health', '同步健康检查'), messages, root).openUntil(unload);
			return incomplete ? 'incomplete' as const : undefined;
		} catch (error) {
			check();
			new ReportModal(app, tr('Check incomplete', '检查未完成'), [
				error instanceof DriveApiError ? tr('Drive access failed (HTTP ', '无法访问 Google Drive (HTTP ') + error.status + ').' :
					error instanceof SyncCheckError ? checkMessage(error.message) : tr('Unable to verify the sync target and files.', '无法核实同步目标和文件。'),
				tr('Conflicts and proposed deletions · Unknown. No changes applied.', '冲突和待删除项未知，未应用更改。'),
				tr('Check the account, folder and access, then retry.', '请检查账号、文件夹和权限后重试。'),
			]).openUntil(unload);
			return 'incomplete' as const;
		}
	}
	const remote = await cloudFile(options, tool.path);
	if (tool.kind === 'history') {
		const { id, path } = remote;
		if (tool.id && tool.id !== id) throw new Error('File changed.');
		const page = await options.drive.listRevisions(id, tool.token);
		check();
		const lines = [
			path, tr('Save a separate copy in GDrive recovery. Your current note stays unchanged.', '另存到 GDrive recovery 文件夹，当前笔记保持不变。'),
			tr('Only verified versions up to 10 MiB marked Keep forever in Drive can be restored here.', '此处仅可恢复已在云端标记为“永久保留”、可校验且不超过 10 MiB 的版本。'),
		];
		const panel = new ReportModal(app, tr('Drive version history', '云端版本历史'), lines);
		if (!page.revisions.length) lines.push(tr('No versions on this page.', '本页没有版本。'));
		for (const revision of [...page.revisions].reverse()) {
			const label = new Date(revision.modifiedTime).toLocaleString() + ' · ' + revision.id;
			if (canRestore(revision)) panel.actions.set(tr('Save copy · ', '保存副本 · ') + label, () => run({ kind: 'restore', id, path, revision }));
			else lines.push(label + tr(' · View in Drive', ' · 请在云端查看'));
		}
		if (page.nextPageToken) panel.actions.set(tr('Next page', '下一页'), () => run({ kind: 'history', id, path, token: page.nextPageToken }));
		panel.actions.set(tr('Open in Google Drive', '在 Google Drive 中打开'), () => run({ kind: 'open', path }));
		panel.openUntil(unload);
		return;
	}
	const url = 'https://drive.google.com/open?id=' + encodeURIComponent(remote.id);
	const preview = remote.md5 && remote.size <= 1024 * 1024 && /\.(md|txt|canvas|json|css|csv)$/i.test(tool.path);
	if (tool.kind === 'open' || (tool.kind === 'view' && !preview)) {
		window.open(url, '_blank', 'noopener,noreferrer');
		return;
	}
	const content = tool.kind === 'restore' ? await readRevision(options, remote, tool.id, tool.revision)
		: await readCurrentCopy(options, remote);
	if (tool.kind === 'recover' || tool.kind === 'restore') {
		const path = await writeRecoveryCopy(app, tool.path, content, check);
		check();
		options.store.log('info', '', { action: 'restore', path, from: tool.path });
		const panel = new ReportModal(app, tr('Saved a local Drive copy', '已在本地保存云端副本'), [tool.path, path]);
		panel.actions.set(tr('Open copy', '打开副本'), () => { void openCopy(app, path); });
		panel.actions.set(tr('Compare with original', '与原件对比'), () => { void openCopy(app, path, tool.path); });
		panel.openUntil(unload);
		return;
	}
	check();
	new ReportModal(app, tr('Current Drive version', '云端当前版本'), [tool.path, remote.modifiedTime], undefined, new TextDecoder().decode(content)).openUntil(unload);
	return;
}

async function showActions(plugin: GDriveVaultSyncPlugin, path: string) {
	const lines = [path];
	const panel = new ReportModal(plugin.app, tr('Drive actions', '云端文件操作'), lines);
	if (!plugin.auth.hasCredentials()) {
		panel.actions.set(tr('Connect Google Drive', '连接 Google Drive'), () => plugin.openSetup());
		return panel.openUntil(plugin.unloadSignal);
	}
	const state = await plugin.store.load().catch(() => null);
	if (!plugin.auth.hasCredentials()) return;
	const { settings } = plugin;
	const vaultName = plugin.app.vault.getName();
	const bound = state && matchesTarget(state, syncTarget(settings, vaultName, state.target?.accountId ?? ''));
	if (!bound || state.pendingMerge) {
		panel.actions.set(tr('Review vault setup', '检查本库设置'), () => { void plugin.triggerSync({ manual: true, preview: true }); });
		if (!bound) return panel.openUntil(plugin.unloadSignal);
	}
	panel.actions.set(tr('File sync history', '文件同步记录'), () => plugin.openLog(path));
	lines.push(tr('Retrieve the current accessible Drive version.', '可查看或另存有权访问的云端版本。'));
	const paused = settings.pausedPaths.includes(path);
	if (!paused && !state.pendingMerge) panel.actions.set(tr('Sync this file with Drive', '仅同步此文件'), () => {
		void plugin.triggerSync({ manual: true, kind: 'file', path });
	});
	const run = (kind: 'view' | 'recover' | 'open') => {
		void plugin.triggerSync({ manual: true, kind: 'tool', tool: { kind, path } });
	};
	panel.actions.set(tr('Drive version history', '云端版本历史'), () => {
		void plugin.triggerSync({ manual: true, kind: 'tool', tool: { kind: 'history', path } });
	});
	panel.actions.set(tr('View Drive version', '查看云端版本'), () => run('view'));
	panel.actions.set(tr('Save Drive copy', '保存云端副本'), () => run('recover'));
	panel.actions.set(tr('Open in Google Drive', '在 Google Drive 中打开'), () => run('open'));
	if (!state.pendingMerge) panel.actions.set(paused ? tr('Resume Drive sync for this path', '恢复此路径的同步') : tr('Pause Drive sync for this path', '暂停此路径的同步'),
		() => { void plugin.togglePaused(path); });
	panel.openUntil(plugin.unloadSignal);
}

export function registerTools(plugin: GDriveVaultSyncPlugin) {
	plugin.addCommand({
		id: 'preview-sync', name: tr('Preview sync', '预览同步'),
		callback: () => { void plugin.triggerSync({ manual: true, preview: true }); },
	});
	plugin.addCommand({
		id: 'check-sync-health', name: tr('Quick check', '快速检查'),
		callback: () => { void plugin.triggerSync({ manual: true, kind: 'tool', tool: { kind: 'health', mode: 'quick' } }); },
	});
	plugin.addCommand({
		id: 'deep-verify-sync', name: tr('Deep verification (read all included files)', '深度检查（读取所有同步范围内的文件）'),
		callback: () => { void plugin.triggerSync({ manual: true, kind: 'tool', tool: { kind: 'health', mode: 'deep' } }); },
	});
	plugin.registerEvent(plugin.app.workspace.on('file-menu', (menu: Menu, file) => {
		if (!(file instanceof TFile)) return;
		const path = normalizeVaultPath(file.path);
		const { settings, app, manifest } = plugin;
		if (!syncFilter(app.vault.configDir, manifest.id, { ...settings, pausedPaths: [] })(path, 'file')) return;
		menu.addItem(item => item.setSection('gdrive-sync').setTitle(tr('Drive actions', '云端文件操作')).setIcon('cloud')
			.onClick(() => { void showActions(plugin, path); }));
	}));
}
