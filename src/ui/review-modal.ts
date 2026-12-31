import { Modal, Setting, type App } from 'obsidian';
import type { Decision, ReviewData } from '../sync/prepare';
import type { PluginSettings, SyncAction, SyncPlan } from '../types';
import { affectedItems } from '../sync/effects';
import { RECOVERY_DIR } from '../utils/path';

export function folderLink(el: HTMLElement, root: string) {
	el.createEl('a', {
		text: 'Open folder in Google Drive',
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
			case 'conflict':
				if (action.receive) add('Save recovery copy', action.path + ' · Keep both originals. Save Drive version on this device → ' + action.copyPath);
				else if (action.copyId) add('Keep both', action.path + ' · Keep local and update Drive. Already saved on both sides → ' + action.copyPath);
				else if (action.copyPath) add('Keep both', action.path + ' · Keep local and update Drive. ' +
					(action.reuse ? 'Reuse ' + action.reuse : 'Save Drive version') + ' on both sides → ' + action.copyPath);
				else add('Configuration conflict · No overwrite', action.path);
				break;
			case 'remoteCreateFolder': add('Create folder on Drive', action.path); break;
			case 'localCreateFolder': add('Create local folder', action.path); break;
		}
	}
	return groups;
}

function showEffects(el: HTMLElement, plan: SyncPlan) {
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
			details.ontoggle = () => {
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
						button.onclick = () => { button.remove(); more(); };
					}
				};
				more();
			};
		}
	} else el.createEl('p', { text: 'No file changes.' });
}

function scheduleNotice(settings: PluginSettings, deletions: number) {
	const triggers: string[] = [];
	if (settings.autoSync) triggers.push(Math.max(3, settings.autoSyncDelaySec) + ' seconds after edits');
	if (settings.syncOnFocus) triggers.push('on window focus');
	if (settings.pollIntervalMin > 0) {
		const minutes = Math.max(1, settings.pollIntervalMin);
		triggers.push('every ' + minutes + (minutes === 1 ? ' minute' : ' minutes'));
	}
	if (settings.syncOnStartup) triggers.push('on startup');
	if (!triggers.length) return 'Automatic sync is off.';
	return 'Automatic sync can run ' + triggers.join(', ') + '.' +
		(settings.autoSync ? ' Overdue edits can sync as soon as you close.' : '') +
		(deletions ? ' A later sync may apply deletions.' : '');
}

class ReviewModal extends Modal {
	constructor(app: App, private data: ReviewData, private settings: PluginSettings, private done: (d: Decision) => void) {
		super(app);
	}

	onOpen() {
		const { contentEl: el, data } = this;
		const { plan, initial, root, pendingMerge } = data;
		this.setTitle(initial ? 'Set up this vault' : 'Preview sync');
		const note = (text: string) => el.createEl('p', { text });
		if (data.resumePath) note('Resume on this device · ' + data.resumePath + '. Review all vault changes below. Closing keeps this path paused.');
		if (data.missingBaseline) note('No shared version is available. Check the proposed original and any conflict copy before confirming.');
		if (data.changed) note('Changes detected during review. Check the updated plan before continuing.');
		note(data.folderName + ' · ' + data.remoteCount + ' visible Drive items');
		if (root) folderLink(el, root);
		else note('No matching folder is visible. To connect another device, cancel and check the account and folder name.');
		note('Arrows count file transfers. Drive may use several API requests per transfer.');
		if (data.receivePlan) {
			const { summary, actions } = data.receivePlan;
			const matches = actions.filter(a => a.kind === 'converge').length;
			const size = actions.reduce((sum, a) => sum + (a.kind === 'download' || a.kind === 'conflict' ? a.remote.size : 0), 0);
			note('Receive only · ↑ 0  ↓ ' + summary.downloads + ' (' + Math.ceil(size / 1024) + ' KiB) · ' +
				affectedItems(data.receivePlan) + ' affected items · ' + matches + ' identical · ' + summary.skipped + ' skipped');
			note('No Drive writes or deletions. Conflicting Drive copies go to “' + RECOVERY_DIR + '”. Automatic sync waits for your approval.');
			showEffects(el, data.receivePlan);
		}
		if (pendingMerge) note('Automatic sync is paused. Enable two-way sync to apply these changes and resume your configured schedule.');
		const { summary } = plan;
		note('Two-way sync · ↑ ' + summary.uploads + '  ↓ ' + summary.downloads + '  · ' +
			affectedItems(plan) + ' affected items · ' + summary.moves + ' moves · ' + summary.conflicts + ' conflicts · ' +
			(summary.localDeletes + summary.remoteDeletes) + ' deletions');
		showEffects(el, plan);
		note('Closing this preview applies no changes.');
		if (!initial && !pendingMerge) note(scheduleNotice(this.settings, summary.localDeletes + summary.remoteDeletes));
		const choose = (decision: Decision) => { this.done(decision); this.close(); };
		const buttons = new Setting(el).addButton(b => b.setButtonText(initial ? 'Cancel' : 'Close preview').onClick(() => choose(false)));
		if (initial && root) buttons.addButton(b => b.setButtonText('Receive only').setCta().onClick(() => choose('receive')));
		const label = data.resumePath ? 'Resume and sync' : !root ? 'Create folder and sync' : pendingMerge ? 'Enable two-way sync' : initial ? 'Merge both sides' : 'Sync now';
		buttons.addButton(b => {
			b.setButtonText(label).onClick(() => choose(root ? 'sync' : 'create'));
			if (summary.localDeletes + summary.remoteDeletes) b.setClass('mod-warning');
			else if (!initial || !root) b.setCta();
		});
	}

	onClose() { this.done(false); }
}

export function reviewSync(app: App, data: ReviewData, signal: AbortSignal, settings: PluginSettings): Promise<Decision> {
	return new Promise(resolve => {
		const close = () => modal.close();
		const modal = new ReviewModal(app, data, settings, decision => {
			signal.removeEventListener('abort', close);
			resolve(decision);
		});
		signal.addEventListener('abort', close, { once: true });
		modal.open();
	});
}
