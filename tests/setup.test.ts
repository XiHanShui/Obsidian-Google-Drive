import { beforeEach, expect, it, vi } from 'vitest';
import { Platform, requestUrl, Setting, type App, type PluginManifest } from 'obsidian';
import GDriveVaultSyncPlugin from '../src/main';
import { GoogleAuthManager } from '../src/drive/auth';
import type { GDriveSettingTab } from '../src/ui/settings-tab';
import { DriveSetupModal } from '../src/ui/setup-modal';
import { CredentialTransferModal } from '../src/ui/modals';

let ribbon: () => void;
let settingsTab: GDriveSettingTab;
const messages: string[] = [];
const disabled = new Map<string, boolean>();
const buttons = new Map<string, () => Promise<void>>();
const fileInput = Object.assign(new EventTarget(), { files: [] as File[], value: '' });
const pasteInput = Object.assign(new EventTarget(), { value: '', type: '' });
const values = new Map<string, string>();
const fields = new Map<string, (value: string | boolean) => void | Promise<void>>();
vi.mock('obsidian', () => ({
	Plugin: class {
		constructor(public app: App, public manifest: PluginManifest) {}
		saveData = vi.fn();
		loadData = vi.fn();
		register() {}
		registerEvent() {}
		registerDomEvent() {}
		addCommand() {}
		addStatusBarItem() { return { addClass() {}, setText() {}, toggleClass() {} }; }
		addRibbonIcon(_icon: string, _title: string, click: () => void) { ribbon = click; }
		addSettingTab(tab: GDriveSettingTab) { settingsTab = tab; }
	},
	PluginSettingTab: class { constructor(public app: App) {} containerEl = { empty() { buttons.clear(); fields.clear(); } }; },
	Notice: class { constructor(text: string) { messages.push(text); } hide() {} },
	Platform: { get isDesktopApp() { return true; } },
	requireApiVersion: () => false,
	requestUrl: vi.fn(),
	Modal: class {
		constructor(public app: App) {}
		contentEl = {
			createEl(tag: string, options?: { text?: string; attr?: { type?: string } }): unknown {
				if (options?.text) messages.push(options.text);
				if (options?.attr?.type === 'file') return fileInput;
				if (tag === 'textarea' || tag === 'input') {
					pasteInput.type = options?.attr?.type ?? '';
					return pasteInput;
				}
				return this;
			},
			createDiv: () => ({ textContent: '' }),
			appendText: vi.fn(),
			querySelectorAll: () => [],
			empty: vi.fn(),
		};
		setTitle(title: string) { messages.push(title); }
		onOpen() {}
		onClose() {}
		open() { this.onOpen(); }
		close() { this.onClose(); }
	},
	Setting: class {
		label = '';
		inputEl = { setAttribute: vi.fn() };
		setName(label: string) { this.label = label; return this; }
		setDesc(text: string) { messages.push(text); return this; }
		setPlaceholder() { return this; }
		setClass() { return this; }
		addOption() { return this; }
		addDropdown(render: (d: this) => void) { render(this); return this; }
		addToggle(render: (t: this) => void) { render(this); return this; }
		addTextArea(render: (t: this) => void) { render(this); return this; }
		addText(render: (t: this) => void) { render(this); return this; }
		addButton(render: (b: this) => void) { render(this); return this; }
		setValue(value: string) { values.set(this.label, value); return this; }
		setButtonText(label: string) { return this.setName(label); }
		setCta() { return this; }
		setDisabled(value: boolean) { disabled.set(this.label, value); return this; }
		onChange(handler: (value: string | boolean) => void | Promise<void>) { fields.set(this.label, handler); }
		onClick(handler: () => Promise<void>) { buttons.set(this.label, handler); return this; }
	},
}));

function openSettings() {
	for (const row of settingsTab.getSettingDefinitions()) {
		const setting = new Setting(settingsTab.containerEl).setName(row.name);
		if (row.desc) setting.setDesc(row.desc);
		row.render(setting);
	}
}

