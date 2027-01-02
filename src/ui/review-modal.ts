import { tr, usesChinese } from './language';
import { type ConfigChoices, preference, resolveConfig } from '../sync/config-conflicts';
import type GDriveVaultSyncPlugin from '../main';
import { pauseChoices, pauseLabel } from './pause-modal';
import { Modal, Notice, Setting, TFile } from 'obsidian';
import type { Decision, ReviewData } from '../sync/approval';
import type { PluginSettings, SyncAction, SyncPlan } from '../types';
import { affectedItems, conflictEffect } from '../sync/effects';
import { RECOVERY_DIR } from '../utils/path';

export function folderLink(el: HTMLElement, root: string, text = tr('Open folder in Google Drive', '在 Google Drive 中打开文件夹')) {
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
	return files + (files === 1 ? tr(' file, ', ' 个文件，') : tr(' files, ', ' 个文件，')) + folders + (folders === 1 ? tr(' folder', ' 个文件夹') : tr(' folders', ' 个文件夹'));
}

export function previewGroups(plan: SyncPlan) {
	const groups = new Map<string | Extract<SyncAction, { kind: 'renameFolder' }>, string[]>();
	const add = (label: string, path: string) => {
		if (!groups.has(label)) groups.set(label, []);
		groups.get(label)!.push(path);
	};
	const { local, remote } = plan.deletePreview;
	if (local.length) groups.set(tr('Trash on this device', '移至本地回收站'), local);
	if (remote.length) groups.set(tr('Trash on Drive', '移至云端回收站'), remote);
	for (const action of plan.actions) {
		if (action.kind === 'renameFolder') {
			groups.set(action, action.descendants);
			continue;
		}
		if ('fromPath' in action) {
			const drive = action.kind === 'remoteMove';
			add(drive ? tr('Move on Drive', '在云端移动') : tr('Move on this device', '在本设备移动'), action.fromPath + ' → ' + action.toPath);
			continue;
		}
		switch (action.kind) {
			case 'uploadCreate': add(tr('Upload new to Drive', '上传新文件到云端'), action.path); break;
			case 'uploadUpdate': add(tr('Update on Drive', '更新云端文件'), action.path); break;
			case 'download': add(action.local ? tr('Replace on this device', '替换本地文件') : tr('Download new to this device', '下载新文件到本设备'), action.path); break;
			case 'conflict': {
				const { mode } = conflictEffect(action);
				if (mode === 'receive') add(tr('Save recovery copy', '保存恢复副本'), action.path + tr(' · Keep both originals. Save Drive version on this device → ', ' · 保留两份原件，将云端版本另存到本设备 → ') + action.copyPath);
				else if (mode === 'saved') add(tr('Keep both', '保留双方版本'), action.path + tr(' · Keep local and update Drive. Already saved on both sides → ', ' · 保留本地内容并更新云端。两端已有副本 → ') + action.copyPath);
				else if (mode === 'move') add(tr('Keep both', '保留双方版本'), action.path +
					tr(' · Keep local and update Drive. Move recovery copy and upload it · ', ' · 保留本地内容并更新云端，移动并上传恢复副本 · ') + action.reuse + ' → ' + action.copyPath);
				else if (mode === 'copy') add(tr('Keep both', '保留双方版本'), action.path + tr(' · Keep local and update Drive. ', ' · 保留本地内容并更新云端。') +
					(action.reuse ? tr('Reuse ', '复用 ') + action.reuse : tr('Save Drive version', '保存云端版本')) + tr(' on both sides → ', '到两端 → ') + action.copyPath);
				else add(tr('Configuration conflict · No overwrite', '配置冲突 · 不覆盖'), action.path);
				break;
			}
			case 'remoteCreateFolder': add(tr('Create folder on Drive', '在云端创建文件夹'), action.path); break;
			case 'localCreateFolder': add(tr('Create local folder', '在本地创建文件夹'), action.path); break;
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
				title = (label.onDrive ? tr('Move on Drive', '在云端移动') : tr('Move on this device', '在本设备移动')) + ' · ' +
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
						const button = details.createEl('button', { text: tr('Show more', '显示更多') });
						button.addEventListener('click', () => { button.remove(); more(); }, { once: true, signal });
					}
				};
				more();
			}, { signal });
		}
	} else el.createEl('p', { text: tr('No file changes.', '没有文件更改。') });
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
		if (settings.adaptivePolling) {
			triggers.push(zh ? `自适应轮询（25 秒–${minutes} 分钟）` : `adaptively every 25s–${minutes} min`);
		} else {
			triggers.push(zh ? `每 ${minutes} 分钟` : 'every ' + minutes + (minutes === 1 ? ' minute' : ' minutes'));
		}
	}
	if (settings.syncOnStartup) triggers.push(zh ? '启动时' : 'on startup');
	return triggers;
}

