import { Modal, Setting, type App } from 'obsidian';
import type { Decision, ReviewData } from '../sync/prepare';
import type { SyncPlan } from '../types';
import { RECOVERY_DIR } from '../utils/path';

export function folderLink(el: HTMLElement, root: string) {
	el.createEl('a', {
		text: 'Open folder in Google Drive',
		href: 'https://drive.google.com/drive/folders/' + encodeURIComponent(root),
		attr: { target: '_blank', rel: 'noopener noreferrer' },
	});
}

export function previewGroups(plan: SyncPlan) {
	const groups = new Map<string, string[]>();
	const add = (label: string, path: string) => {
		if (!groups.has(label)) groups.set(label, []);
		groups.get(label)!.push(path);
	};
	for (const path of plan.deletePreview.local) add('Trash on this device', path);
	for (const path of plan.deletePreview.remote) add('Trash on Drive', path);
	for (const action of plan.actions) {
		if ('fromPath' in action) {
			const drive = action.kind === 'remoteMove' || (action.kind === 'renameFolder' && action.onDrive);
			add(drive ? 'Move on Drive' : 'Move on this device', action.fromPath + ' → ' + action.toPath);
			continue;
		}
		switch (action.kind) {
			case 'uploadCreate': add('Upload new', action.path); break;
			case 'uploadUpdate': add('Update on Drive', action.path); break;
			case 'download': add('Download', action.path); break;
			case 'conflict': add(action.local.isConfig ? 'Configuration conflict' : 'Keep both', action.path); break;
			case 'remoteCreateFolder': add('Create folder on Drive', action.path); break;
			case 'localCreateFolder': add('Create local folder', action.path); break;
		}
	}
	return groups;
}

class ReviewModal extends Modal {
	constructor(app: App, private data: ReviewData, private done: (d: Decision) => void) {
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
		if (initial && root) {
			const matches = plan.actions.filter(a => a.kind === 'converge').length;
			const downloads = plan.summary.downloads + plan.summary.conflicts;
			const size = plan.actions.reduce((sum, action) =>
				sum + (action.kind === 'download' || action.kind === 'conflict' ? action.remote.size : 0), 0);
			note('Receive only · ' + downloads + ' files (' + Math.ceil(size / 1024) + ' KiB) · ' +
				matches + ' identical · ' + plan.summary.uploads + ' local files skipped');
			note('No uploads or deletions. Conflicting Drive copies go to “' + RECOVERY_DIR + '”. Automatic sync waits for your approval.');
		}
		if (pendingMerge) note('Automatic sync is paused. Enable two-way sync to apply these changes and resume your configured schedule.');
		const { summary } = plan;
		note('Two-way sync · ↑ ' + summary.uploads + '  ↓ ' + summary.downloads + '  · ' +
			summary.moves + ' moves · ' + summary.conflicts + ' conflicts · ' +
			(summary.localDeletes + summary.remoteDeletes) + ' deletions');
		if (summary.conflicts) note('Two-way sync keeps the local original and saves the Drive version beside it. Configuration conflicts need manual review.');
		const groups = previewGroups(plan);
		if (groups.size) {
			const list = el.createDiv({ cls: 'gdrive-modal-list' });
			for (const [label, paths] of groups) {
				const details = list.createEl('details');
				details.createEl('summary', { text: label + ' · ' + paths.length });
				details.ontoggle = () => {
					if (!details.open || details.querySelector('ul')) return;
					const ul = details.createEl('ul');
					let start = 0;
					const more = () => {
						for (const text of paths.slice(start, start + 100)) ul.createEl('li', { text });
						start += 100;
						if (start < paths.length) {
							const button = details.createEl('button', { text: 'Show more' });
							button.onclick = () => { button.remove(); more(); };
						}
					};
					more();
				};
			}
		} else note('No file changes.');
		const choose = (decision: Decision) => { this.done(decision); this.close(); };
		const buttons = new Setting(el).addButton(b => b.setButtonText('Cancel').onClick(() => choose(false)));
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

export function reviewSync(app: App, data: ReviewData, signal: AbortSignal): Promise<Decision> {
	return new Promise(resolve => {
		const close = () => modal.close();
		const modal = new ReviewModal(app, data, decision => {
			signal.removeEventListener('abort', close);
			resolve(decision);
		});
		signal.addEventListener('abort', close, { once: true });
		modal.open();
	});
}
