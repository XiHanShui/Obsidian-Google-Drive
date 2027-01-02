import { tr, usesChinese } from './language';
import { Modal, Notice, Platform, Setting, type ButtonComponent } from 'obsidian';
import { AUTH_TIMEOUT_MINUTES, AuthError, GoogleAuthManager } from '../drive/auth';
import type GDriveVaultSyncPlugin from '../main';
import type { PluginSettings } from '../types';
import { CredentialTransferModal } from './modals';

export class DriveSetupModal extends Modal {
	private login?: GoogleAuthManager;
	private transfer?: CredentialTransferModal;
	private readonly draft: PluginSettings;
	private closed = false;

	constructor(
		private readonly plugin: GDriveVaultSyncPlugin,
		private readonly onDismiss: () => void,
	) {
		super(plugin.app);
		this.draft = { ...plugin.settings, refreshToken: '' };
	}

	openImport() {
		if (this.login || this.closed) return;
		this.transfer = new CredentialTransferModal(this.app, result => {
			this.transfer = undefined;
			Object.assign(this.draft, result.data);
			this.contentEl.empty();
			if (result.kind === 'plugin') {
				this.draft.oauthScope = result.data.oauthScope ?? 'drive.file';
				this.draft.remoteFolderName = result.data.remoteFolderName ?? '';
				this.reviewImport();
			} else {
				this.render(true);
			}
		});
		this.transfer.open();
	}

	onOpen() {
		this.render();
	}

	private render(clientLoaded = false) {
		const { contentEl, plugin } = this;
		const reconnect = plugin.auth.hasCredentials();
		this.setTitle(reconnect ? tr('Reconnect Google Drive', '重新连接 Google Drive') : tr('Connect Google Drive', '连接 Google Drive'));
		contentEl.createEl('p', {
			text: reconnect
				? tr('Keep your current connection until you confirm and save a new one.', '确认并保存新连接前，当前连接仍然有效。')
				: tr('Signing in won’t sync any notes. Check the remote folder before starting your first sync.', '登录不会同步笔记。首次同步前请核对云端文件夹。'),
		});
		if (Platform.isDesktopApp) {
			this.renderDesktop(clientLoaded);
		} else {
			contentEl.createEl('p', {
				text: tr('Sign in on a computer first. Export the credentials as JSON from plugin settings and transfer them privately to this device.', '请先在电脑上登录，从插件设置导出 JSON 凭据，再私密传输到本设备。'),
			});
			this.renderImport();
		}
	}

	private renderImport() {
		new Setting(this.contentEl)
			.setName(Platform.isDesktopApp ? tr('Have a JSON file?', '已有 JSON 文件？') : tr('Import from another device', '从另一台设备导入'))
			.setDesc(Platform.isDesktopApp
				? tr('Choose the file from Google Cloud or a trusted plugin export.', '选择从 Google Cloud 下载的文件，或可信设备上插件导出的文件。')
				: tr('Use the JSON exported by the desktop plugin.', '使用桌面端插件导出的 JSON 文件。'))
			.addButton((b) => b.setButtonText(tr('Import JSON', '导入 JSON')).onClick(() => this.openImport()));
	}

