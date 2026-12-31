import { Modal, Notice, Platform, Setting, type ButtonComponent } from 'obsidian';
import { AUTH_TIMEOUT_MINUTES, AuthError, GoogleAuthManager } from '../drive/auth';
import type { DesktopClient } from '../drive/credentials';
import type GDriveVaultSyncPlugin from '../main';
import type { PluginSettings } from '../types';
import type { CredentialTransferModal } from './modals';

export class DriveSetupModal extends Modal {
	private login?: GoogleAuthManager;
	private transfer?: CredentialTransferModal;

	constructor(
		private readonly plugin: GDriveVaultSyncPlugin,
		private readonly onDismiss: () => void,
		private client?: DesktopClient,
	) {
		super(plugin.app);
	}

	fillClient(client: DesktopClient) {
		if (this.login) return;
		this.client = client;
		this.transfer = undefined;
		this.contentEl.empty();
		this.render();
	}

	onOpen() {
		this.render();
	}

	private render() {
		const { contentEl, plugin } = this;
		const reconnect = !this.client && plugin.auth.hasCredentials();
		this.setTitle(reconnect ? 'Reconnect Google Drive' : 'Connect Google Drive');
		contentEl.createEl('p', {
			text: reconnect
				? 'Google could not verify your credentials. Sign in again or import updated credentials.'
				: 'Signing in won’t sync any notes. Check the remote folder before starting your first sync.',
		});
		if (Platform.isDesktopApp) {
			this.renderDesktop();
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
			.addButton((b) => b.setButtonText('Import JSON').onClick(() => {
				if (this.login) return;
				this.transfer = this.plugin.importCredentials(() => {
					this.transfer = undefined;
					this.close();
				});
			}));
	}

	private renderDesktop() {
		const { contentEl, plugin } = this;
		const draft = { ...plugin.settings, ...this.client, refreshToken: '' };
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
		if (this.client) contentEl.createEl('p', {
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
			.setName(draft.oauthScope === 'drive' ? 'Full Google Drive access' : 'App-managed files only')
			.setDesc('Credentials are stored locally in plugin settings.')
			.addButton((b) => {
				signIn = b.setButtonText('Sign in with Google').setCta().setDisabled(!ready());
				b.onClick(async () => {
					if (this.login || !ready()) return;
					b.setButtonText('Waiting for Google…');
					status.textContent = `Keep this window open and finish sign-in in your browser within ${AUTH_TIMEOUT_MINUTES} minutes.`;
					await this.signIn({ ...draft }, status);
					b.setButtonText('Sign in with Google').setDisabled(!ready());
				});
			});
		const status = contentEl.createDiv({ attr: { role: 'status' } });
	}

	private async signIn(credentials: PluginSettings, status: HTMLElement) {
		// 单独处理草稿，取消或授权失败时保留原有凭据。
		const login = new GoogleAuthManager(() => credentials, async () => undefined);
		this.login = login;
		const controls = this.contentEl.querySelectorAll<HTMLInputElement | HTMLButtonElement>('input, button');
		controls.forEach((control) => control.disabled = true);
		try {
			credentials.refreshToken = await login.authorizeDesktop();
			if (this.login !== login) return;
			await this.plugin.applyCredentials(credentials);
			if (this.login !== login) return;
			new Notice('Signed in. Check your sync folder before syncing.');
			this.close();
		} catch (error) {
			if (this.login === login) {
				status.textContent = error instanceof AuthError && error.status === 408 ? error.message : '';
				new Notice(error instanceof Error ? error.message : 'Sign-in failed.');
			}
		} finally {
			if (this.login === login) {
				login.dispose();
				this.login = undefined;
				controls.forEach((control) => control.disabled = false);
			}
		}
	}

	onClose() {
		this.login?.dispose();
		this.login = undefined;
		this.client = undefined;
		this.transfer?.close();
		this.contentEl.empty();
		this.onDismiss();
	}
}
