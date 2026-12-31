import { type ConfigChoices, preference, resolveConfig } from '../sync/config-conflicts';
import type GDriveVaultSyncPlugin from '../main';
import { pauseChoices, pauseLabel } from './pause-modal';
import { Modal, Notice, Setting, TFile } from 'obsidian';
import type { Decision, ReviewData } from '../sync/approval';
import type { PluginSettings, SyncAction, SyncPlan } from '../types';
import { affectedItems, conflictEffect } from '../sync/effects';
import { RECOVERY_DIR } from '../utils/path';

export function folderLink(el: HTMLElement, root: string, text = 'Open folder in Google Drive') {
	el.createEl('a', {
		text,
		href: 'https://drive.google.com/drive/folders/' + encodeURIComponent(root),
		attr: { target: '_blank', rel: 'noopener noreferrer' },
	});
}

function itemCounts(paths: string[], rootFolders = 0) {
	const dirs = paths.filter(path => path.endsWith('/')).length;
	const files = paths.length - dirs;
	const folders = dirs + rootFolders;
	return files + (files === 1 ? ' file, ' : ' files, ') + folders + (folders === 1 ? ' folder' : ' folders');
}

export function previewGroups(plan: SyncPlan) {
	const groups = new Map<string | Extract<SyncAction, { kind: 'renameFolder' }>, string[]>();
	const add = (label: string, path: string) => {
		if (!groups.has(label)) groups.set(label, []);
		groups.get(label)!.push(path);
	};
	const { local, remote } = plan.deletePreview;
	if (local.length) groups.set('Trash on this device', local);
	if (remote.length) groups.set('Trash on Drive', remote);
	for (const action of plan.actions) {
		if (action.kind === 'renameFolder') {
			groups.set(action, action.descendants);
			continue;
		}
		if ('fromPath' in action) {
			const drive = action.kind === 'remoteMove';
			add(drive ? 'Move on Drive' : 'Move on this device', action.fromPath + ' → ' + action.toPath);
			continue;
		}
		switch (action.kind) {
			case 'uploadCreate': add('Upload new to Drive', action.path); break;
			case 'uploadUpdate': add('Update on Drive', action.path); break;
			case 'download': add(action.local ? 'Replace on this device' : 'Download new to this device', action.path); break;
			case 'conflict': {
				const { mode } = conflictEffect(action);
				if (mode === 'receive') add('Save recovery copy', action.path + ' · Keep both originals. Save Drive version on this device → ' + action.copyPath);
				else if (mode === 'saved') add('Keep both', action.path + ' · Keep local and update Drive. Already saved on both sides → ' + action.copyPath);
				else if (mode === 'move') add('Keep both', action.path +
					' · Keep local and update Drive. Move recovery copy and upload it · ' + action.reuse + ' → ' + action.copyPath);
				else if (mode === 'copy') add('Keep both', action.path + ' · Keep local and update Drive. ' +
					(action.reuse ? 'Reuse ' + action.reuse : 'Save Drive version') + ' on both sides → ' + action.copyPath);
				else add('Configuration conflict · No overwrite', action.path);
				break;
			}
			case 'remoteCreateFolder': add('Create folder on Drive', action.path); break;
			case 'localCreateFolder': add('Create local folder', action.path); break;
		}
	}
	return groups;
}

