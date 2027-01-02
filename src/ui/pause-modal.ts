import { tr, usesChinese } from './language';
import { ScopedModal, confirmAction } from './scoped-modal';
import { RECOVERY_DIR } from '../utils/path';
import { Setting, type App } from 'obsidian';
import type GDriveVaultSyncPlugin from '../main';
import type { PluginSettings } from '../types';

export function pauseLabel(pause: PluginSettings['automaticPause'], zh = usesChinese()) {
	if (typeof pause !== 'number') return zh ? '已暂停，等待手动恢复' : 'Paused until you resume';
	const remaining = Math.ceil((pause - Date.now()) / 60000);
	if (zh) return remaining > 0 ? `已暂停，${remaining} 分钟后检查待同步的更改` : '已暂停，请检查待同步的更改';
	return remaining > 0 ? 'Paused · ' + remaining + ' min until review' : 'Paused · Review due';
}

export function pauseChoices(el: HTMLElement, choose: (minutes?: number) => void) {
	el.createEl('p', { text: tr('Only this vault on this device. Your trigger settings stay unchanged. Pending changes require review before resuming.', '仅影响本设备上的这个库，触发条件保持不变。恢复前需先核对待同步的更改。') });
	new Setting(el)
		.addButton(b => b.setButtonText(tr('Pause for 15 minutes', '暂停 15 分钟')).onClick(() => choose(15)))
		.addButton(b => b.setButtonText(tr('Pause for 1 hour', '暂停 1 小时')).onClick(() => choose(60)))
		.addButton(b => b.setButtonText(tr('Pause until resumed manually', '暂停至手动恢复')).onClick(() => choose()));
}

export class AutomaticSyncModal extends ScopedModal {
	constructor(private plugin: GDriveVaultSyncPlugin) {
		super(plugin.app);
	}

	onOpen() {
		const pause = this.plugin.settings.automaticPause;
		this.setTitle(pause ? pauseLabel(pause) : tr('Pause automatic sync', '暂停自动同步'));
		if (pause) {
			new Setting(this.contentEl).addButton(b => b.setButtonText(tr('Review and resume', '检查并恢复')).onClick(() => {
				this.close();
				void this.plugin.triggerSync({ manual: true, kind: 'resume' });
			}));
			return;
		}
		pauseChoices(this.contentEl, minutes => {
			this.close();
			void this.plugin.pauseAutomatic(minutes);
		});
	}
}

export function confirmRecovery(app: App, path: string, signal: AbortSignal) {
	return confirmAction(app, signal, tr('Save local copy', '保存本地副本'), [
		tr('Download the selected Drive version of “', '将“') + path + tr('” into “', '”所选的云端版本下载到“') + RECOVERY_DIR +
			tr('”. Both originals stay unchanged. Automatic sync stays paused.', '”。两端原件保持不变，自动同步继续暂停。'),
	]);
}
