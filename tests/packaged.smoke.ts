import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { afterEach, expect, it, vi } from 'vitest';
import { TFile, TFolder, type App, type PluginManifest, type RequestUrlParam } from 'obsidian';
import { createInMemoryEnv } from './vault';

vi.mock('obsidian', () => ({ TFile: class {}, TFolder: class {} }));

const manifest = JSON.parse(readFileSync('manifest.json', 'utf8')) as PluginManifest;
const dir = '.obsidian/plugins/gdrive-vault-sync-xhs/';
const statePath = dir + 'local-state.json';
const cursorPath = dir + 'local-cursor.json';
const note = {
	id: 'note', name: 'note.md', mimeType: 'text/markdown', parents: ['folder'],
	modifiedTime: '2026-01-01T00:00:00Z', md5Checksum: '900150983cd24fb0d6963f7d28e17f72', size: '3',
};

afterEach(() => vi.useRealTimers());

function host(files: Record<string, string> = {}) {
	vi.useFakeTimers();
	const { app, adapter } = createInMemoryEnv(files, []);
	const commands = new Map<string, () => void>();
	const listeners = new Map<string, (event?: { path: string }) => void>();
	const buttons = new Map<string, () => void>();
	const messages: string[] = [];
	const cursors: string[] = [];
	const unexpected: string[] = [];
	const requests: string[] = [];
	const settings = {
		settingsVersion: 2, clientId: 'demo', clientSecret: 'sample', refreshToken: 'fixture',
		remoteFolderName: 'Demo', oauthScope: 'drive.file', ignorePatterns: 'private.md',
		autoSync: true, autoSyncDelaySec: 12, pollIntervalMin: 3, syncOnFocus: true, syncOnStartup: true,
	};
	function on(name: string, fn: () => void) {
		expect(listeners.has(name), name).toBe(false);
		listeners.set(name, fn);
		return () => listeners.delete(name);
	}
	Object.assign(app.vault, { on });
	Object.assign(app, { workspace: { on, onLayoutReady: (fn: () => void) => fn() } });

	class Element {
		toggleClass() {}
		addClass() {}
		setText(text: string) { messages.push(text); }
		createEl(_tag: string, options?: { text?: string }) {
			if (options?.text) messages.push(options.text);
			return new Element();
		}
		createDiv() { return new Element(); }
	}

	const obsidian = {
		TFile, TFolder, Platform: { isDesktopApp: true },
		Plugin: class {
			cleanup: (() => void)[] = [];
			constructor(public app: App, public manifest: PluginManifest) {}
			loadData() { return structuredClone(settings); }
			saveData(data: object) { Object.assign(settings, data); }
			register(clean: () => void) { this.cleanup.push(clean); }
			registerEvent(clean: () => void) { this.register(clean); }
			registerDomEvent(_el: unknown, name: string, fn: () => void) { this.register(on(name, fn)); }
			addCommand({ id, callback }: { id: string; callback: () => void }) {
				expect(commands.has(id), id).toBe(false);
				commands.set(id, callback);
				this.register(() => commands.delete(id));
			}
			addRibbonIcon() { return new Element(); }
			addStatusBarItem() { return new Element(); }
			addSettingTab() {}
			onunload() {}
			unload() { this.onunload(); this.cleanup.forEach(clean => clean()); }
		},
		PluginSettingTab: class {},
		Notice: class {
			constructor(text: string) { messages.push(text); }
			hide() {}
			setMessage() {}
		},
		Modal: class {
			contentEl = new Element();
			setTitle(title: string) { messages.push(title); }
			onOpen() {}
			onClose() {}
			open() { buttons.clear(); this.onOpen(); }
			close() { buttons.clear(); this.onClose(); }
		},
		Setting: class {
			label = '';
			addButton(render: (button: this) => void) { render(this); return this; }
			setButtonText(label: string) { this.label = label; return this; }
			setCta() { return this; }
			onClick(fn: () => void) { buttons.set(this.label, fn); return this; }
		},
		async requestUrl({ url, method = 'GET', body }: RequestUrlParam) {
			const { pathname, searchParams } = new URL(url);
			requests.push(searchParams.get('alt') === 'media' ? pathname + '?alt=media' : pathname);
			const ok = (json: object) => ({ status: 200, json });
			if (pathname === '/token' && method === 'POST' && typeof body === 'string') {
				const params = new URLSearchParams(body);
				if (params.get('client_id') === 'demo' && params.get('client_secret') === 'sample' &&
					params.get('refresh_token') === 'fixture') return ok({ access_token: 'sample', expires_in: 3600 });
			}
			if (method === 'GET') {
				switch (pathname) {
					case '/drive/v3/about': return ok({ user: { permissionId: 'account' } });
					case '/drive/v3/files':
						return ok({ files: searchParams.get('q')?.includes('appProperties') ? [{ id: 'folder' }] : [note] });
					case '/drive/v3/files/folder': return ok({ id: 'folder', mimeType: 'application/vnd.google-apps.folder' });
					case '/drive/v3/files/note': return searchParams.get('alt') === 'media'
						? { status: 200, arrayBuffer: new TextEncoder().encode('abc').buffer } : ok(note);
					case '/drive/v3/changes/startPageToken': return ok({ startPageToken: 'initial' });
					case '/drive/v3/changes':
						cursors.push(searchParams.get('pageToken')!);
						return ok({ changes: [], newStartPageToken: 'next' });
				}
			}
			unexpected.push(method + ' ' + pathname);
			return { status: 400, json: {} };
		},
	};
	const module = { exports: {} as typeof import('../src/main') };
	// 只给生产包注入宿主 API，不提供网络、文件系统和插件内部模块。
	runInNewContext(readFileSync('main.js', 'utf8'), {
		module, require(name: string) {
			if (name !== 'obsidian') throw new Error(name);
			return obsidian;
		},
		window: { setInterval, clearInterval, setTimeout, clearTimeout },
		document: { visibilityState: 'visible' }, URL, URLSearchParams, TextEncoder, TextDecoder, AbortController,
	});
	const flush = () => vi.advanceTimersByTimeAsync(0);
	async function load() {
		expect(manifest.id).toBe('gdrive-vault-sync-xhs');
		const plugin = new module.exports.default(app as unknown as App, manifest);
		await plugin.onload();
		await flush();
		for (const id of ['preview-sync', 'check-sync-health', 'sync-now', 'full-rescan-sync', 'open-sync-log'])
			expect(commands.has(id), id).toBe(true);
		for (const name of ['file-menu', 'focus', 'visibilitychange', 'create', 'modify', 'delete', 'rename'])
			expect(listeners.has(name), name).toBe(true);
		expect(vi.getTimerCount()).toBe(1);
		return () => {
			plugin.unload();
			expect([commands.size, listeners.size, vi.getTimerCount()]).toEqual([0, 0, 0]);
			expect(unexpected).toEqual([]);
		};
	}
	async function select(label: string) {
		const action = commands.get(label) ?? buttons.get(label);
		expect(action, label + ' · ' + messages.join(' / ')).toBeDefined();
		action!();
		await flush();
	}
	return { load, select, adapter, requests, cursors, settings, messages, listeners };
}