function showEffects(el: HTMLElement, plan: SyncPlan, signal: AbortSignal) {
	const groups = previewGroups(plan);
	if (groups.size) {
		const list = el.createDiv({ cls: 'gdrive-modal-list' });
		for (const [label, paths] of groups) {
			const details = list.createEl('details');
			let title: string;
			if (typeof label === 'string') {
				const trash = paths === plan.deletePreview.local || paths === plan.deletePreview.remote;
				title = label + ' · ' + (trash ? itemCounts(paths) : paths.length);
			} else {
				title = (label.onDrive ? 'Move on Drive' : 'Move on this device') + ' · ' +
					label.fromPath + '/ → ' + label.toPath + '/ · ' + itemCounts(paths, 1);
			}
			details.createEl('summary', { text: title });
			details.addEventListener('toggle', () => {
				if (!details.open || details.querySelector('ul')) return;
				const ul = details.createEl('ul');
				let start = 0;
				const more = () => {
					for (const path of paths.slice(start, start + 100)) {
						const text = typeof label === 'string' ? path : path + ' → ' + label.toPath + path.slice(label.fromPath.length);
						ul.createEl('li', { text });
					}
					start += 100;
					if (start < paths.length) {
						const button = details.createEl('button', { text: 'Show more' });
						button.addEventListener('click', () => { button.remove(); more(); }, { once: true, signal });
					}
				};
				more();
			}, { signal });
		}
	} else el.createEl('p', { text: 'No file changes.' });
}

export function triggerLabels(settings: PluginSettings, zh: boolean) {
	const triggers: string[] = [];
	if (settings.autoSync) {
		const delay = Math.max(3, settings.autoSyncDelaySec);
		triggers.push(zh ? `编辑后 ${delay} 秒` : delay + ' seconds after edits');
	}
	if (settings.syncOnFocus) triggers.push(zh ? '切回窗口' : 'on window focus');
	if (settings.pollIntervalMin > 0) {
		const minutes = Math.max(1, settings.pollIntervalMin);
		triggers.push(zh ? `每 ${minutes} 分钟` : 'every ' + minutes + (minutes === 1 ? ' minute' : ' minutes'));
	}
	if (settings.syncOnStartup) triggers.push(zh ? '启动时' : 'on startup');
	return triggers;
}

export function scheduleSummary(settings: PluginSettings, previewDeletions?: number) {
	const triggers = triggerLabels(settings, false);
	if (!triggers.length) return 'Automatic sync is off.';
	const summary = 'Automatic sync can run ' + triggers.join(', ') + '.';
	if (previewDeletions === undefined) return summary;
	return summary +
		(settings.autoSync ? ' Overdue edits can sync as soon as you close.' : '') +
		(previewDeletions ? ' A later sync may apply deletions.' : '');
}

class ReviewModal extends Modal {
	private choices: ConfigChoices = new Map();
	private closed = false;
	private effects = new AbortController();

	private clear() {
		this.effects.abort();
		this.effects = new AbortController();
		this.contentEl.empty();
	}

	private async compare(path: string, back: () => void) {
		const el = this.contentEl;
		this.clear();
		this.setTitle(preference(path));
		const status = el.createEl('p', { text: 'Reading both versions…' });
		try {
			const versions = await this.data.compareConfig(path);
			if (this.closed) return;
			status.setText('Choose which version to keep. Nothing changes until you confirm the sync.');
			el.createEl('h4', { text: 'This device' });
			el.createEl('pre', { text: versions.local });
			el.createEl('h4', { text: 'Drive' });
			el.createEl('pre', { text: versions.drive });
			el.createEl('p', { text: 'Use this device to replace the cloud original. Use the cloud version to replace this device’s file. No backup copy will be created.' });
			new Setting(el)
				.addButton(b => b.setButtonText('Use this device').onClick(() => { this.choices.set(path, 'local'); back(); }))
				.addButton(b => b.setButtonText('Use cloud version').onClick(() => { this.choices.set(path, 'drive'); back(); }));
		} catch {
			if (this.closed) return;
			status.setText('Cannot verify both versions. Close and preview again to check for changes.');
		}
		new Setting(el).addButton(b => b.setButtonText('Leave unresolved').onClick(() => { this.choices.delete(path); back(); }));
	}

	constructor(private plugin: GDriveVaultSyncPlugin, private data: ReviewData, private settings: PluginSettings,
		private resumeAutomatic: boolean, private done: (d: Decision) => void) {
		super(plugin.app);
	}

	onOpen() {
		this.render();
	}