	private renderDesktop(clientLoaded: boolean) {
		const { contentEl, draft } = this;
		const ready = () => Boolean(draft.clientId && draft.clientSecret);
		if (!ready()) {
			const steps = contentEl.createEl('ol');
			const first = steps.createEl('li');
			first.createEl('a', {
				text: tr('Enable the Google Drive API', '启用 Google Drive API'),
				href: 'https://console.cloud.google.com/apis/library/drive.googleapis.com',
				attr: { target: '_blank', rel: 'noopener noreferrer' },
			});
			first.appendText(tr(' in your Google Cloud project and configure the OAuth consent screen.', '，并在 Google Cloud 项目中配置 OAuth 同意屏幕。'));
			const second = steps.createEl('li');
			second.createEl('a', {
				text: tr('Create a desktop client', '创建桌面客户端'),
				href: 'https://console.cloud.google.com/auth/clients',
				attr: { target: '_blank', rel: 'noopener noreferrer' },
			});
			second.appendText(tr(' of type Desktop app. Download its JSON file.', '，类型选择“桌面应用”，然后下载 JSON 文件。'));
		}

		this.renderImport();
		if (clientLoaded) contentEl.createEl('p', {
			text: tr('Desktop client loaded. Sign in with Google to finish setup.', '已载入桌面客户端。请使用 Google 登录完成设置。'),
		});
		let signIn: ButtonComponent;
		const field = (key: 'clientId' | 'clientSecret', label: string) =>
			new Setting(contentEl).setName(label).addText((t) => {
				t.inputEl.type = key === 'clientSecret' ? 'password' : 'text';
				t.inputEl.autocomplete = 'off';
				t.inputEl.setAttribute('aria-label', label);
				t.setValue(draft[key]).onChange((value) => {
					draft[key] = value.trim();
					signIn.setDisabled(!ready() || !!this.login);
				});
			});
		field('clientId', tr('Client ID', '客户端 ID'));
		field('clientSecret', tr('Client secret', '客户端密钥'));
		new Setting(contentEl)
			.setName(tr('Drive access scope', '云端访问范围'))
			.setDesc(tr('Full access lets the plugin read and change all files in Google Drive. App-managed access may hide external files. Changing access requires signing in again.', '完整访问可读写 Google Drive 中的所有文件。仅管理应用文件时，外部添加的文件可能不可见。修改范围后需要重新登录。'))
			.addDropdown(d => d
				.addOption('drive.file', tr('App-managed files (drive.file)', '仅管理应用文件 (drive.file)'))
				.addOption('drive', tr('Full Google Drive (drive)', '完整访问 Google Drive (drive)'))
				.setValue(draft.oauthScope)
				.onChange(value => {
					if (value === 'drive' || value === 'drive.file') draft.oauthScope = value;
				}));
		new Setting(contentEl)
			.setName(tr('Browser sign-in', '浏览器登录'))
			.setDesc(tr('Credentials are stored locally in plugin settings.', '凭据仅保存在本地插件设置中。'))
			.addButton((b) => {
				signIn = b.setButtonText(tr('Sign in with Google', '使用 Google 登录')).setCta().setDisabled(!ready());
				b.onClick(async () => {
					if (this.login || !ready()) return;
					b.setButtonText(tr('Waiting for Google…', '正在等待 Google…'));
					status.textContent = tr(`Keep this window open and finish sign-in in your browser within ${AUTH_TIMEOUT_MINUTES} minutes.`, `请保持此窗口打开，在 ${AUTH_TIMEOUT_MINUTES} 分钟内在浏览器完成登录。`);
					await this.verify(status);
					b.setButtonText(tr('Sign in with Google', '使用 Google 登录')).setDisabled(!ready());
				});
			});
		const status = contentEl.createDiv({ attr: { role: 'status' } });
	}

	private describeConnection(edit?: PluginSettings) {
		const { draft, contentEl } = this;
		const folder = draft.remoteFolderName || this.app.vault.getName();
		const scope = draft.oauthScope === 'drive' ? tr('Full access to all files in Drive', '完整访问云端所有文件') : tr('App-managed files only', '仅管理应用文件');
		if (edit) {
			contentEl.createEl('p', { text: scope });
			new Setting(contentEl).setName(tr('Remote folder name', '云端文件夹名称'))
				.setDesc(tr('Use the same name on every device. Leave blank to use the local vault name.', '各设备请使用同一名称。留空时使用本地库名。'))
				.addText(t => t.setPlaceholder(this.app.vault.getName()).setValue(edit.remoteFolderName)
					.onChange(value => { edit.remoteFolderName = value.trim(); }));
		} else contentEl.createEl('p', { text: tr(`Folder: ${folder} · ${scope}`, `文件夹 · ${folder} · ${scope}`) });
		if (draft.oauthScope !== this.plugin.settings.oauthScope)
			contentEl.createEl('p', { text: tr('This changes which files the plugin can read and modify. Check the access level before continuing.', '此操作将改变插件可读写的文件范围。请先核对权限。') });
	}

	private reviewImport() {
		this.setTitle(tr('Signed-in plugin export detected', '检测到已登录插件导出的凭据'));
		this.describeConnection();
		this.contentEl.createEl('p', { text: tr('Verify these credentials with Google before saving them on this device.', '保存到本设备前，请先通过 Google 验证凭据。') });
		const status = this.contentEl.createDiv({ attr: { role: 'status' } });
		new Setting(this.contentEl)
			.addButton(b => b.setButtonText(tr('Cancel', '取消')).onClick(() => this.close()))
			.addButton(b => b.setButtonText(tr('Verify account', '验证账号')).setCta().onClick(async () => {
				status.textContent = tr('Verifying account with Google…', '正在通过 Google 验证账号…');
				await this.verify(status);
			}));
	}

