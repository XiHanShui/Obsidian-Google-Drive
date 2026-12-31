import { beforeEach, expect, it, vi } from 'vitest';
import { Platform, requestUrl, type App, type PluginManifest } from 'obsidian';
import GDriveVaultSyncPlugin from '../src/main';
import { GoogleAuthManager } from '../src/drive/auth';
import { DriveSetupModal } from '../src/ui/setup-modal';
import { CredentialTransferModal } from '../src/ui/modals';

const buttons = new Map<string, () => Promise<void>>();
const fileInput = { files: [] as File[], value: '' };
const pasteInput = { value: '' };
const values = new Map<string, string>();
const fields = new Map<string, (value: string) => void>();
vi.mock('obsidian', () => ({
	Plugin: class { saveData = vi.fn(); },
	PluginSettingTab: class {},
	Notice: class {},
	Platform: { get isDesktopApp() { return true; } },
	requestUrl: vi.fn(),
	Modal: class {
		contentEl = {
			createEl(tag: string): unknown {
				if (tag === 'input') return fileInput;
				if (tag === 'textarea') return pasteInput;
				return this;
			},
			createDiv: () => ({ textContent: '' }),
			appendText: vi.fn(),
			querySelectorAll: () => [],
			empty: vi.fn(),
		};
		setTitle() {}
		onOpen() {}
		onClose() {}
		open() { this.onOpen(); }
		close() { this.onClose(); }
	},
	Setting: class {
		label = '';
		inputEl = { setAttribute: vi.fn() };
		setName(label: string) { this.label = label; return this; }
		setDesc() { return this; }
		addText(render: (t: this) => void) { render(this); return this; }
		addButton(render: (b: this) => void) { render(this); return this; }
		setValue(value: string) { values.set(this.label, value); return this; }
		setButtonText(label: string) { return this.setName(label); }
		setCta() { return this; }
		setDisabled() { return this; }
		onChange(handler: (value: string) => void) { fields.set(this.label, handler); }
		onClick(handler: () => Promise<void>) { buttons.set(this.label, handler); }
	},
}));

let plugin: GDriveVaultSyncPlugin;
beforeEach(() => {
	buttons.clear();
	fields.clear();
	values.clear();
	fileInput.files = [];
	pasteInput.value = '';
	plugin = new GDriveVaultSyncPlugin({} as App, {} as PluginManifest);
	plugin.auth = new GoogleAuthManager(() => plugin.settings, vi.fn());
	Object.assign(plugin, { settingsTab: { redrawIfOpen: vi.fn() } });
});

it('only prompts for manual sync, never opening Google or stacking dialogs', async () => {
	const open = vi.spyOn(DriveSetupModal.prototype, 'open');
	const authorize = vi.spyOn(GoogleAuthManager.prototype, 'authorizeDesktop');
	await plugin.triggerSync({ manual: false });
	expect(open).not.toHaveBeenCalled();
	await plugin.triggerSync({ manual: true });
	await plugin.triggerSync({ manual: true, forceFullScan: true });
	expect(open).toHaveBeenCalledTimes(1);
	await buttons.get('Sign in with Google')!();
	expect(authorize).not.toHaveBeenCalled();
	expect(requestUrl).not.toHaveBeenCalled();
	expect(plugin.saveData).not.toHaveBeenCalled();
});

it('keeps edits in the dialog on failure and saves only after explicit sign-in without syncing', async () => {
	const authorize = vi.spyOn(GoogleAuthManager.prototype, 'authorizeDesktop')
		.mockRejectedValueOnce(new Error('Denied'))
		.mockResolvedValueOnce('token');
	await plugin.triggerSync({ manual: true });
	fields.get('Client ID')!(' example ');
	fields.get('Client secret')!(' secret ');
	expect(authorize).not.toHaveBeenCalled();
	await buttons.get('Sign in with Google')!();
	expect(plugin.settings.clientId).toBe('');
	expect(plugin.saveData).not.toHaveBeenCalled();
	await buttons.get('Sign in with Google')!();
	expect(plugin.settings).toMatchObject({ clientId: 'example', clientSecret: 'secret', refreshToken: 'token' });
	expect(plugin.saveData).toHaveBeenCalledTimes(1);
	expect(requestUrl).not.toHaveBeenCalled();
});

