import { tr } from './language';
import { ScopedModal, confirmAction } from './scoped-modal';
import { App, Notice, Platform, Setting } from 'obsidian';
import { parseCredentialJson, type CredentialImport, type ExportedCredentials } from '../drive/credentials';
import type { PluginSettings } from '../types';

export class CredentialTransferModal extends ScopedModal {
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
			this.setTitle(tr('Export credentials', '导出凭据'));
			contentEl.createEl('p', {
				text: tr('This private JSON grants access to files in Google Drive. Transfer it only to a trusted device. Keep it outside your vault and clear the clipboard afterward.', '此 JSON 可用于访问你的云端文件。请仅发送到可信设备，保存在笔记库外，并在使用后清空剪贴板。'),
			});
			const payload: ExportedCredentials = {
				clientId: transfer.clientId,
				clientSecret: transfer.clientSecret,
				refreshToken: transfer.refreshToken,
				oauthScope: transfer.oauthScope,
				remoteFolderName: transfer.remoteFolderName.trim() || this.app.vault.getName(),
			};
			let json = JSON.stringify(payload, null, 2);
			this.lifetime.signal.addEventListener('abort', () => { json = ''; }, { once: true });
			new Setting(contentEl)
				.addButton((btn) =>
					btn
						.setButtonText(tr('Copy to clipboard', '复制到剪贴板'))
						.setCta()
						.onClick(async () => {
							try {
								if (!json) return;
								await navigator.clipboard.writeText(json);
								new Notice(tr('Credentials copied to clipboard.', '凭据已复制到剪贴板。'));
							} catch {
								new Notice(tr('Could not copy credentials. Check clipboard permissions and try again.', '复制失败。请检查剪贴板权限后重试。'));
							}
						}),
				)
				.addButton((btn) =>
					btn.setButtonText(tr('Close', '关闭')).onClick(() => this.close()),
				);
			return;
		}

		this.setTitle(tr('Import JSON', '导入 JSON'));
		contentEl.createEl('p', {
			text: Platform.isDesktopApp
				? tr('A Google desktop client fills the sign-in form. A signed-in plugin export lets you review the connection.', 'Google 桌面客户端文件会自动填写登录表单。导入已登录插件导出的文件后，可核对连接信息。')
				: tr('Use a signed-in plugin export from a trusted device.', '请使用可信设备上已登录插件导出的文件。'),
		});
		const file = contentEl.createEl('input', {
			attr: { type: 'file', accept: '.json,application/json', 'aria-label': tr('Choose a JSON file', '选择 JSON 文件') },
		});
		const paste = contentEl.createEl('input', {
			cls: 'gdrive-transfer-input',
			attr: { type: 'password', autocomplete: 'off', placeholder: tr('Or paste JSON here', '或在此粘贴 JSON'), 'aria-label': tr('Paste JSON', '粘贴 JSON'), spellcheck: 'false' },
		});
		const { signal } = this.lifetime;
		file.addEventListener('change', () => {
			if (file.files?.length) paste.value = '';
		}, { signal });
		paste.addEventListener('input', () => { file.value = ''; }, { signal });

		new Setting(contentEl)
			.addButton((btn) => btn.setButtonText(tr('Cancel', '取消')).onClick(() => this.close()))
			.addButton((btn) => btn.setButtonText(tr('Import', '导入')).setCta().onClick(async () => {
				const selected = file.files?.[0];
				if (!selected && !paste.value.trim()) {
					new Notice(tr('Choose a JSON file or paste its contents.', '请选择 JSON 文件或粘贴文件内容。'));
					return;
				}
				if ((selected?.size ?? paste.value.length) > 64 * 1024) {
					new Notice(tr('This file is too large. Choose a credentials file under 64 kilobytes.', '文件过大。请选择小于 64 KB 的凭据文件。'));
					return;
				}
				btn.setDisabled(true);
				try {
					const text = selected ? await selected.text().catch(() => {
						throw new Error(tr('Could not read the selected file. Choose it again or paste the JSON.', '无法读取所选文件。请重新选择或粘贴 JSON。'));
					}) : paste.value;
					if (signal.aborted || selected !== file.files?.[0]) return;
					let parsed: CredentialImport;
					try {
						parsed = parseCredentialJson(text, tr);
					} catch (error) {
						if (!Platform.isDesktopApp) throw new Error(tr('Choose a signed-in plugin export from a trusted device.', '请选择可信设备上已登录插件导出的文件。'));
						throw error;
					}
					if (parsed.kind === 'google' && !Platform.isDesktopApp)
						throw new Error(tr('Choose a signed-in plugin export from a trusted device.', '请选择可信设备上已登录插件导出的文件。'));
					transfer(parsed);
					this.close();
				} catch (error) {
					if (!signal.aborted) new Notice(error instanceof Error ? error.message : tr('Could not import credentials.', '无法导入凭据。'));
				} finally {
					btn.setDisabled(false);
				}
			}));
	}
}

export function confirmReset(app: App, signal: AbortSignal) {
	return confirmAction(app, signal, tr('Reset local index', '重置本地索引'), [
		tr('This device will forget the folder binding, the last shared baseline and the change cursor. Both sides keep all files.', '本设备将忘记绑定的文件夹、上次共同版本和同步进度。双方的文件都会保留。'),
		tr('A later merge can restore previously deleted content. Set up this vault manually before automatic sync can resume.', '下次合并可能恢复以前删除的内容。请手动完成设置，再恢复自动同步。'),
	], true);
}
