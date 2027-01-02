import { tr } from './language';
import { Modal, Setting, type App } from 'obsidian';

export class ScopedModal extends Modal {
	protected readonly lifetime = new AbortController();

	openUntil(signal: AbortSignal) {
		if (signal.aborted) return;
		signal.addEventListener('abort', () => this.close(), { once: true, signal: this.lifetime.signal });
		this.open();
	}

	onClose() {
		this.lifetime.abort();
		this.contentEl.empty();
	}
}

export function confirmAction(app: App, signal: AbortSignal, label: string, lines: string[], warning = false) {
	if (signal.aborted) return Promise.resolve(false);
	return new Promise<boolean>(resolve => {
		new class extends ScopedModal {
			onOpen() {
				this.setTitle(label + '?');
				for (const text of lines) this.contentEl.createEl('p', { text });
				new Setting(this.contentEl)
					.addButton(b => b.setButtonText(tr('Cancel', '取消')).onClick(() => this.close()))
					.addButton(b => {
						b.setButtonText(label).onClick(() => { resolve(true); this.close(); });
						if (warning) b.setClass('mod-warning');
						else b.setCta();
					});
			}

			onClose() {
				super.onClose();
				resolve(false);
			}
		}(app).openUntil(signal);
	});
}
