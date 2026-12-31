import { App, Modal, Notice, Setting } from 'obsidian';
import { parseCredentialJson, type CredentialImport, type ExportedCredentials } from '../drive/credentials';
import type { PluginSettings, SyncLogEntry } from '../types';

export class SyncLogModal extends Modal {
	constructor(
		app: App,
		private readonly getLogs: () => readonly SyncLogEntry[],
		private readonly clearLogs: () => void,
	) {
		super(app);
	}

	onOpen(): void {
		this.render();
	}

	private render(): void {
		const { contentEl } = this;
		contentEl.empty();
		this.setTitle('Sync log');

		const logs = this.getLogs();
		if (logs.length === 0) {
			contentEl.createEl('p', { text: 'No sync activity recorded yet.' });
		} else {
			const box = contentEl.createDiv({ cls: 'gdrive-modal-list' });
			const ul = box.createEl('ul');
			for (const entry of [...logs].reverse()) {
				const time = new Date(entry.timestamp).toLocaleTimeString();
				ul.createEl('li', {
					text: `[${time}] [${entry.level.toUpperCase()}] ${entry.message}`,
				});
			}
		}

		new Setting(contentEl)
			.addButton((btn) =>
				btn.setButtonText('Clear log').onClick(() => {
					this.clearLogs();
					this.render();
				}),
			)
			.addButton((btn) =>
				btn
					.setButtonText('Close')
					.setCta()
					.onClick(() => this.close()),
			);
	}
}

export class CredentialTransferModal extends Modal {
	constructor(
		app: App,
		private readonly mode: 'export' | 'import',
		private readonly settings: PluginSettings,
		private readonly onImport: (data: CredentialImport) => Promise<void>,
	) {
		super(app);
	}

	onOpen(): void {
		const { contentEl } = this;
		contentEl.empty();

		if (this.mode === 'export') {
			this.setTitle('Export credentials');
			contentEl.createEl('p', {
				text: 'Copy this JSON and paste it into the import dialog on your mobile or secondary device. Keep it private.',
			});
			const payload: ExportedCredentials = {
				clientId: this.settings.clientId,
				clientSecret: this.settings.clientSecret,
				refreshToken: this.settings.refreshToken,
				oauthScope: this.settings.oauthScope,
				remoteFolderName: this.settings.remoteFolderName.trim() || this.app.vault.getName(),
			};
			const json = JSON.stringify(payload, null, 2);
			const textarea = contentEl.createEl('textarea', {
				cls: 'gdrive-transfer-textarea',
			});
			textarea.value = json;
			textarea.readOnly = true;

			new Setting(contentEl)
				.addButton((btn) =>
					btn
						.setButtonText('Copy to clipboard')
						.setCta()
						.onClick(async () => {
							await navigator.clipboard.writeText(json);
							new Notice('Credentials copied to clipboard.');
						}),
				)
				.addButton((btn) =>
					btn.setButtonText('Close').onClick(() => this.close()),
				);
			return;
		}

		this.setTitle('Import JSON');
		contentEl.createEl('p', {
			text: 'A Google desktop client fills in the sign-in form. A plugin export restores the saved account, access scope and folder. Only use files you trust.',
		});
		const file = contentEl.createEl('input', {
			attr: { type: 'file', accept: '.json,application/json', 'aria-label': 'Choose a JSON file' },
		});
		const textarea = contentEl.createEl('textarea', {
			cls: 'gdrive-transfer-textarea',
			attr: { placeholder: 'Or paste JSON here', 'aria-label': 'Paste JSON', spellcheck: 'false' },
		});
		file.onchange = () => {
			if (file.files?.length) textarea.value = '';
		};
		textarea.oninput = () => { file.value = ''; };

		new Setting(contentEl)
			.addButton((btn) => btn.setButtonText('Cancel').onClick(() => this.close()))
			.addButton((btn) => btn.setButtonText('Import').setCta().onClick(async () => {
				const selected = file.files?.[0];
				if (!selected && !textarea.value.trim()) {
					new Notice('Choose a JSON file or paste its contents.');
					return;
				}
				if ((selected?.size ?? textarea.value.length) > 64 * 1024) {
					new Notice('This file is too large. Choose a credentials file under 64 kilobytes.');
					return;
				}
				btn.setDisabled(true);
				try {
					const text = selected ? await selected.text().catch(() => {
						throw new Error('Could not read the selected file. Choose it again or paste the JSON.');
					}) : textarea.value;
					if (this.closed || selected !== file.files?.[0]) return;
					const parsed = parseCredentialJson(text);
					await this.onImport(parsed);
					this.close();
				} catch (error) {
					if (!this.closed) new Notice(error instanceof Error ? error.message : 'Could not import credentials.');
				} finally {
					btn.setDisabled(false);
				}
			}));
	}

	private closed = false;

	onClose() {
		this.closed = true;
		this.contentEl.empty();
	}
}

export function confirmReset(app: App, signal: AbortSignal) {
	return new Promise<boolean>(resolve => {
		const close = () => modal.close();
		const modal = new class extends Modal {
			onOpen() {
				this.setTitle('Reset local index?');
				this.contentEl.createEl('p', {
					text: 'This device will forget the folder binding, the last shared baseline and the change ' +
						'cursor. Both sides keep all files.',
				});
				this.contentEl.createEl('p', {
					text: 'A later merge can restore previously deleted content. Set up this vault manually before automatic sync can resume.',
				});
				new Setting(this.contentEl)
					.addButton(b => b.setButtonText('Cancel').onClick(close))
					.addButton(b => b.setButtonText('Reset local index').setClass('mod-warning').onClick(() => {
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