let plugin: GDriveVaultSyncPlugin;
beforeEach(async () => {
	disabled.clear();
	messages.length = 0;
	vi.mocked(requestUrl).mockReset();
	buttons.clear();
	fields.clear();
	values.clear();
	fileInput.files = [];
	pasteInput.value = '';
	plugin = new GDriveVaultSyncPlugin({
		vault: { getName: () => 'Books', configDir: '.obsidian', adapter: { exists: async () => false } },
		workspace: { on() {}, onLayoutReady() {} },
	} as unknown as App, { id: 'test' } as PluginManifest);
	await plugin.onload();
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
	await fields.get('Client ID')!(' example ');
	await fields.get('Client secret')!(' secret ');
	expect(authorize).not.toHaveBeenCalled();
	await buttons.get('Sign in with Google')!();
	expect(plugin.settings.clientId).toBe('');
	expect(plugin.saveData).not.toHaveBeenCalled();
	google({ access_token: 'access' });
	google({ user: { permissionId: 'verified-id' } });
	await buttons.get('Sign in with Google')!();
	expect(plugin.saveData).not.toHaveBeenCalled();
	await buttons.get('Save connection')!();
	expect(plugin.settings).toMatchObject({ clientId: 'example', clientSecret: 'secret', refreshToken: 'token' });
	expect(plugin.saveData).toHaveBeenCalledTimes(1);
	expect(requestUrl).toHaveBeenCalledTimes(2);
});

it('discards a pending sign-in when unloaded', async () => {
	vi.spyOn(GoogleAuthManager.prototype, 'authorizeDesktop').mockResolvedValue('late');
	await plugin.triggerSync({ manual: true });
	await fields.get('Client ID')!('example');
	await fields.get('Client secret')!('secret');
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
	google({ access_token: 'access' });
	google({ user: { permissionId: 'verified-id' } });
	await buttons.get('Sign in with Google')!();
	expect(plugin.saveData).not.toHaveBeenCalled();
	await buttons.get('Save connection')!();
	expect(plugin.settings).toMatchObject({ clientId: 'new-id', clientSecret: 'new-secret', refreshToken: 'new-token' });
	expect(requestUrl).toHaveBeenCalledTimes(2);
});

it('accepts pasted Google JSON from settings without saving the draft on dismissal', async () => {
	openSettings();
	await buttons.get('Connection')!();
	await buttons.get('Import JSON')!();
	expect(pasteInput.type).toBe('password');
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
	expect(plugin.saveData).not.toHaveBeenCalled();
	google({ access_token: 'access' });
	google({ user: { permissionId: 'verified-id' } });
	await buttons.get('Verify account')!();
	await buttons.get('Save connection')!();
	expect(plugin.settings).toMatchObject(exported);
	expect(messages.join(' ')).toMatch(/Books.*verified-id/);
	expect(values.get('Remote folder name')).toBe('Notes');
	expect(buttons.has('Check folder')).toBe(true);
	await buttons.get('Later')!();
	expect(plugin.saveData).toHaveBeenCalledOnce();
	expect(requestUrl).toHaveBeenCalledTimes(2);
});

it('ignores the result of a file read after the user cancels', async () => {
	openSettings();
	await buttons.get('Connection')!();
	await buttons.get('Import JSON')!();
	fileInput.files = [new File([desktopJson], 'credentials.json')];
	const pending = buttons.get('Import')!();
	await buttons.get('Cancel')!();
	await pending;
	expect(values.get('Client ID')).not.toBe('new-id');
	expect(plugin.saveData).not.toHaveBeenCalled();
});

it('keeps the signed-in account active while drafting a permission change from settings', async () => {
	Object.assign(plugin.settings, { clientId: 'current', clientSecret: 'secret', refreshToken: 'saved' });
	openSettings();
	expect(fields.has('Refresh token')).toBe(false);
	expect(fields.has('Client secret')).toBe(false);
	await buttons.get('Connection')!();
	await buttons.get('Reconnect Google Drive')!();
	await fields.get('Drive access scope')!('drive');
	expect(messages.join(' ')).toMatch(/full access.*all files/i);
	expect(plugin.settings).toMatchObject({ oauthScope: 'drive.file', refreshToken: 'saved' });
	expect(plugin.auth.hasCredentials()).toBe(true);
	expect(plugin.saveData).not.toHaveBeenCalled();
	expect(requestUrl).not.toHaveBeenCalled();
});

