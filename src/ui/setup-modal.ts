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
		this.setTitle(reconnect ? 'Reconnect Google Drive' : 'Connect Google Drive');
		contentEl.createEl('p', {
			text: reconnect
				? 'Keep your current connection until you confirm and save a new one.'
				: 'Signing in won’t sync any notes. Check the remote folder before starting your first sync.',
		});
		if (Platform.isDesktopApp) {
			this.renderDesktop(clientLoaded);
		} else {
			contentEl.createEl('p', {
				text: 'Sign in on a computer first. Export the credentials as JSON from plugin settings and transfer them privately to this device.',
			});
			this.renderImport();
		}
	}

	private renderImport() {
		new Setting(this.contentEl)
			.setName(Platform.isDesktopApp ? 'Have a JSON file?' : 'Import from another device')
			.setDesc(Platform.isDesktopApp
				? 'Choose the file from Google Cloud or a trusted plugin export.'
				: 'Use the JSON exported by the desktop plugin.')
			.addButton((b) => b.setButtonText('Import JSON').onClick(() => this.openImport()));
	}

	private renderDesktop(clientLoaded: boolean) {
		const { contentEl, draft } = this;
		const ready = () => Boolean(draft.clientId && draft.clientSecret);
		if (!ready()) {
			const steps = contentEl.createEl('ol');
			const first = steps.createEl('li');
			first.createEl('a', {
				text: 'Enable the Google Drive API',
				href: 'https://console.cloud.google.com/apis/library/drive.googleapis.com',
				attr: { target: '_blank', rel: 'noopener noreferrer' },
			});
			first.appendText(' in your Google Cloud project and configure the OAuth consent screen.');
			const second = steps.createEl('li');
			second.createEl('a', {
				text: 'Create a desktop client',
				href: 'https://console.cloud.google.com/auth/clients',
				attr: { target: '_blank', rel: 'noopener noreferrer' },
			});
			second.appendText(' of type Desktop app. Download its JSON file.');
		}

		this.renderImport();
		if (clientLoaded) contentEl.createEl('p', {
			text: 'Desktop client loaded. Sign in with Google to finish setup.',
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
		field('clientId', 'Client ID');
		field('clientSecret', 'Client secret');
		new Setting(contentEl)
			.setName('Drive access scope')
			.setDesc('Full access lets the plugin read and change all files in Google Drive. App-managed access may hide external files. Changing access requires signing in again.')
			.addDropdown(d => d
				.addOption('drive.file', 'App-managed files (drive.file)')
				.addOption('drive', 'Full Google Drive (drive)')
				.setValue(draft.oauthScope)
				.onChange(value => {
					if (value === 'drive' || value === 'drive.file') draft.oauthScope = value;
				}));
		new Setting(contentEl)
			.setName('Browser sign-in')
			.setDesc('Credentials are stored locally in plugin settings.')
			.addButton((b) => {
				signIn = b.setButtonText('Sign in with Google').setCta().setDisabled(!ready());
				b.onClick(async () => {
					if (this.login || !ready()) return;
					b.setButtonText('Waiting for Google…');
					status.textContent = `Keep this window open and finish sign-in in your browser within ${AUTH_TIMEOUT_MINUTES} minutes.`;
					await this.verify(status);
					b.setButtonText('Sign in with Google').setDisabled(!ready());
				});
			});
		const status = contentEl.createDiv({ attr: { role: 'status' } });
	}

	private describeConnection(edit?: PluginSettings) {
		const { draft, contentEl } = this;
		const folder = draft.remoteFolderName || this.app.vault.getName();
		const scope = draft.oauthScope === 'drive' ? 'Full access to all files in Drive' : 'App-managed files only';
		if (edit) {
			contentEl.createEl('p', { text: scope });
			new Setting(contentEl).setName('Remote folder name')
				.setDesc('Use the same name on every device. Leave blank to use the local vault name.')
				.addText(t => t.setPlaceholder(this.app.vault.getName()).setValue(edit.remoteFolderName)
					.onChange(value => { edit.remoteFolderName = value.trim(); }));
		} else contentEl.createEl('p', { text: `Folder: ${folder} · ${scope}` });
		if (draft.oauthScope !== this.plugin.settings.oauthScope)
			contentEl.createEl('p', { text: 'This changes which files the plugin can read and modify. Check the access level before continuing.' });
	}

	private reviewImport() {
		this.setTitle('Signed-in plugin export detected');
		this.describeConnection();
		this.contentEl.createEl('p', { text: 'Verify these credentials with Google before saving them on this device.' });
		const status = this.contentEl.createDiv({ attr: { role: 'status' } });
		new Setting(this.contentEl)
			.addButton(b => b.setButtonText('Cancel').onClick(() => this.close()))
			.addButton(b => b.setButtonText('Verify account').setCta().onClick(async () => {
				status.textContent = 'Verifying account with Google…';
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
			if (!credentials.refreshToken) credentials.refreshToken = await login.authorizeDesktop();
			if (this.login !== login) return;
			const account = await login.getAccountId();
			if (this.login === login) this.confirm(account, credentials);
		} catch (error) {
			if (this.login === login) {
				status.textContent = error instanceof AuthError && error.status === 408 ? error.message
					: 'Could not verify this account. Check your credentials and connection, then try again.';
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
		this.setTitle('Confirm Google Drive connection');
		this.contentEl.createEl('p', { text: 'Verified Google account ID: ' + account });
		this.describeConnection(credentials);
		if (this.plugin.auth.hasCredentials())
			this.contentEl.createEl('p', { text: 'Saving replaces your current connection. Cancel to keep it.' });
		let cancel: ButtonComponent;
		new Setting(this.contentEl)
			.addButton(b => {
				cancel = b.setButtonText('Cancel').onClick(() => this.close());
			})
			.addButton(b => b.setButtonText('Save connection').setCta().onClick(async () => {
				if (this.closed) return;
				if (this.plugin.isBusy) {
					new Notice('Wait for the current operation to finish, then try again.');
					return;
				}
				b.setDisabled(true);
				cancel.setDisabled(true);
				try {
					await this.plugin.applyCredentials(credentials);
					if (this.closed) return;
					this.checkFolder(account);
				} catch {
					if (!this.closed) new Notice('Could not save credentials. Check local storage and try again.');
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
		this.setTitle('Check your sync folder');
		contentEl.createEl('p', { text: `Local vault: ${vault} · Google account ID: ${account}` });
		contentEl.createEl('p', { text: `Look up “${folder}” and compare files without changing either side. You can also do this later with Sync now.` });
		new Setting(contentEl)
			.addButton(b => b.setButtonText('Later').onClick(() => this.close()))
			.addButton(b => b.setButtonText('Check folder').setCta().onClick(() => {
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