export function scheduleSummary(settings: PluginSettings, previewDeletions?: number) {
	const zh = usesChinese();
	const triggers = triggerLabels(settings, zh);
	if (!triggers.length) return tr('Automatic sync is off.', '自动同步已关闭。');
	const summary = zh
		? '自动同步触发条件为' + triggers.join('、') + '。'
		: 'Automatic sync can run ' + triggers.join(', ') + '.';
	if (previewDeletions === undefined) return summary;
	return summary +
		(settings.autoSync ? tr(' Overdue edits can sync as soon as you close.', ' 关闭后可能立即同步到期的编辑。') : '') +
		(previewDeletions ? tr(' A later sync may apply deletions.', ' 下次同步可能执行删除。') : '');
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
		const status = el.createEl('p', { text: tr('Reading both versions…', '正在读取两个版本…') });
		try {
			const versions = await this.data.compareConfig(path);
			if (this.closed) return;
			status.setText(tr('Choose which version to keep. Nothing changes until you confirm the sync.', '请选择要保留的版本。确认同步前不会应用更改。'));
			el.createEl('h4', { text: tr('This device', '本设备') });
			el.createEl('pre', { text: versions.local });
			el.createEl('h4', { text: tr('Drive', '云端') });
			el.createEl('pre', { text: versions.drive });
			el.createEl('p', { text: tr('Use this device to replace the cloud original. Use the cloud version to replace this device’s file. No backup copy will be created.', '选择本设备将替换云端原件，选择云端将替换本设备的文件。不会创建备份。') });
			new Setting(el)
				.addButton(b => b.setButtonText(tr('Use this device', '使用本设备版本')).onClick(() => { this.choices.set(path, 'local'); back(); }))
				.addButton(b => b.setButtonText(tr('Use cloud version', '使用云端版本')).onClick(() => { this.choices.set(path, 'drive'); back(); }));
		} catch {
			if (this.closed) return;
			status.setText(tr('Cannot verify both versions. Close and preview again to check for changes.', '无法核实两个版本。请关闭并重新预览。'));
		}
		new Setting(el).addButton(b => b.setButtonText(tr('Leave unresolved', '暂不处理')).onClick(() => { this.choices.delete(path); back(); }));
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
		this.setTitle(initial ? tr('Set up this vault', '设置此笔记库') : tr('Preview sync', '预览同步'));
		const note = (text: string) => el.createEl('p', { text });
		if (data.resumePath) note(tr('Resume on this device · ', '在本设备恢复 · ') + data.resumePath + tr('. Review all vault changes below. Closing keeps this path paused.', '。请核对全库更改，关闭后此路径仍暂停。'));
		if (data.missingBaseline) note(tr('No shared version is available. Check the proposed original and any conflict copy before confirming.', '没有可用的共同版本。确认前请核对原件及冲突副本。'));
		if (data.changed) note(tr('Changes detected during review. Check the updated plan before continuing.', '预览期间发生了更改。请核对更新后的计划。'));
		if (initial) note(tr(`Local vault: ${data.vaultName} · Google account ID: ${data.accountId}`, `本地库 · ${data.vaultName} · Google 账号 ID · ${data.accountId}`));
		if (root) {
			note(tr(`Drive folder: ${data.folderName} · ${data.remoteCount} visible Drive items`, `云端文件夹 · ${data.folderName} · 可见 ${data.remoteCount} 项`));
			folderLink(el, root);
			if (initial && !data.remoteCount) note(tr('Existing folder with no visible items. Check your access before continuing.', '已有文件夹内没有可见内容。请先检查权限。'));
		} else note(tr(`No matching folder is visible for “${data.folderName}”. If you expected one, cancel and check the account, access and folder name.`, `未找到“${data.folderName}”。若文件夹已存在，请取消并检查账号、权限和文件夹名称。`));
		if (initial) {
			const count = (kind: string) => data.plan.actions.filter(a => a.kind === kind).length;
			note(tr(`Files: ${count('converge')} identical · ${count('download')} missing locally · ${count('uploadCreate')} local-only · ${count('conflict')} conflicting`, `相同 ${count('converge')} 项 · 本地缺少 ${count('download')} 项 · 本地独有 ${count('uploadCreate')} 项 · 冲突 ${count('conflict')} 项`));
			if (root && !mode) {
				note(tr('Choose a mode to review its changes before syncing.', '请选择同步方式，预览即将发生的更改。'));
				new Setting(el)
					.addButton(b => b.setButtonText(tr('Cancel', '取消')).onClick(() => choose(false)))
					.addButton(b => b.setButtonText(tr('Receive only', '仅接收')).setCta().onClick(() => this.render('receive')))
					.addButton(b => b.setButtonText(tr('Merge both sides', '双向合并')).onClick(() => this.render('sync')));
				return;
			}
		}
		if (pendingMerge && !mode && data.receivePlan) {
			const { downloads, folderCreates } = data.receivePlan.summary;
			note(tr(`Receive only · ${downloads} downloads remaining · ${folderCreates} folders to create`, `仅接收 · 还需下载 ${downloads} 项，新建 ${folderCreates} 个文件夹`));
			note(tr('Automatic sync stays paused. Retry missing downloads without uploading drafts or applying deletions.', '自动同步继续暂停。仅补齐下载，不上传草稿或执行删除。'));
			new Setting(el)
				.addButton(b => b.setButtonText(tr('Close preview', '关闭预览')).onClick(() => choose(false)))
				.addButton(b => b.setButtonText(tr('Retry downloads', '重试下载')).setCta().onClick(() => this.render('receive')));
			new Setting(el)
				.addButton(b => b.setButtonText(tr('View recovery copies', '查看恢复副本')).onClick(() => this.render('copies')))
				.addButton(b => b.setButtonText(tr('Review two-way sync', '检查双向同步')).onClick(() => this.render('sync')));
			return;
		}
		const buttons = () => {
			const row = new Setting(el).addButton(b => b.setButtonText(initial ? tr('Cancel', '取消') : tr('Close preview', '关闭预览')).onClick(() => choose(false)));
			if (!initial && !this.settings.automaticPause) {
				row.addButton(b => b.setButtonText(tr('Pause automatic sync', '暂停自动同步')).onClick(() => {
					this.clear();
					this.setTitle(tr('Pause automatic sync', '暂停自动同步'));
					pauseChoices(el, minutes => {
						void this.plugin.pauseAutomatic(minutes, true);
						choose(false);
					});
					new Setting(el).addButton(back => back.setButtonText(tr('Back', '返回')).onClick(() => this.render(mode)));
				}));
			}
			if (mode) row.addButton(b => b.setButtonText(tr('Back', '返回')).onClick(() => this.render()));
			return row;
		};
		if (mode === 'copies') {
			const files = this.app.vault.getFolderByPath(RECOVERY_DIR)?.children.filter(f => f instanceof TFile) ?? [];
			note(files.length ? tr('Local recovery copies. Opening one closes this preview and keeps automatic sync paused.', '打开本地恢复副本将关闭预览，自动同步继续暂停。')
				: tr('No recovery copies on this device.', '本设备没有恢复副本。'));
			const list = el.createDiv({ cls: 'gdrive-modal-list' });
			for (const file of files) {
				new Setting(list).addButton(b => b.setButtonText(file.path).onClick(() => {
					choose(false);
					void this.app.workspace.getLeaf('tab').openFile(file).catch(() => new Notice(tr('Could not open this copy.', '无法打开此副本。')));
				}));
			}
			buttons();
			return;
		}
		note(tr('Arrows count file transfers. Drive may use several API requests per transfer.', '箭头表示传输文件数。每个文件可能需要多次云端请求。'));
		if (mode === 'receive' && data.receivePlan) {
			const { summary, actions } = data.receivePlan;
			const size = actions.reduce((sum, a) => sum + (a.kind === 'download' || a.kind === 'conflict' ? a.remote.size : 0), 0);
			note(tr('Receive only · ↑ 0  ↓ ', '仅接收 · 下载 ') + summary.downloads + ' (' + Math.ceil(size / 1024) + tr(' KiB) · ', ' KiB） · ') +
				affectedItems(data.receivePlan) + tr(' affected items · ', ' 项受影响 · ') + summary.skipped + tr(' skipped', ' 项跳过'));
			note(tr('Keep local drafts and matching files. No Drive writes or deletions. Conflicting Drive copies go to “', '保留本地草稿及相同文件，不写入云端或执行删除。冲突的云端版本将保存至“') + RECOVERY_DIR + tr('”. Automatic sync waits for your approval.', '”。自动同步等待你确认。'));
			showEffects(el, data.receivePlan, this.effects.signal);
			buttons().addButton(b => b.setButtonText(tr('Confirm downloads', '确认下载')).setCta().onClick(() => choose('receive')));
			return;
		}
		if (initial) note(root ? tr('Merge both sides uploads local-only files and downloads missing files. Review conflicts below.', '双向合并会上传本地独有的文件，并下载本地缺失的文件。请检查以下冲突。')
			: tr('Create this folder on Drive and upload the included local files.', '在云端创建此文件夹，并上传同步范围内的本地文件。'));
		if (pendingMerge) {
			const localOnly = plan.actions.filter(a => a.kind === 'uploadCreate').length;
			note(tr(`${localOnly} local-only files to upload. Enable two-way sync to apply these changes and release the receive-only hold.`, `本地有 ${localOnly} 个文件待上传。启用双向同步后将应用这些更改并结束仅接收模式。`));
		}
		const { summary } = plan;
		note(tr('Two-way sync · ↑ ', '双向同步 · 上传 ') + summary.uploads + tr('  ↓ ', ' · 下载 ') + summary.downloads + '  · ' +
			affectedItems(plan) + tr(' affected items · ', ' 项受影响 · ') + summary.moves + tr(' moves · ', ' 项移动 · ') + summary.conflicts + tr(' conflicts · ', ' 项冲突 · ') +
			(summary.localDeletes + summary.remoteDeletes) + tr(' deletions', ' 项删除'));
		showEffects(el, plan, this.effects.signal);
		for (const action of data.plan.actions) {
			if (action.kind !== 'conflict' || !action.local.isConfig) continue;
			const { path } = action;
			const choice = this.choices.get(path);
			note(preference(path) + ' · ' + (choice === 'local' ? tr('Replace on Drive', '替换云端版本') : choice === 'drive' ? tr('Replace on this device', '替换本地文件') : tr('Keep both unchanged', '保持双方不变')));
			new Setting(el).addButton(b => b.setButtonText(tr('Compare versions', '对比版本')).onClick(() => this.compare(path, () => this.render(mode))));
		}
		note(tr('Closing this preview applies no changes.', '关闭预览不会应用更改。'));
		if (this.settings.automaticPause) note(pauseLabel(this.settings.automaticPause) +
			(this.resumeAutomatic
				? tr('. Closing keeps automatic sync paused.', '。关闭后自动同步仍保持暂停。')
				: tr('. Syncing once keeps automatic sync paused.', '。单次同步后自动同步仍保持暂停。')));
		else if (!initial && !pendingMerge) note(scheduleSummary(this.settings, summary.localDeletes + summary.remoteDeletes));
		const label = this.resumeAutomatic ? tr('Sync and resume', '同步并恢复') : data.resumePath ? tr('Resume and sync', '恢复并同步') : !root ? tr('Create folder and sync', '创建文件夹并同步') : pendingMerge ? tr('Enable two-way sync', '启用双向同步') : initial ? tr('Confirm merge', '确认合并') : tr('Sync now', '立即同步');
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