it('uses the same setup from the ribbon and settings and exports only complete private credentials', async () => {
	ribbon();
	expect(messages).toContain('Connect Google Drive');
	plugin.onunload();
	await plugin.onload();
	openSettings();
	await buttons.get('Connection')!();
	expect(disabled.get('Export JSON')).toBe(true);
	await buttons.get('Connect Google Drive')!();
	expect(messages.filter(m => m === 'Connect Google Drive')).toHaveLength(2);
	plugin.onunload();
	await plugin.onload();
	Object.assign(plugin.settings, { clientId: 'current', clientSecret: 'secret', refreshToken: 'saved' });
	openSettings();
	await buttons.get('Connection')!();
	await buttons.get('Export JSON')!();
	expect(messages.join(' ')).toMatch(/private/i);
	expect(pasteInput.value).toBe('');
	const writeText = vi.fn();
	vi.stubGlobal('navigator', { clipboard: { writeText } });
	try {
		await buttons.get('Copy to clipboard')!();
		expect(JSON.parse(writeText.mock.calls[0]![0] as string)).toEqual({
			clientId: 'current', clientSecret: 'secret', refreshToken: 'saved',
			oauthScope: 'drive.file', remoteFolderName: 'Books',
		});
	} finally {
		vi.unstubAllGlobals();
	}
});

it('reopens setup on a failed token refresh without logging the authorization response', async () => {
	Object.assign(plugin.settings, { clientId: 'current', clientSecret: 'secret', refreshToken: 'saved' });
	vi.mocked(requestUrl).mockResolvedValueOnce({ status: 400, text: 'raw authorization response' } as Awaited<ReturnType<typeof requestUrl>>);
	await plugin.triggerSync({ manual: true });
	expect(messages).toContain('Reconnect Google Drive');
	expect(plugin.store.getLogs().map(l => l.message).join()).not.toContain('raw authorization response');
	expect(plugin.settings.refreshToken).toBe('saved');
});

it('describes only supported mobile input and never discloses malformed pasted JSON', async () => {
	vi.spyOn(Platform, 'isDesktopApp', 'get').mockReturnValue(false);
	openSettings();
	await buttons.get('Connection')!();
	await buttons.get('Import JSON')!();
	for (const json of [desktopJson, 'malformed-private-json', '{}']) {
		pasteInput.value = json;
		await buttons.get('Import')!();
	}
	expect(messages.join(' ')).not.toMatch(/desktop client|malformed-private-json/i);
	expect(messages.join(' ')).toMatch(/signed-in.*plugin export/i);
	expect(plugin.saveData).not.toHaveBeenCalled();
});

const original = { clientId: 'old', clientSecret: 'old-secret', refreshToken: 'old-token' };
const replacement = {
	clientId: 'new', clientSecret: 'new-secret', refreshToken: 'new-token',
	oauthScope: 'drive', remoteFolderName: 'New notes',
};

function google(json: object) {
	vi.mocked(requestUrl).mockResolvedValueOnce({ status: 200, json } as Awaited<ReturnType<typeof requestUrl>>);
}

it('verifies an imported account and only replaces the prior one after confirmation and successful save', async () => {
	Object.assign(plugin.settings, original);
	openSettings();
	await buttons.get('Connection')!();
	await buttons.get('Import JSON')!();
	pasteInput.value = JSON.stringify(replacement);
	await buttons.get('Import')!();
	expect(messages.join(' ')).toMatch(/plugin export.*New notes.*full access/i);
	expect(plugin.saveData).not.toHaveBeenCalled();
	expect(requestUrl).not.toHaveBeenCalled();
	vi.mocked(requestUrl).mockRejectedValueOnce(new Error('sensitive token'));
	await buttons.get('Verify account')!();
	expect(messages.join(' ')).not.toContain('sensitive token');
	expect(plugin.settings).toMatchObject(original);
	google({ access_token: 'access', refresh_token: 'rotated' });
	google({ user: { permissionId: 'verified-id' } });
	await buttons.get('Verify account')!();
	expect(messages.join(' ')).toMatch(/verified-id/);
	expect(plugin.saveData).not.toHaveBeenCalled();
	vi.mocked(plugin.saveData).mockRejectedValueOnce(new Error('raw-save-error'));
	await buttons.get('Save connection')!();
	expect(messages.join(' ')).not.toContain('raw-save-error');
	expect(plugin.settings).toMatchObject(original);
	google({ access_token: 'old-access' });
	expect(await plugin.auth.getAccessToken()).toBe('old-access');
	const lastRequest = vi.mocked(requestUrl).mock.calls.at(-1)?.[0];
	expect(typeof lastRequest !== 'string' && lastRequest?.body).toContain('refresh_token=old-token');
	await buttons.get('Save connection')!();
	expect(plugin.settings).toMatchObject({ ...replacement, refreshToken: 'rotated' });
	expect(requestUrl).toHaveBeenCalledTimes(4);
});

