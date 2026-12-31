import { RECOVERY_DIR } from '../utils/path';
import { Modal, Setting, type App } from 'obsidian';
import type GDriveVaultSyncPlugin from '../main';
import type { PluginSettings } from '../types';

export function pauseLabel(pause: PluginSettings['automaticPause']) {
	if (typeof pause !== 'number') return 'Paused until you resume';
	const remaining = Math.ceil((pause - Date.now()) / 60000);
	return remaining > 0 ? 'Paused · ' + remaining + ' min until review' : 'Paused · Review due';
}

export function pauseChoices(el: HTMLElement, choose: (minutes?: number) => void) {
	el.createEl('p', { text: 'Only this vault on this device. Your trigger settings stay unchanged. Pending changes require review before resuming.' });
	new Setting(el)
		.addButton(b => b.setButtonText('Pause for 15 minutes').onClick(() => choose(15)))
		.addButton(b => b.setButtonText('Pause for 1 hour').onClick(() => choose(60)))
		.addButton(b => b.setButtonText('Pause until resumed manually').onClick(() => choose()));
}

export class AutomaticSyncModal extends Modal {
	constructor(private plugin: GDriveVaultSyncPlugin) {
		super(plugin.app);
	}

	onOpen() {
		const pause = this.plugin.settings.automaticPause;
		this.setTitle(pause ? pauseLabel(pause) : 'Pause automatic sync');
		if (pause) {
			new Setting(this.contentEl).addButton(b => b.setButtonText('Review and resume').onClick(() => {
				this.close();
				void this.plugin.triggerSync({ manual: true, resumeAutomatic: true });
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
	return new Promise<boolean>(resolve => {
		const close = () => modal.close();
		const modal = new class extends Modal {
			onOpen() {
				this.setTitle('Save local copy?');
				this.contentEl.createEl('p', {
					text: 'Download the current Drive version of “' + path + '” into “' + RECOVERY_DIR +
						'”. Both originals stay unchanged. Automatic sync stays paused.',
				});
				new Setting(this.contentEl)
					.addButton(b => b.setButtonText('Cancel').onClick(close))
					.addButton(b => b.setButtonText('Save local copy').setCta().onClick(() => {
						resolve(true);
						close();
					}));
			}
			onClose() {
				signal.removeEventListener('abort', close);
				resolve(false);
			}
		}(app);
		signal.addEventListener('abort', close, { once: true });
		modal.open();
	});
}
