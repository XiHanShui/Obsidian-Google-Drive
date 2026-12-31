import { Modal, Notice, TFile, type App, type Menu } from 'obsidian';
import type GDriveVaultSyncPlugin from '../main';
import { checkHealth } from '../sync/health';
import type { SyncExecutorOptions } from '../sync/prepare';
import { cloudFile, readCopy, saveRecoveryCopy } from '../sync/recovery';
import { normalizeVaultPath, RECOVERY_DIR, syncFilter } from '../utils/path';
import { folderLink } from './review-modal';

export type Tool = { kind: 'health' } | { kind: 'view' | 'recover' | 'open'; path: string };

class ReportModal extends Modal {
	constructor(app: App, private heading: string, private lines: string[], private root?: string, private text?: string) {
		super(app);
	}
	onOpen() {
		this.setTitle(this.heading);
		for (const text of this.lines) this.contentEl.createEl('p', { text });
		if (this.root) folderLink(this.contentEl, this.root);
		if (this.text !== undefined)
			this.contentEl.createEl('pre', { cls: 'gdrive-modal-list gdrive-note', text: this.text });
	}
}

export async function showTool(options: SyncExecutorOptions, tool: Tool) {
	const { app, drive, signal } = options;
	const check = () => signal?.throwIfAborted();
	if (tool.kind === 'health') {
		try {
			const { messages, root } = await checkHealth(options);
			check();
			new ReportModal(app, 'Sync health', messages, root).open();
		} catch (error) {
			check();
			new ReportModal(app, 'Check incomplete', [
				error instanceof Error ? error.message : 'Unable to verify the sync target.',
				'Check the account, folder and access before resetting anything. No sync was performed.',
			]).open();
		}
		return;
	}
	const remote = await cloudFile(options, tool.path);
	if (tool.kind === 'recover') {
		const path = await saveRecoveryCopy(app, drive, remote, check);
		check();
		new Notice('Saved a local copy in ' + path, 8000);
		return;
	}
	const url = 'https://drive.google.com/open?id=' + encodeURIComponent(remote.id);
	if (tool.kind === 'open' || remote.size > 1024 * 1024 || !/\.(md|txt|canvas|json|css|csv)$/i.test(tool.path)) {
		window.open(url, '_blank', 'noopener,noreferrer');
		return;
	}
	const content = await readCopy(drive, remote);
	check();
	new ReportModal(app, 'Drive version', [tool.path, remote.modifiedTime], undefined, new TextDecoder().decode(content)).open();
}

export function registerTools(plugin: GDriveVaultSyncPlugin) {
	plugin.addCommand({
		id: 'preview-sync', name: 'Preview sync',
		callback: () => { void plugin.triggerSync({ manual: true, preview: true }); },
	});
	plugin.addCommand({
		id: 'check-sync-health', name: 'Check sync health',
		callback: () => { void plugin.triggerSync({ manual: true, tool: { kind: 'health' } }); },
	});
	plugin.registerEvent(plugin.app.workspace.on('file-menu', (menu: Menu, file) => {
		if (!(file instanceof TFile)) return;
		const path = normalizeVaultPath(file.path);
		const { settings, app, manifest } = plugin;
		if (!syncFilter(app.vault.configDir, manifest.id, { ...settings, pausedPaths: [] })(path, 'file')) return;
		const paused = settings.pausedPaths.includes(path);
		const item = (label: string, icon: string, action: () => void) =>
			menu.addItem(i => i.setSection('gdrive-sync').setTitle(label).setIcon(icon).onClick(action));
		if (!paused) item('Sync this file with Drive', 'refresh-cw', () => {
			void plugin.triggerSync({ manual: true, onlyFile: path });
		});
		const run = (kind: 'view' | 'recover' | 'open') => {
			void plugin.triggerSync({ manual: true, tool: { kind, path } });
		};
		item('View Drive version', 'eye', () => run('view'));
		item('Save Drive copy in ' + RECOVERY_DIR, 'download', () => run('recover'));
		item('Open in Google Drive', 'external-link', () => run('open'));
		item(paused ? 'Resume Drive sync for this path' : 'Pause Drive sync for this path', paused ? 'play' : 'pause',
			() => { void plugin.togglePaused(path); });
	}));
}