it('cancels setup, receives a note and holds automatic sync across reload until explicit approval', async () => {
	const { load, select, adapter, requests, cursors, messages } = host({ 'private.md': 'local' });
	const unload = await load();
	await select('preview-sync');
	await select('Cancel');
	expect(await adapter.exists(statePath)).toBe(false);
	expect(await adapter.exists('note.md')).toBe(false);
	await select('sync-now');
	await select('Receive only');
	expect(await adapter.read('note.md')).toBe('abc');
	const held = await adapter.read(statePath);
	unload();

	const stop = await load();
	await vi.advanceTimersByTimeAsync(180000);
	expect(cursors).toEqual([]);
	expect(await adapter.read(statePath)).toBe(held);
	await select('sync-now');
	await select('Enable two-way sync');
	const before = cursors.length;
	await vi.advanceTimersByTimeAsync(180000);
	expect(cursors).toHaveLength(before + 1);
	expect(requests.filter(path => path.endsWith('/note?alt=media'))).toHaveLength(1);
	expect(messages).toContain('Set up this vault');
	expect(await adapter.read('private.md')).toBe('local');
	stop();
});

// 0.1.0 持久化格式，快照与增量游标通过 revision 配对。
function upgrade(verified: boolean) {
	const snapshot = JSON.stringify({
		version: 2, revision: 'saved', rootFolderId: 'folder', changesPageToken: 'older', lastSyncAt: 1000,
		target: verified ? {
			clientId: 'demo', accountId: 'account', vaultName: 'TestVault', folderName: 'Demo', scope: 'drive.file',
		} : undefined,
		base: { 'note.md': ['note', 1000] },
		remoteNodes: { note: {
			id: 'note', parentId: 'folder', type: 'file', name: 'note.md', size: 3, trashed: false,
			md5: note.md5Checksum, modifiedTime: note.modifiedTime,
		} },
	});
	const cursor = JSON.stringify({ revision: 'saved', changesPageToken: 'current', lastSyncAt: 2000 });
	const fixture = host({ 'note.md': 'abc', 'private.md': 'local', [statePath]: snapshot, [cursorPath]: cursor });
	return { ...fixture, snapshot, cursor };
}

