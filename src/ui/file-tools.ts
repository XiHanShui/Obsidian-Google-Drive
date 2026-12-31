import { ScopedModal } from './scoped-modal';
import { Notice, TFile, type App, type Menu } from 'obsidian';
import type GDriveVaultSyncPlugin from '../main';
import { DriveApiError } from '../drive/client';
import { matchesTarget, SyncCheckError } from '../sync/remote';
import { checkHealth } from '../sync/health';
import type { SyncExecutorOptions } from '../sync/prepare';
import { cloudFile, readCurrentCopy, writeRecoveryCopy } from '../sync/recovery';
import { normalizeVaultPath, syncFilter } from '../utils/path';
import { folderLink } from './review-modal';

export type Tool = { kind: 'health'; mode: 'quick' | 'deep' } | { kind: 'view' | 'recover' | 'open'; path: string };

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
		new Notice('Could not open the file. Check the original and the saved copy in ' + path);
	}
}

export async function showTool(options: SyncExecutorOptions, tool: Tool, unload: AbortSignal) {
	const { app, signal } = options;
	const check = () => signal?.throwIfAborted();
	if (tool.kind === 'health') {
		try {
			const { messages, root, incomplete } = await checkHealth(options, tool.mode);
			check();
			new ReportModal(app, incomplete ? 'Check incomplete' : 'Sync health', messages, root).openUntil(unload);
			return incomplete ? 'incomplete' as const : undefined;
		} catch (error) {
			check();
			new ReportModal(app, 'Check incomplete', [
				error instanceof DriveApiError ? 'Drive access failed (HTTP ' + error.status + ').' :
					error instanceof SyncCheckError ? error.message : 'Unable to verify the sync target and files.',
				'Conflicts and proposed deletions · Unknown. No changes applied.',
				'Check the account, folder and access, then retry.',
			]).openUntil(unload);
			return 'incomplete' as const;
		}
	}
	const remote = await cloudFile(options, tool.path);
	const url = 'https://drive.google.com/open?id=' + encodeURIComponent(remote.id);
	const preview = remote.md5 && remote.size <= 1024 * 1024 && /\.(md|txt|canvas|json|css|csv)$/i.test(tool.path);
	if (tool.kind === 'open' || (tool.kind === 'view' && !preview)) {
		window.open(url, '_blank', 'noopener,noreferrer');
		return;
	}
	const content = await readCurrentCopy(options, remote);
	if (tool.kind === 'recover') {
		const path = await writeRecoveryCopy(app, tool.path, content, check);
		check();
		const panel = new ReportModal(app, 'Saved a local Drive copy', [tool.path, path]);
		panel.actions.set('Open copy', () => { void openCopy(app, path); });
		panel.actions.set('Compare with original', () => { void openCopy(app, path, tool.path); });
		panel.openUntil(unload);
		return;
	}
	check();
	new ReportModal(app, 'Current Drive version', [tool.path, remote.modifiedTime], undefined, new TextDecoder().decode(content)).openUntil(unload);
	return;
}

async function showActions(plugin: GDriveVaultSyncPlugin, path: string) {
	const lines = [path];
	const panel = new ReportModal(plugin.app, 'Drive actions', lines);
	if (!plugin.auth.hasCredentials()) {
		panel.actions.set('Connect Google Drive', () => plugin.openSetup());
		return panel.openUntil(plugin.unloadSignal);
	}
	const state = await plugin.store.load().catch(() => null);
	if (!plugin.auth.hasCredentials()) return;
	const { settings } = plugin;
	const vaultName = plugin.app.vault.getName();
	const bound = state && matchesTarget(state, {
		accountId: state.target?.accountId ?? '', vaultName, clientId: settings.clientId, scope: settings.oauthScope,
		folderName: settings.remoteFolderName.trim() || vaultName,
	});
	if (!bound || state.pendingMerge) {
		panel.actions.set('Review vault setup', () => { void plugin.triggerSync({ manual: true, preview: true }); });
		if (!bound) return panel.openUntil(plugin.unloadSignal);
	}
	lines.push('Retrieve the current accessible Drive version.');
	const paused = settings.pausedPaths.includes(path);
	if (!paused && !state.pendingMerge) panel.actions.set('Sync this file with Drive', () => {
		void plugin.triggerSync({ manual: true, onlyFile: path });
	});
	const run = (kind: 'view' | 'recover' | 'open') => {
		void plugin.triggerSync({ manual: true, tool: { kind, path } });
	};
	panel.actions.set('View Drive version', () => run('view'));
	panel.actions.set('Save Drive copy', () => run('recover'));
	panel.actions.set('Open in Google Drive', () => run('open'));
	if (!state.pendingMerge) panel.actions.set(paused ? 'Resume Drive sync for this path' : 'Pause Drive sync for this path',
		() => { void plugin.togglePaused(path); });
	panel.openUntil(plugin.unloadSignal);
}

export function registerTools(plugin: GDriveVaultSyncPlugin) {
	plugin.addCommand({
		id: 'preview-sync', name: 'Preview sync',
		callback: () => { void plugin.triggerSync({ manual: true, preview: true }); },
	});
	plugin.addCommand({
		id: 'check-sync-health', name: 'Quick check',
		callback: () => { void plugin.triggerSync({ manual: true, tool: { kind: 'health', mode: 'quick' } }); },
	});
	plugin.addCommand({
		id: 'deep-verify-sync', name: 'Deep verification (read all included files)',
		callback: () => { void plugin.triggerSync({ manual: true, tool: { kind: 'health', mode: 'deep' } }); },
	});
	plugin.registerEvent(plugin.app.workspace.on('file-menu', (menu: Menu, file) => {
		if (!(file instanceof TFile)) return;
		const path = normalizeVaultPath(file.path);
		const { settings, app, manifest } = plugin;
		if (!syncFilter(app.vault.configDir, manifest.id, { ...settings, pausedPaths: [] })(path, 'file')) return;
		menu.addItem(item => item.setSection('gdrive-sync').setTitle('Drive actions').setIcon('cloud')
			.onClick(() => { void showActions(plugin, path); }));
	}));
}