	private render(mode?: 'receive' | 'sync' | 'copies') {
		const { contentEl: el, data } = this;
		this.clear();
		const { initial, root, pendingMerge } = data;
		const plan = resolveConfig(data.plan, this.choices);
		const choose = (decision: Decision) => { this.done(decision); this.close(); };
		this.setTitle(initial ? 'Set up this vault' : 'Preview sync');
		const note = (text: string) => el.createEl('p', { text });
		if (data.resumePath) note('Resume on this device · ' + data.resumePath + '. Review all vault changes below. Closing keeps this path paused.');
		if (data.missingBaseline) note('No shared version is available. Check the proposed original and any conflict copy before confirming.');
		if (data.changed) note('Changes detected during review. Check the updated plan before continuing.');
		if (initial) note(`Local vault: ${data.vaultName} · Google account ID: ${data.accountId}`);
		if (root) {
			note(`Drive folder: ${data.folderName} · ${data.remoteCount} visible Drive items`);
			folderLink(el, root);
			if (initial && !data.remoteCount) note('Existing folder with no visible items. Check your access before continuing.');
		} else note(`No matching folder is visible for “${data.folderName}”. If you expected one, cancel and check the account, access and folder name.`);
		if (initial) {
			const count = (kind: string) => data.plan.actions.filter(a => a.kind === kind).length;
			note(`Files: ${count('converge')} identical · ${count('download')} missing locally · ${count('uploadCreate')} local-only · ${count('conflict')} conflicting`);
			if (root && !mode) {
				note('Choose a mode to review its changes before syncing.');
				new Setting(el)
					.addButton(b => b.setButtonText('Cancel').onClick(() => choose(false)))
					.addButton(b => b.setButtonText('Receive only').setCta().onClick(() => this.render('receive')))
					.addButton(b => b.setButtonText('Merge both sides').onClick(() => this.render('sync')));
				return;
			}
		}
		if (pendingMerge && !mode && data.receivePlan) {
			const { downloads, folderCreates } = data.receivePlan.summary;
			note(`Receive only · ${downloads} downloads remaining · ${folderCreates} folders to create`);
			note('Automatic sync stays paused. Retry missing downloads without uploading drafts or applying deletions.');
			new Setting(el)
				.addButton(b => b.setButtonText('Close preview').onClick(() => choose(false)))
				.addButton(b => b.setButtonText('Retry downloads').setCta().onClick(() => this.render('receive')));
			new Setting(el)
				.addButton(b => b.setButtonText('View recovery copies').onClick(() => this.render('copies')))
				.addButton(b => b.setButtonText('Review two-way sync').onClick(() => this.render('sync')));
			return;
		}
		const buttons = () => {
			const row = new Setting(el).addButton(b => b.setButtonText(initial ? 'Cancel' : 'Close preview').onClick(() => choose(false)));
			if (!initial && !this.settings.automaticPause) {
				row.addButton(b => b.setButtonText('Pause automatic sync').onClick(() => {
					this.clear();
					this.setTitle('Pause automatic sync');
					pauseChoices(el, minutes => {
						void this.plugin.pauseAutomatic(minutes, true);
						choose(false);
					});
					new Setting(el).addButton(back => back.setButtonText('Back').onClick(() => this.render(mode)));
				}));
			}
			if (mode) row.addButton(b => b.setButtonText('Back').onClick(() => this.render()));
			return row;
		};
		if (mode === 'copies') {
			const files = this.app.vault.getFolderByPath(RECOVERY_DIR)?.children.filter(f => f instanceof TFile) ?? [];
			note(files.length ? 'Local recovery copies. Opening one closes this preview and keeps automatic sync paused.'
				: 'No recovery copies on this device.');
			const list = el.createDiv({ cls: 'gdrive-modal-list' });
			for (const file of files) {
				new Setting(list).addButton(b => b.setButtonText(file.path).onClick(() => {
					choose(false);
					void this.app.workspace.getLeaf('tab').openFile(file).catch(() => new Notice('Could not open this copy.'));
				}));
			}
			buttons();
			return;
		}
		note('Arrows count file transfers. Drive may use several API requests per transfer.');
		if (mode === 'receive' && data.receivePlan) {
			const { summary, actions } = data.receivePlan;
			const size = actions.reduce((sum, a) => sum + (a.kind === 'download' || a.kind === 'conflict' ? a.remote.size : 0), 0);
			note('Receive only · ↑ 0  ↓ ' + summary.downloads + ' (' + Math.ceil(size / 1024) + ' KiB) · ' +
				affectedItems(data.receivePlan) + ' affected items · ' + summary.skipped + ' skipped');
			note('Keep local drafts and matching files. No Drive writes or deletions. Conflicting Drive copies go to “' + RECOVERY_DIR + '”. Automatic sync waits for your approval.');
			showEffects(el, data.receivePlan, this.effects.signal);
			buttons().addButton(b => b.setButtonText('Confirm downloads').setCta().onClick(() => choose('receive')));
			return;
		}
		if (initial) note(root ? 'Merge both sides uploads local-only files and downloads missing files. Review conflicts below.'
			: 'Create this folder on Drive and upload the included local files.');
		if (pendingMerge) {
			const localOnly = plan.actions.filter(a => a.kind === 'uploadCreate').length;
			note(`${localOnly} local-only files to upload. Enable two-way sync to apply these changes and release the receive-only hold.`);
		}
		const { summary } = plan;
		note('Two-way sync · ↑ ' + summary.uploads + '  ↓ ' + summary.downloads + '  · ' +
			affectedItems(plan) + ' affected items · ' + summary.moves + ' moves · ' + summary.conflicts + ' conflicts · ' +
			(summary.localDeletes + summary.remoteDeletes) + ' deletions');
		showEffects(el, plan, this.effects.signal);
		for (const action of data.plan.actions) {
			if (action.kind !== 'conflict' || !action.local.isConfig) continue;
			const { path } = action;
			const choice = this.choices.get(path);
			note(preference(path) + ' · ' + (choice === 'local' ? 'Replace on Drive' : choice === 'drive' ? 'Replace on this device' : 'Keep both unchanged'));
			new Setting(el).addButton(b => b.setButtonText('Compare versions').onClick(() => this.compare(path, () => this.render(mode))));
		}
		note('Closing this preview applies no changes.');
		if (this.settings.automaticPause) note(pauseLabel(this.settings.automaticPause) +
			(this.resumeAutomatic ? '. Closing keeps automatic sync paused.' : '. Syncing once keeps automatic sync paused.'));
		else if (!initial && !pendingMerge) note(scheduleSummary(this.settings, summary.localDeletes + summary.remoteDeletes));
		const label = this.resumeAutomatic ? 'Sync and resume' : data.resumePath ? 'Resume and sync' : !root ? 'Create folder and sync' : pendingMerge ? 'Enable two-way sync' : initial ? 'Confirm merge' : 'Sync now';
		buttons().addButton(b => {
			b.setButtonText(label).onClick(() => choose(!root ? 'create' : this.choices.size ? { config: this.choices } : 'sync'));
			if (summary.localDeletes + summary.remoteDeletes) b.setClass('mod-warning');
			else b.setCta();
		});
	}

	onClose() { this.closed = true; this.effects.abort(); this.contentEl.empty(); this.done(false); }
}

export function reviewSync(plugin: GDriveVaultSyncPlugin, data: ReviewData, signal: AbortSignal, settings: PluginSettings, resumeAutomatic = false): Promise<Decision> {
	return new Promise(resolve => {
		const close = () => modal.close();
		const modal = new ReviewModal(plugin, data, settings, resumeAutomatic, decision => {
			signal.removeEventListener('abort', close);
			resolve(decision);
		});
		signal.addEventListener('abort', close, { once: true });
		modal.open();
	});
}