it('uses the verified 0.1.0 target and cursor, retaining exclusions and configured triggers', async () => {
	const { load, adapter, settings, snapshot, listeners, cursors, requests } = upgrade(true);
	const original = structuredClone(settings);
	const stop = await load();
	expect(cursors).toEqual(['current']);
	expect(requests).not.toContain('/drive/v3/files');
	listeners.get('focus')!();
	await vi.advanceTimersByTimeAsync(0);
	expect(cursors).toEqual(['current', 'next']);
	listeners.get('modify')!({ path: 'note.md' });
	await vi.advanceTimersByTimeAsync(11999);
	expect(cursors).toHaveLength(2);
	await vi.advanceTimersByTimeAsync(1);
	expect(cursors).toHaveLength(3);
	expect(await adapter.read(statePath)).toBe(snapshot);
	expect(settings).toEqual(original);
	expect(await adapter.read('private.md')).toBe('local');
	stop();
});

it('requires manual review for an unverified binding without looking up a replacement folder', async () => {
	const { load, select, adapter, messages, requests, snapshot, cursor } = upgrade(false);
	const stop = await load();
	await select('sync-now');
	expect(messages.join(' ')).toMatch(/check your account and folder/i);
	expect(requests.filter(path => path.startsWith('/drive/v3/files') || path.includes('/changes'))).toEqual([]);
	expect(await adapter.read(statePath)).toBe(snapshot);
	expect(await adapter.read(cursorPath)).toBe(cursor);
	expect(await adapter.read('note.md')).toBe('abc');
	stop();
});

it('previews an offline edit after upgrade without merging or advancing the checkpoint', async () => {
	const { load, select, adapter, settings, messages, cursors, snapshot, cursor } = upgrade(true);
	settings.syncOnStartup = false;
	await adapter.write('note.md', 'edited offline before upgrade');
	const stop = await load();
	expect(cursors).toEqual([]);
	await select('preview-sync');
	expect(messages.join(' ')).toMatch(/update on drive/i);
	await select('Cancel');
	expect(cursors).toEqual(['current']);
	expect(await adapter.read('note.md')).toBe('edited offline before upgrade');
	expect(await adapter.read(statePath)).toBe(snapshot);
	expect(await adapter.read(cursorPath)).toBe(cursor);
	stop();
});

it('keeps a paused path on dismissal and reviews a missing shared version before resuming', async () => {
	const { load, select, adapter, settings, listeners, messages } = upgrade(true);
	settings.syncOnStartup = false;
	const saved = JSON.parse(await adapter.read(statePath)) as { base: object };
	saved.base = {};
	await adapter.write(statePath, JSON.stringify(saved));
	const menu = async (label: string) => {
		const actions = new Map<string, () => void>();
		const item = {
			title: '', setSection() { return this; }, setIcon() { return this; },
			setTitle(title: string) { this.title = title; return this; },
			onClick(fn: () => void) { actions.set(this.title, fn); },
		};
		const open = listeners.get('file-menu') as unknown as (menu: object, file: TFile) => void;
		open({ addItem: (render: (i: typeof item) => void) => render(item) }, Object.assign(new TFile(), { path: 'note.md' }));
		expect(actions.has(label)).toBe(true);
		actions.get(label)!();
		await vi.advanceTimersByTimeAsync(0);
	};
	const stop = await load();
	await menu('Pause Drive sync for this path');
	expect(messages.join(' ')).toMatch(/renam/i);
	await menu('Resume Drive sync for this path');
	expect(messages.join(' ')).toMatch(/no shared version/i);
	expect(settings).toMatchObject({ pausedPaths: ['note.md'] });
	await select('Cancel');
	stop();
	const unload = await load();
	await menu('Resume Drive sync for this path');
	await select('Resume and sync');
	expect(settings).toMatchObject({ pausedPaths: [] });
	expect(await adapter.read('note.md')).toBe('abc');
	unload();
});