	private async verify(status: HTMLElement) {
		if (this.login || this.closed) return;
		// 验证期间刷新令牌也只写入草稿，避免覆盖当前账号。
		const credentials = { ...this.draft };
		const login = new GoogleAuthManager(() => credentials, async token => {
			credentials.refreshToken = token;
		});
		this.login = login;
		const controls = this.contentEl.querySelectorAll<HTMLInputElement | HTMLButtonElement | HTMLSelectElement>('input, button, select');
		controls.forEach(control => control.disabled = true);
		try {
			if (!credentials.refreshToken) credentials.refreshToken = await login.authorizeDesktop(usesChinese());
			if (this.login !== login) return;
			const account = await login.getAccountId();
			if (this.login === login) this.confirm(account, credentials);
		} catch (error) {
			if (this.login === login) {
				status.textContent = error instanceof AuthError && error.status === 408 ? tr(error.message, '登录超时。请重新登录并在浏览器中完成授权。')
					: tr('Could not verify this account. Check your credentials and connection, then try again.', '无法验证账号。请检查凭据和网络连接后重试。');
				new Notice(status.textContent);
			}
		} finally {
			if (this.login === login) {
				login.dispose();
				this.login = undefined;
				controls.forEach(control => control.disabled = false);
			}
		}
	}

	private confirm(account: string, credentials: PluginSettings) {
		this.contentEl.empty();
		this.setTitle(tr('Confirm Google Drive connection', '确认连接 Google Drive'));
		this.contentEl.createEl('p', { text: tr('Verified Google account ID: ', '已验证的 Google 账号 ID · ') + account });
		this.describeConnection(credentials);
		if (this.plugin.auth.hasCredentials())
			this.contentEl.createEl('p', { text: tr('Saving replaces your current connection. Cancel to keep it.', '保存将替换现有连接。取消则保留原连接。') });
		let cancel: ButtonComponent;
		new Setting(this.contentEl)
			.addButton(b => {
				cancel = b.setButtonText(tr('Cancel', '取消')).onClick(() => this.close());
			})
			.addButton(b => b.setButtonText(tr('Save connection', '保存连接')).setCta().onClick(async () => {
				if (this.closed) return;
				if (this.plugin.isBusy) {
					new Notice(tr('Wait for the current operation to finish, then try again.', '请等待当前操作结束后重试。'));
					return;
				}
				b.setDisabled(true);
				cancel.setDisabled(true);
				try {
					await this.plugin.applyCredentials(credentials);
					if (this.closed) return;
					this.checkFolder(account);
				} catch {
					if (!this.closed) new Notice(tr('Could not save credentials. Check local storage and try again.', '无法保存凭据。请检查本地存储后重试。'));
					b.setDisabled(false);
					cancel.setDisabled(false);
				}
			}));
	}

	private checkFolder(account: string) {
		const { plugin, contentEl } = this;
		const vault = this.app.vault.getName();
		const folder = plugin.settings.remoteFolderName || vault;
		contentEl.empty();
		this.setTitle(tr('Check your sync folder', '检查同步文件夹'));
		contentEl.createEl('p', { text: tr(`Local vault: ${vault} · Google account ID: ${account}`, `本地库 · ${vault} · Google 账号 ID · ${account}`) });
		contentEl.createEl('p', { text: tr(`Look up “${folder}” and compare files without changing either side. You can also do this later with Sync now.`, `查找“${folder}”并比较文件，双方内容保持不变。也可稍后点击“立即同步”进行检查。`) });
		new Setting(contentEl)
			.addButton(b => b.setButtonText(tr('Later', '稍后')).onClick(() => this.close()))
			.addButton(b => b.setButtonText(tr('Check folder', '检查文件夹')).setCta().onClick(() => {
				this.close();
				void plugin.triggerSync({ manual: true, preview: true, forceFullScan: true });
			}));
	}

	onClose() {
		this.login?.dispose();
		this.login = undefined;
		this.closed = true;
		this.transfer?.close();
		this.contentEl.empty();
		this.onDismiss();
	}
}