it('preserves the old connection when cancelling a verified replacement', async () => {
	Object.assign(plugin.settings, original);
	openSettings();
	await buttons.get('Connection')!();
	await buttons.get('Import JSON')!();
	pasteInput.value = JSON.stringify(replacement);
	await buttons.get('Import')!();
	google({ access_token: 'access' });
	google({ user: { permissionId: 'verified-id' } });
	await buttons.get('Verify account')!();
	await buttons.get('Cancel')!();
	expect(plugin.settings).toMatchObject(original);
	expect(plugin.auth.hasCredentials()).toBe(true);
	expect(plugin.saveData).not.toHaveBeenCalled();
});

it('keeps sync out of a pending account save and blocks a second submission', async () => {
	Object.assign(plugin.settings, original);
	openSettings();
	await buttons.get('Connection')!();
	await buttons.get('Import JSON')!();
	pasteInput.value = JSON.stringify(replacement);
	await buttons.get('Import')!();
	google({ access_token: 'access' });
	google({ user: { permissionId: 'verified-id' } });
	await buttons.get('Verify account')!();
	let finish!: () => void;
	vi.mocked(plugin.saveData).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
	const saving = buttons.get('Save connection')!();
	expect(plugin.settings).toMatchObject(original);
	await plugin.triggerSync({ manual: false });
	expect(requestUrl).toHaveBeenCalledTimes(2);
	await buttons.get('Save connection')!();
	expect(plugin.saveData).toHaveBeenCalledOnce();
	finish();
	await saving;
	expect(plugin.settings).toMatchObject(replacement);
});

it.each([true, false])('keeps setup and grouped navigation compact on desktop = %s', async desktop => {
	vi.spyOn(Platform, 'isDesktopApp', 'get').mockReturnValue(desktop);
	const pausedPaths = Array.from({ length: 350 }, (_, n) => 'drafts/' + n + '.md');
	vi.mocked(plugin.loadData).mockResolvedValue({ settingsVersion: 2, pausedPaths });
	plugin.onunload();
	await plugin.onload();
	openSettings();
	expect(buttons.has('Connect Google Drive')).toBe(true);
	expect(buttons.has('Export JSON')).toBe(false);
	expect(buttons.has('Reset local index')).toBe(false);
	expect(fields.size).toBe(0);
	expect(messages.join(' ')).not.toContain('drafts/');
	await buttons.get('Paused paths')!();
	expect(messages.join(' ')).toContain('drafts/349.md');
	await buttons.get('Back to overview')!();
	await buttons.get('Sync content')!();
	expect(fields.has('Sync Markdown notes')).toBe(true);
	expect(fields.has('Sync attachments and other files')).toBe(true);
	expect(fields.has('Sync Obsidian configuration directory')).toBe(true);
	await buttons.get('Back to overview')!();
	await buttons.get('Maintenance')!();
	expect(buttons.has('Reset local index')).toBe(true);
	expect(buttons.has('Quick check')).toBe(true);
	expect(requestUrl).not.toHaveBeenCalled();
	expect(plugin.saveData).not.toHaveBeenCalled();
});

it('keeps the edit delay inactive until enabled and preserves independent triggers after reload', async () => {
	const saved = {
		settingsVersion: 2, autoSync: false, autoSyncDelaySec: 27, pollIntervalMin: 5, syncOnFocus: false, syncOnStartup: true,
	};
	vi.mocked(plugin.loadData).mockImplementation(async () => structuredClone(saved));
	vi.mocked(plugin.saveData).mockImplementation(async data => { Object.assign(saved, data); });
	const delay = 'Auto sync delay (seconds)';
	const reload = async () => {
		plugin.onunload();
		await plugin.onload();
		openSettings();
		await buttons.get('Automatic triggers')!();
	};
	await reload();
	expect(disabled.get(delay)).toBe(true);
	expect(values.get(delay)).toBe('27');
	const edit = 'Auto sync after local edits';
	await fields.get(edit)!(true);
	expect(disabled.get(delay)).toBe(false);
	await fields.get(delay)!('30');
	await fields.get(edit)!(false);
	await reload();
	expect(disabled.get(delay)).toBe(true);
	expect(values.get(delay)).toBe('30');
	expect(values.get('Sync on startup')).toBe(true);
	expect(values.get('Sync on window focus')).toBe(false);
	expect(values.get('Background poll interval (minutes)')).toBe('5');
	expect(values.get('Adaptive polling')).toBe(true);
	expect(disabled.get('Adaptive polling')).toBe(false);
});

