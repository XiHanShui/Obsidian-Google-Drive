import { App, Modal, Notice, Platform, Setting } from 'obsidian';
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
		private readonly transfer: PluginSettings | ((data: CredentialImport) => void),
	) {
		super(app);
	}

	onOpen(): void {
		const { contentEl } = this;
		contentEl.empty();

		const transfer = this.transfer;
		if (typeof transfer !== 'function') {
			this.setTitle('Export credentials');
			contentEl.createEl('p', {
				text: 'This private JSON grants access to files in Google Drive. Transfer it only to a trusted device. Keep it outside your vault and clear the clipboard afterward.',
			});
			const payload: ExportedCredentials = {
				clientId: transfer.clientId,
				clientSecret: transfer.clientSecret,
				refreshToken: transfer.refreshToken,
				oauthScope: transfer.oauthScope,
				remoteFolderName: transfer.remoteFolderName.trim() || this.app.vault.getName(),
			};
			const json = JSON.stringify(payload, null, 2);
			new Setting(contentEl)
				.addButton((btn) =>
					btn
						.setButtonText('Copy to clipboard')
						.setCta()
						.onClick(async () => {
							try {
								await navigator.clipboard.writeText(json);
								new Notice('Credentials copied to clipboard.');
							} catch {
								new Notice('Could not copy credentials. Check clipboard permissions and try again.');
							}
						}),
				)
				.addButton((btn) =>
					btn.setButtonText('Close').onClick(() => this.close()),
				);
			return;
		}

		this.setTitle('Import JSON');
		contentEl.createEl('p', {
			text: Platform.isDesktopApp
				? 'A Google desktop client fills the sign-in form. A signed-in plugin export lets you review the connection.'
				: 'Use a signed-in plugin export from a trusted device.',
		});
		const file = contentEl.createEl('input', {
			attr: { type: 'file', accept: '.json,application/json', 'aria-label': 'Choose a JSON file' },
		});
		const paste = contentEl.createEl('input', {
			cls: 'gdrive-transfer-input',
			attr: { type: 'password', autocomplete: 'off', placeholder: 'Or paste JSON here', 'aria-label': 'Paste JSON', spellcheck: 'false' },
		});
		file.onchange = () => {
			if (file.files?.length) paste.value = '';
		};
		paste.oninput = () => { file.value = ''; };

		new Setting(contentEl)
			.addButton((btn) => btn.setButtonText('Cancel').onClick(() => this.close()))
			.addButton((btn) => btn.setButtonText('Import').setCta().onClick(async () => {
				const selected = file.files?.[0];
				if (!selected && !paste.value.trim()) {
					new Notice('Choose a JSON file or paste its contents.');
					return;
				}
				if ((selected?.size ?? paste.value.length) > 64 * 1024) {
					new Notice('This file is too large. Choose a credentials file under 64 kilobytes.');
					return;
				}
				btn.setDisabled(true);
				try {
					const text = selected ? await selected.text().catch(() => {
						throw new Error('Could not read the selected file. Choose it again or paste the JSON.');
					}) : paste.value;
					if (this.closed || selected !== file.files?.[0]) return;
					let parsed: CredentialImport;
					try {
						parsed = parseCredentialJson(text);
					} catch (error) {
						if (!Platform.isDesktopApp) throw new Error('Choose a signed-in plugin export from a trusted device.');
						throw error;
					}
					if (parsed.kind === 'google' && !Platform.isDesktopApp)
						throw new Error('Choose a signed-in plugin export from a trusted device.');
					transfer(parsed);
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
