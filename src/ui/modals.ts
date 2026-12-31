import { App, Modal, Notice, Setting } from 'obsidian';
import type { OAuthScopeMode, PluginSettings, SyncLogEntry, SyncPlan } from '../types';

export class MassDeleteConfirmModal extends Modal {
	private resolved = false;

	constructor(
		app: App,
		private readonly plan: SyncPlan,
		private readonly onResolve: (approved: boolean) => void,
	) {
		super(app);
	}

	onOpen(): void {
		const { contentEl } = this;
		contentEl.empty();

		const total =
			this.plan.deletePreview.local.length +
			this.plan.deletePreview.remote.length;

		this.setTitle('Confirm bulk deletion');
		contentEl.createEl('p', {
			text: `This sync will move ${total} item(s) to trash (${this.plan.deletePreview.local.length} local, ${this.plan.deletePreview.remote.length} on Google Drive). Review the list before continuing.`,
		});

		const listBox = contentEl.createDiv({ cls: 'gdrive-modal-list' });
		const ul = listBox.createEl('ul');

		const previewItems: string[] = [
			...this.plan.deletePreview.local.map((p) => `[Local] ${p}`),
			...this.plan.deletePreview.remote.map((p) => `[Drive] ${p}`),
		];
		const limit = 120;
		for (const item of previewItems.slice(0, limit)) {
			ul.createEl('li', { text: item });
		}
		if (previewItems.length > limit) {
			ul.createEl('li', {
				text: `...and ${previewItems.length - limit} more item(s)`,
			});
		}

		new Setting(contentEl)
			.addButton((btn) =>
				btn.setButtonText('Cancel').onClick(() => {
					this.finish(false);
				}),
			)
			.addButton((btn) =>
				btn
					.setButtonText('Proceed with deletion')
					.setClass("mod-warning")
					.onClick(() => {
						this.finish(true);
					}),
			);
	}

	onClose(): void {
		if (!this.resolved) {
			this.resolved = true;
			this.onResolve(false);
		}
	}

	private finish(approved: boolean): void {
		if (this.resolved) return;
		this.resolved = true;
		this.onResolve(approved);
		this.close();
	}
}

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

interface ExportedCredentials {
	clientId: string;
	clientSecret: string;
	refreshToken: string;
	oauthScope?: OAuthScopeMode;
	remoteFolderName?: string;
}

export class CredentialTransferModal extends Modal {
	constructor(
		app: App,
		private readonly mode: 'export' | 'import',
		private readonly settings: PluginSettings,
		private readonly onImport: (data: ExportedCredentials) => Promise<void>,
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
				remoteFolderName: this.settings.remoteFolderName,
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

		this.setTitle('Import credentials');
		contentEl.createEl('p', {
			text: 'Paste the credentials JSON exported from another device.',
		});
		const textarea = contentEl.createEl('textarea', {
			cls: 'gdrive-transfer-textarea',
			attr: { placeholder: '{"clientId":"...","clientSecret":"...","refreshToken":"..."}' },
		});

		new Setting(contentEl)
			.addButton((btn) =>
				btn.setButtonText('Cancel').onClick(() => this.close()),
			)
			.addButton((btn) =>
				btn
					.setButtonText('Import')
					.setCta()
					.onClick(async () => {
						try {
							const parsed = JSON.parse(
								textarea.value.trim(),
							) as Partial<ExportedCredentials>;
							if (
								typeof parsed.clientId !== 'string' || !parsed.clientId.trim() ||
								typeof parsed.clientSecret !== 'string' || !parsed.clientSecret.trim() ||
								typeof parsed.refreshToken !== 'string' || !parsed.refreshToken.trim() ||
								(parsed.oauthScope !== undefined && parsed.oauthScope !== 'drive' && parsed.oauthScope !== 'drive.file') ||
								(parsed.remoteFolderName !== undefined && typeof parsed.remoteFolderName !== 'string')
							) {
								new Notice(
									'Check the credentials, folder name and access scope.',
								);
								return;
							}
							await this.onImport({
								clientId: parsed.clientId,
								clientSecret: parsed.clientSecret,
								refreshToken: parsed.refreshToken,
								oauthScope: parsed.oauthScope,
								remoteFolderName: parsed.remoteFolderName,
							});
							new Notice('Credentials imported.');
							this.close();
						} catch {
							new Notice('Invalid JSON format.');
						}
					}),
			);
	}
}