it('supports 3 to 600 second edit delays, defaults adaptive polling on legacy data, and preserves fixed-interval opt-out', async () => {
	const saved: Record<string, unknown> = {
		settingsVersion: 2,
		autoSync: true,
		autoSyncDelaySec: 3,
		pollIntervalMin: 0,
	};
	vi.mocked(plugin.loadData).mockImplementation(async () => structuredClone(saved));
	vi.mocked(plugin.saveData).mockImplementation(async data => { Object.assign(saved, data); });
	const reload = async () => {
		plugin.onunload();
		await plugin.onload();
		openSettings();
		await buttons.get('Automatic triggers')!();
	};
	await reload();
	expect(plugin.settings.autoSyncDelaySec).toBe(3);
	expect(plugin.settings.adaptivePolling).toBe(true);
	expect(disabled.get('Adaptive polling')).toBe(true);
	await fields.get('Auto sync delay (seconds)')!('600');
	expect(plugin.settings.autoSyncDelaySec).toBe(600);
	await fields.get('Auto sync delay (seconds)')!('2');
	expect(plugin.settings.autoSyncDelaySec).toBe(600);
	await fields.get('Auto sync delay (seconds)')!('601');
	expect(plugin.settings.autoSyncDelaySec).toBe(600);
	await fields.get('Background poll interval (minutes)')!('5');
	expect(disabled.get('Adaptive polling')).toBe(false);
	await fields.get('Adaptive polling')!(false);
	await reload();
	expect(plugin.settings.adaptivePolling).toBe(false);
	expect(values.get('Adaptive polling')).toBe(false);
	expect(disabled.get('Adaptive polling')).toBe(false);
	expect(values.get('Auto sync delay (seconds)')).toBe('600');
});

it.each([
	{ pausedPaths: null, configGroups: null },
	{ pausedPaths: ['notes//a.md', 12], configGroups: ['bookmarks', null] },
	{ pausedPaths: 'notes/a.md', configGroups: 'bookmarks' },
])('holds automation and keeps only valid exclusions and preference groups on a damaged settings file', async invalid => {
	vi.mocked(plugin.loadData).mockResolvedValue({
		settingsVersion: 2, autoSync: true, syncConfigDir: true, ...invalid,
	});
	plugin.onunload();
	await plugin.onload();
	openSettings();
	expect(messages.join(' ')).toMatch(/paused.*sync content.*paused paths/i);
	expect(plugin.settings.automaticPause).toBe('manual');
	expect(plugin.settings.autoSync).toBe(true);
	expect(plugin.settings.pausedPaths).toEqual(Array.isArray(invalid.pausedPaths) ? ['notes/a.md'] : []);
	await buttons.get('Sync content')!();
	expect(values.get('Hotkeys')).toBe(false);
	expect(values.get('Bookmarks and starred items')).toBe(Array.isArray(invalid.configGroups));
	expect(plugin.saveData).not.toHaveBeenCalled();
});

it('keeps the effective schedule and filters on rejected settings saves and allows retry', async () => {
	vi.mocked(plugin.saveData).mockRejectedValueOnce(new Error('disk full'));
	openSettings();
	await buttons.get('Automatic triggers')!();
	const edit = 'Auto sync after local edits';
	await fields.get(edit)!(true);
	expect(messages.join(' ')).toMatch(/could not save.*storage/i);
	expect(disabled.get('Auto sync delay (seconds)')).toBe(true);
	expect(plugin.settings.autoSync).toBe(false);
	await fields.get(edit)!(true);
	expect(plugin.settings.autoSync).toBe(true);
	await buttons.get('Back to overview')!();
	await buttons.get('Sync content')!();
	vi.mocked(plugin.saveData).mockRejectedValueOnce(new Error('disk full'));
	await fields.get('Additional ignore patterns')!('drafts/**');
	expect(plugin.settings.ignorePatterns).toBe('');
});