it('discards a pending sign-in when unloaded', async () => {
	vi.spyOn(GoogleAuthManager.prototype, 'authorizeDesktop').mockResolvedValue('late');
	await plugin.triggerSync({ manual: true });
	fields.get('Client ID')!('example');
	fields.get('Client secret')!('secret');
	const pending = buttons.get('Sign in with Google')!();
	plugin.onunload();
	await pending;
	expect(plugin.saveData).not.toHaveBeenCalled();
	expect(plugin.auth.hasCredentials()).toBe(false);
});

it('offers an import on mobile without desktop controls', async () => {
	const open = vi.spyOn(CredentialTransferModal.prototype, 'open').mockImplementation(() => {});
	vi.spyOn(Platform, 'isDesktopApp', 'get').mockReturnValue(false);
	await plugin.triggerSync({ manual: true });
	expect(buttons.has('Sign in with Google')).toBe(false);
	await buttons.get('Import JSON')!();
	expect(open).toHaveBeenCalledOnce();
	expect(requestUrl).not.toHaveBeenCalled();
});

it('preserves the current account if imported credentials cannot be saved', async () => {
	plugin.settings.clientId = 'current';
	const save = vi.spyOn(plugin, 'saveData').mockRejectedValueOnce(new Error('Unable to save'));
	const imported = { clientId: 'new', clientSecret: 'secret', refreshToken: 'token' };
	await expect(plugin.applyCredentials(imported)).rejects.toThrow('Unable to save');
	expect(plugin.settings.clientId).toBe('current');
	save.mockResolvedValueOnce(undefined);
	await plugin.applyCredentials(imported);
	expect(plugin.settings).toMatchObject(imported);
	expect(plugin.auth.hasCredentials()).toBe(true);
	expect(requestUrl).not.toHaveBeenCalled();
});

const desktopJson = JSON.stringify({ installed: { client_id: 'new-id', client_secret: 'new-secret' } });

it('loads a Google file into the existing form without changing the active account or signing in', async () => {
	const authorize = vi.spyOn(GoogleAuthManager.prototype, 'authorizeDesktop').mockResolvedValue('new-token');
	Object.assign(plugin.settings, { clientId: 'old-id', clientSecret: 'old-secret', refreshToken: 'old-token' });
	const before = { ...plugin.settings };
	plugin.openSetup();
	await buttons.get('Import JSON')!();
	fileInput.files = [new File([desktopJson], 'credentials.json')];
	await buttons.get('Import')!();
	expect(values.get('Client ID')).toBe('new-id');
	expect(values.get('Client secret')).toBe('new-secret');
	expect(plugin.settings).toEqual(before);
	expect(authorize).not.toHaveBeenCalled();
	expect(plugin.saveData).not.toHaveBeenCalled();
	await buttons.get('Sign in with Google')!();
	expect(plugin.settings).toMatchObject({ clientId: 'new-id', clientSecret: 'new-secret', refreshToken: 'new-token' });
	expect(requestUrl).not.toHaveBeenCalled();
});

it('accepts pasted Google JSON from settings without saving the draft on dismissal', async () => {
	plugin.importCredentials();
	pasteInput.value = desktopJson;
	await buttons.get('Import')!();
	expect(values.get('Client ID')).toBe('new-id');
	plugin.onunload();
	expect(plugin.saveData).not.toHaveBeenCalled();
	expect(requestUrl).not.toHaveBeenCalled();
});

it('restores a plugin export on mobile but refuses desktop client files', async () => {
	vi.spyOn(Platform, 'isDesktopApp', 'get').mockReturnValue(false);
	plugin.openSetup();
	await buttons.get('Import JSON')!();
	pasteInput.value = desktopJson;
	await buttons.get('Import')!();
	expect(plugin.saveData).not.toHaveBeenCalled();
	expect(values.has('Client ID')).toBe(false);
	const exported = { clientId: 'id', clientSecret: 'secret', refreshToken: 'token', oauthScope: 'drive', remoteFolderName: 'Notes' };
	pasteInput.value = JSON.stringify(exported);
	await buttons.get('Import')!();
	expect(plugin.settings).toMatchObject(exported);
	expect(plugin.saveData).toHaveBeenCalledOnce();
	expect(requestUrl).not.toHaveBeenCalled();
});

it('ignores the result of a file read after the user cancels', async () => {
	const open = vi.spyOn(DriveSetupModal.prototype, 'open');
	const modal = plugin.importCredentials();
	fileInput.files = [new File([desktopJson], 'credentials.json')];
	const pending = buttons.get('Import')!();
	modal.close();
	await pending;
	expect(open).not.toHaveBeenCalled();
	expect(plugin.saveData).not.toHaveBeenCalled();
});
