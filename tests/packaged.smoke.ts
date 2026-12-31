import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { afterEach, expect, it, vi } from 'vitest';
import { TFile, TFolder, type App, type PluginManifest, type RequestUrlParam } from 'obsidian';
import { createInMemoryEnv } from './vault';
import type { DriveApiFile, DriveChangeItem } from '../src/drive/tree';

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
	const { app, adapter, folders } = createInMemoryEnv(files, []);
	const commands = new Map<string, () => void>();
	const listeners = new Map<string, (event?: { path: string }) => void>();
	const buttons = new Map<string, () => void>();
	let settingsTab: import('../src/ui/settings-tab').GDriveSettingTab;
	const commandNames = new Map<string, string>();
	let dismiss: () => void;
	const messages: string[] = [];
	const active = new Map<object, string>();
	const progress: string[] = [];
	const cursors: string[] = [];
	const unexpected: string[] = [];
	const requests: string[] = [];
	const driveIO: { method: string; sent: number; received: number }[] = [];
	const details: Element[] = [];
	const writes = new Map<string, string>();
	const remote = { ...note, version: '1' };
	const account = { permissionId: 'account' };
	const uploads: string[] = [];
	const drive = {
		badListing: false, failedPath: '', moreChanges: false, failUpdate: false, allowUpload: false, failUpload: false, tagged: true, byName: [] as string[], empty: false,
		folderName: 'Renamed library', created: [] as string[],
		emptyFolder: false, onDownload: () => {}, inaccessible: false,
	};
	const tree = {
		media: new Map<string, string>(), interrupt: '',
		wait: undefined as Promise<void> | undefined, items: [] as DriveApiFile[], trash: [] as string[], changes: [] as DriveChangeItem[], deny: '',
	};
	const settings = {
		settingsVersion: 2, syncConfigDir: false, clientId: 'demo', clientSecret: 'sample', refreshToken: 'fixture',
		remoteFolderName: 'Demo', oauthScope: 'drive.file', ignorePatterns: 'private.md',
		autoSync: true, autoSyncDelaySec: 12, pollIntervalMin: 3, syncOnFocus: true, syncOnStartup: true,
	};
	function on(name: string, fn: () => void) {
		expect(listeners.has(name), name).toBe(false);
		listeners.set(name, fn);
		return () => listeners.delete(name);
	}
	Object.assign(app.vault, { on });
	const opened: [string, string][] = [];
	function getLeaf(mode: string) {
		return { openFile: async (file: TFile) => { opened.push([mode, file.path]); } };
	}
	Object.assign(app, { workspace: { on, getLeaf, onLayoutReady: (fn: () => void) => fn() } });

	class Element {
		empty() { buttons.clear(); details.length = 0; }
		open = false;
		onclick?: () => void;
		remove() {}
		ontoggle?: () => void;
		querySelector() { return null; }
		toggleClass() {}
		addClass() {}
		setText(text: string) { messages.push(text); }
		createEl(_tag: string, options?: { text?: string }) {
			if (options?.text) messages.push(options.text);
			const child = new Element();
			if (_tag === 'details') details.push(child);
			if (_tag === 'button' && options?.text) buttons.set(options.text, () => child.onclick?.());
			return child;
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
			addCommand({ id, name, callback }: { id: string; name: string; callback: () => void }) {
				commandNames.set(id, name);
				expect(commands.has(id), id).toBe(false);
				commands.set(id, callback);
				this.register(() => commands.delete(id));
			}
			addRibbonIcon(_icon: string, title: string, action: () => void) {
				this.register(on(title, action));
				return new Element();
			}
			addStatusBarItem() { return new Element(); }
			addSettingTab(tab: typeof settingsTab) { settingsTab = tab; }
			onunload() {}
			unload() { this.onunload(); this.cleanup.forEach(clean => clean()); }
		},
		requireApiVersion: () => true,
		PluginSettingTab: class { constructor(public app: App) {} containerEl = {}; update() {} },
		Notice: class {
			constructor(text: string, duration?: number) {
				messages.push(text);
				if (duration === 0) {
					active.set(this, text);
					progress.push(text);
				}
			}
			hide() { active.delete(this); }
			setMessage(text: string) {
				if (active.has(this)) {
					active.set(this, text);
					progress.push(text);
				}
			}
		},
		Modal: class {
			constructor(public app: App) {}
			contentEl = new Element();
			setTitle(title: string) { messages.push(title); }
			onOpen() {}
			onClose() {}
			open() { buttons.clear(); details.length = 0; dismiss = () => this.close(); this.onOpen(); }
			close() { buttons.clear(); this.onClose(); }
		},
		Setting: class {
			descEl = new Element();
			setDesc(text: string) { messages.push(text); return this; }
			label = '';
			addButton(render: (button: this) => void) { render(this); return this; }
			setButtonText(label: string) { this.label = label; return this; }
			setCta() { return this; }
			setClass() { return this; }
			onClick(fn: () => void) { buttons.set(this.label, fn); return this; }
		},
		async requestUrl({ url, method = 'GET', body }: RequestUrlParam) {
			const { pathname, searchParams } = new URL(url);
			requests.push(searchParams.get('alt') === 'media' ? pathname + '?alt=media' : pathname);
			const io = { method, sent: typeof body === 'string' ? Buffer.byteLength(body) : body?.byteLength ?? 0, received: 0 };
			if (pathname.includes('/drive/v3/')) driveIO.push(io);
			const ok = (json: object) => {
				io.received = Buffer.byteLength(JSON.stringify(json));
				return { status: 200, json };
			};
			const media = (text: string) => {
				const arrayBuffer = new TextEncoder().encode(text).buffer;
				io.received = arrayBuffer.byteLength;
				return { status: 200, arrayBuffer };
			};
			if (pathname === '/token' && method === 'POST' && typeof body === 'string') {
				const params = new URLSearchParams(body);
				if (params.get('client_id') === 'demo' && params.get('client_secret') === 'sample' &&
					params.get('refresh_token') === 'fixture') return ok({ access_token: 'sample', expires_in: 3600 });
			}
			if (method === 'POST' && pathname === '/drive/v3/files' && typeof body === 'string') {
				const { name, id } = JSON.parse(body) as { name: string; id: string };
				drive.created.push(name);
				return ok({ id });
			}
			if (pathname === drive.failedPath)
				return { status: pathname.endsWith('/changes') ? 410 : 403, text: 'token=fixture' };
			if (tree.items.length && pathname.startsWith('/drive/v3/files')) {
				const query = searchParams.get('q') ?? '';
				if (query.includes('in parents') && !query.includes('appProperties'))
					return ok({ files: tree.items.filter(f => !f.trashed && query.includes("'" + f.parents![0] + "' in parents")) });
				const item = tree.items.find(f => pathname === '/drive/v3/files/' + f.id);
				if (item && method === 'GET' && searchParams.get('alt') === 'media') {
					if (tree.interrupt === item.id) return { status: 403, text: 'Download denied' };
					return media(tree.media.get(item.name) ?? (item.id === 'second' ? 'def' : 'abc'));
				}
				if (item && method === 'GET') return ok(item);
				if (item && method === 'PATCH' && body === '{"trashed":true}') {
					if (item.id === tree.deny) return { status: 404, text: 'File not found' };
					tree.trash.push(item.id);
					if (tree.wait) await tree.wait;
					item.trashed = true;
					return ok(item);
				}
			}
			if (method === 'GET') {
				switch (pathname) {
					case '/drive/v3/about': return ok({ user: account });
					case '/drive/v3/files/generateIds': return ok({ ids: ['copy'] });
					case '/drive/v3/files':
						if (drive.badListing) return { status: 200, get json() { throw new SyntaxError('Invalid response token=fixture'); } };
						if (searchParams.get('q')?.includes('appProperties')) return ok({ files: drive.tagged ? [{ id: 'folder' }] : [] });
						if (searchParams.get('q')?.includes("'root' in parents")) return ok({ files: drive.byName.map(id => ({ id })) });
						if (drive.empty) return ok({ files: [] });
						if (drive.emptyFolder) {
							return ok({ files: searchParams.get('q')?.includes("'empty' in parents") ? [] : [
								remote, { id: 'empty', name: 'Empty', parents: ['folder'], mimeType: 'application/vnd.google-apps.folder' },
							] });
						}
						return ok({ files: remote.parents[0] === 'folder' || searchParams.get('q')?.includes("'config' in parents") ? [remote]
							: [{ id: 'config', name: '.obsidian', mimeType: 'application/vnd.google-apps.folder', parents: ['folder'] }] });
					case '/drive/v3/files/copy': return ok({ id: 'copy', name: 'Demo', mimeType: 'application/vnd.google-apps.folder' });
					case '/drive/v3/files/folder': return ok({ id: 'folder', name: drive.folderName, mimeType: 'application/vnd.google-apps.folder' });
					case '/drive/v3/files/note':
						if (drive.inaccessible) return { status: 403, text: 'token=fixture' };
						if (searchParams.get('alt') !== 'media') return ok(remote);
						drive.onDownload();
						return media('abc');
					case '/drive/v3/changes/startPageToken': return ok({ startPageToken: 'initial' });
					case '/drive/v3/changes':
						cursors.push(searchParams.get('pageToken')!);
						if (drive.moreChanges && searchParams.get('pageToken') === 'current') return ok({ nextPageToken: 'second-page' });
						if (!searchParams.get('fields')?.includes('changes(')) return ok({ newStartPageToken: 'next' });
						return ok({ changes: tree.changes, newStartPageToken: 'next' });
				}
			}
			if (drive.allowUpload && ((method === 'POST' && pathname === '/upload/drive/v3/files') ||
				(method === 'PATCH' && pathname === '/upload/drive/v3/files/note'))) {
				const parts = new TextDecoder().decode(body as ArrayBuffer).split('\r\n\r\n');
				const metadata = JSON.parse(parts[1]!.split('\r\n')[0]!) as { name?: string; id?: string };
				const content = parts[2]!.split('\r\n--')[0]!;
				uploads.push(content);
				if (drive.failUpdate && method === 'PATCH') return { status: 403, text: 'Bearer fixture raw response' };
				if (drive.failUpload) return { status: 403, text: 'Insufficient permissions' };
				const name = metadata.name ?? remote.name;
				writes.set(name, content);
				return ok({ ...remote, id: metadata.id ?? remote.id, name, size: String(content.length),
					md5Checksum: createHash('md5').update(content).digest('hex') });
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
		Date, Error, document: { visibilityState: 'visible' }, URL, URLSearchParams, TextEncoder, TextDecoder, AbortController,
	});
	const flush = () => vi.advanceTimersByTimeAsync(0);
	async function load() {
		expect(manifest.id).toBe('gdrive-vault-sync-xhs');
		const plugin = new module.exports.default(app as unknown as App, manifest);
		await plugin.onload();
		await flush();
		for (const id of ['preview-sync', 'check-sync-health', 'deep-verify-sync', 'sync-now', 'full-rescan-sync', 'open-sync-log'])
			expect(commands.has(id), id).toBe(true);
		for (const name of ['file-menu', 'focus', 'visibilitychange', 'create', 'modify', 'delete', 'rename'])
			expect(listeners.has(name), name).toBe(true);
		const pause = (settings as { automaticPause?: number | 'manual' }).automaticPause;
		expect(vi.getTimerCount()).toBe(pause === 'manual' ? 0 : pause || settings.pollIntervalMin ? 1 : 0);
		return () => {
			plugin.unload();
			expect(active.size).toBe(0);
			expect([commands.size, listeners.size, vi.getTimerCount()]).toEqual([0, 0, 0]);
			expect(unexpected).toEqual([]);
		};
	}
	async function select(label: string) {
		const action = commands.get(label) ?? buttons.get(label) ?? listeners.get(label);
		expect(action, label + ' · ' + messages.join(' / ')).toBeDefined();
		action!();
		await flush();
	}
	async function setting(rowName: string, label: string) {
		const row = settingsTab.getSettingDefinitions().find(row => row.name === rowName);
		expect(row, rowName).toBeDefined();
		buttons.clear();
		row!.render(new obsidian.Setting() as never);
		await select(label);
	}
	async function overview() {
		const start = messages.length;
		buttons.clear();
		for (const row of settingsTab.getSettingDefinitions()) {
			if (typeof row.desc === 'string') messages.push(row.desc);
			row.render(new obsidian.Setting() as never);
		}
		await flush();
		return [...messages.slice(start), ...buttons.keys()].join(' ');
	}
	const expand = () => {
		for (const item of details) {
			item.open = true;
			item.ontoggle?.();
		}
	};
	async function panel(path = 'note.md') {
		const actions = new Map<string, () => void>();
		const item = {
			title: '', setSection() { return this; }, setIcon() { return this; },
			setTitle(title: string) { this.title = title; return this; },
			onClick(fn: () => void) { actions.set(this.title, fn); },
		};
		const open = listeners.get('file-menu') as unknown as (menu: object, file: TFile) => void;
		open({ addItem: (render: (i: typeof item) => void) => render(item) }, Object.assign(new TFile(), { path }));
		expect([...actions.keys()]).toEqual(['Drive actions']);
		actions.get('Drive actions')!();
		await flush();
		return [...buttons.keys()];
	}
	return { platform: obsidian.Platform, overview, progress, active, driveIO, vault: app.vault, load, select, panel, opened, setting, commandNames, tree, fileManager: app.fileManager, dismiss: async () => { dismiss(); await flush(); }, adapter, drive, uploads, requests, cursors, settings, messages, listeners, expand, writes, remote, account, folders };
}

it('cancels setup, receives a note and holds automatic sync across reload until explicit approval', async () => {
	const { load, overview, select, adapter, requests, cursors, messages } = host({ 'private.md': 'local' });
	const unload = await load();
	await select('preview-sync');
	await select('Cancel');
	expect(await adapter.exists(statePath)).toBe(false);
	expect(await adapter.exists('note.md')).toBe(false);
	await select('sync-now');
	await select('Receive only');
	await select('Confirm downloads');
	expect(await adapter.read('note.md')).toBe('abc');
	const held = await adapter.read(statePath);
	unload();

	const stop = await load();
	await vi.advanceTimersByTimeAsync(180000);
	expect(cursors).toEqual([]);
	expect(await adapter.read(statePath)).toBe(held);
	const page = await overview();
	expect(page).toMatch(/Receive only.*Sync now.*review two-way sync/i);
	expect(page).not.toContain('Automatic sync can run');
	await select('sync-now');
	await select('Review two-way sync');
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
	const schedule = messages.find(line => line.includes('Automatic sync can run'));
	expect(schedule).toMatch(/12 seconds after edits.*focus.*every 3 minutes/i);
	expect(schedule).not.toMatch(/startup/i);
	await select('Close preview');
	expect(cursors).toEqual(['current']);
	expect(await adapter.read('note.md')).toBe('edited offline before upgrade');
	expect(await adapter.read(statePath)).toBe(snapshot);
	expect(await adapter.read(cursorPath)).toBe(cursor);
	stop();
});

it('keeps a paused path on dismissal and reviews a missing shared version before resuming', async () => {
	const { load, select, adapter, settings, panel, messages } = upgrade(true);
	settings.syncOnStartup = false;
	const saved = JSON.parse(await adapter.read(statePath)) as { base: object };
	saved.base = {};
	await adapter.write(statePath, JSON.stringify(saved));
	const stop = await load();
	expect(await panel()).toContain('Sync this file with Drive');
	await select('Pause Drive sync for this path');
	expect(messages.join(' ')).toMatch(/renam/i);
	const actions = await panel();
	expect(actions).not.toContain('Sync this file with Drive');
	expect(actions).toContain('Save Drive copy');
	await select('Resume Drive sync for this path');
	expect(messages.join(' ')).toMatch(/no shared version/i);
	expect(settings).toMatchObject({ pausedPaths: ['note.md'] });
	await select('Close preview');
	stop();
	const unload = await load();
	await panel();
	await select('Resume Drive sync for this path');
	await select('Resume and sync');
	expect(settings).toMatchObject({ pausedPaths: [] });
	expect(await adapter.read('note.md')).toBe('abc');
	unload();
});

it('shows the two-way conflict transfers and uses the exact copy name approved in preview', async () => {
	const { load, select, adapter, messages, expand, requests, writes, drive } = host({ 'note.md': 'mine' });
	drive.allowUpload = true;
	const stop = await load();
	await select('preview-sync');
	await select('Merge both sides');
	expand();
	expect(messages.join(' ')).toMatch(/Two-way sync · ↑ 2 +↓ 1/);
	const effect = messages.find(text => text.startsWith('note.md · Keep local and update Drive'));
	const copy = effect?.split(' → ')[1];
	expect(copy).toMatch(/^note \(conflict .+\)\.md$/);
	await vi.advanceTimersByTimeAsync(3000);
	await select('Confirm merge');
	expect(requests.filter(p => p.endsWith('?alt=media'))).toHaveLength(1);
	expect([...writes]).toEqual([[copy, 'abc'], ['note.md', 'mine']]);
	expect(await adapter.read('note.md')).toBe('mine');
	expect(await adapter.read(copy!)).toBe('abc');
	expect(messages.at(-1)).toContain('↑2 ↓1');
	stop();
});

it('receives only a reviewed local recovery copy, skipping local drafts and all Drive writes', async () => {
	const { load, select, adapter, messages, expand, requests, writes } = host({ 'note.md': 'mine', 'draft.md': 'local' });
	const stop = await load();
	await select('preview-sync');
	expect(messages.join(' ')).toMatch(/TestVault.*account.*Renamed library.*1 visible Drive item/);
	await select('Receive only');
	expand();
	expect(messages.join(' ')).not.toMatch(/Two-way sync ·|Keep local and update Drive/);
	expect(messages.join(' ')).toMatch(/0 identical.*0 missing.*1 local-only.*1 conflicting/);
	expect(messages.join(' ')).toMatch(/Receive only · ↑ 0 +↓ 1/);
	const effect = messages.find(text => text.startsWith('note.md · Keep both originals'));
	const copy = effect?.split(' → ')[1];
	expect(copy).toMatch(/^GDrive recovery\/note \(Drive .+\)\.md$/);
	await vi.advanceTimersByTimeAsync(3000);
	await select('Confirm downloads');
	expect(requests.filter(p => p.endsWith('?alt=media'))).toHaveLength(1);
	expect(writes.size).toBe(0);
	expect(await adapter.read('note.md')).toBe('mine');
	expect(await adapter.read(copy!)).toBe('abc');
	expect(messages.at(-1)).toContain('↑0 ↓1 · 1 skipped');
	expect(messages.at(-1)).toMatch(/GDrive recovery.*Sync now.*review.*two-way/);
	stop();
});

it('leaves both configuration originals intact with a visible unresolved conflict', async () => {
	const path = '.obsidian/bookmarks.json';
	const { load, select, adapter, messages, expand, requests, writes, settings, remote, folders } = host({ [path]: 'mine' });
	settings.syncConfigDir = true;
	folders.add('.obsidian');
	remote.name = 'bookmarks.json';
	remote.parents = ['config'];
	const stop = await load();
	await select('preview-sync');
	await select('Merge both sides');
	expand();
	expect(messages.join(' ')).toMatch(/Two-way sync · ↑ 0 +↓ 0/);
	expect(messages.join(' ')).toMatch(/Configuration conflict · No overwrite.*\.obsidian\/bookmarks.json/);
	await select('Confirm merge');
	expect(requests.filter(p => p.endsWith('?alt=media'))).toHaveLength(0);
	expect(writes.size).toBe(0);
	expect(await adapter.read(path)).toBe('mine');
	expect(messages.at(-1)).toMatch(/↑0 ↓0.*Bookmarks.*\.obsidian\/bookmarks.json.*Preview sync/);
	stop();
	messages.length = 0;
	const unload = await load();
	await vi.advanceTimersByTimeAsync(360000);
	expect(messages.filter(m => m.includes('Preview sync'))).toEqual([]);
	expect(messages.at(-1)).toContain('Bookmarks');
	expect(requests.filter(p => p.endsWith('?alt=media'))).toHaveLength(0);
	expect(writes.size).toBe(0);
	expect(await adapter.read(path)).toBe('mine');
	unload();
});

it('counts identical files separately from affected paths and transfers nothing', async () => {
	const { load, select, messages, requests, writes } = host({ 'note.md': 'abc' });
	const stop = await load();
	await select('preview-sync');
	await select('Merge both sides');
	expect(messages.join(' ')).toMatch(/1 identical/);
	expect(messages.join(' ')).toMatch(/Two-way sync · ↑ 0 +↓ 0 .*0 affected/);
	await select('Confirm merge');
	expect(requests.filter(p => p.endsWith('?alt=media'))).toHaveLength(0);
	expect(writes.size).toBe(0);
	stop();
});

it('invalidates approval if the signed-in account changed during preview', async () => {
	const { load, select, adapter, messages, requests, account } = host();
	const stop = await load();
	await select('preview-sync');
	await select('Merge both sides');
	account.permissionId = 'different';
	await select('Confirm merge');
	expect(requests.filter(p => p.endsWith('?alt=media'))).toHaveLength(0);
	expect(await adapter.exists('note.md')).toBe(false);
	expect(await adapter.exists(statePath)).toBe(false);
	expect(messages.at(-1)).toMatch(/account changed/i);
	stop();
});

it('requires fresh review when the copy destination becomes occupied before confirmation', async () => {
	const { load, select, adapter, messages, expand, requests, writes } = host({ 'note.md': 'mine' });
	const stop = await load();
	await select('preview-sync');
	await select('Merge both sides');
	expand();
	const path = messages.find(text => text.startsWith('note.md · Keep local and update Drive'))!.split(' → ')[1]!;
	await adapter.write(path, 'unrelated');
	messages.length = 0;
	await select('Confirm merge');
	await select('Merge both sides');
	expand();
	expect(messages.join(' ')).toContain('Changes detected during review');
	expect(messages.find(text => text.startsWith('note.md · Keep local and update Drive'))!.split(' → ')[1]).not.toBe(path);
	await select('Cancel');
	expect(requests.filter(p => p.endsWith('?alt=media'))).toHaveLength(0);
	expect(writes.size).toBe(0);
	expect(await adapter.read(path)).toBe('unrelated');
	expect(await adapter.exists(statePath)).toBe(false);
	stop();
});

async function editPreview(initialEdit = true) {
	const fixture = upgrade(true);
	fixture.drive.allowUpload = true;
	Object.assign(fixture.settings, { autoSyncDelaySec: 15, syncOnFocus: false, syncOnStartup: false, pollIntervalMin: 0 });
	const stop = await fixture.load();
	async function edit(text: string) {
		await fixture.adapter.write('note.md', text);
		fixture.listeners.get('modify')!({ path: 'note.md' });
	}
	if (initialEdit) await edit('first');
	await vi.advanceTimersByTimeAsync(3000);
	await fixture.select('preview-sync');
	return { ...fixture, edit, stop };
}

it('keeps the original edit deadline when a preview closes at second four', async () => {
	const { select, uploads, messages, cursors, stop } = await editPreview();
	expect(messages.join(' ')).toMatch(/closing.*applies no changes/i);
	const schedule = messages.find(line => line.includes('Automatic sync can run'));
	expect(schedule).toMatch(/15 seconds after edits/i);
	expect(schedule).not.toMatch(/focus|every|startup/i);
	await vi.advanceTimersByTimeAsync(1000);
	await select('Close preview');
	expect(messages.at(-1)).toMatch(/preview closed/i);
	await vi.advanceTimersByTimeAsync(10999);
	expect(uploads).toEqual([]);
	await vi.advanceTimersByTimeAsync(1);
	expect(uploads).toEqual(['first']);
	await vi.advanceTimersByTimeAsync(90000);
	expect(cursors).toHaveLength(2);
	stop();
});

it('defers an edit made during review until dismissal when its deadline has passed', async () => {
	const { edit, dismiss, uploads, cursors, stop } = await editPreview(false);
	await edit('during');
	await vi.advanceTimersByTimeAsync(16000);
	expect(cursors).toHaveLength(1);
	expect(uploads).toEqual([]);
	await dismiss();
	await vi.advanceTimersByTimeAsync(1);
	expect(uploads).toEqual(['during']);
	await vi.advanceTimersByTimeAsync(90000);
	expect(cursors).toHaveLength(2);
	stop();
});

it('includes the latest edit in one overdue run and does not retry a rejected upload', async () => {
	const { edit, select, drive, uploads, cursors, stop } = await editPreview();
	drive.failUpload = true;
	await vi.advanceTimersByTimeAsync(13000);
	await edit('latest');
	expect(cursors).toHaveLength(1);
	expect(uploads).toEqual([]);
	await select('Close preview');
	await vi.advanceTimersByTimeAsync(1);
	expect(uploads).toEqual(['latest']);
	await vi.advanceTimersByTimeAsync(90000);
	expect(cursors).toHaveLength(2);
	expect(uploads).toEqual(['latest']);
	stop();
});

it('consumes the scheduled edit after approval without an extra run at the deadline', async () => {
	const { select, uploads, cursors, stop } = await editPreview();
	await select('Sync now');
	expect(uploads).toEqual(['first']);
	const runs = cursors.length;
	await vi.advanceTimersByTimeAsync(90000);
	expect(cursors).toHaveLength(runs);
	expect(uploads).toEqual(['first']);
	stop();
});

it('discards deferred work on unload even if review runs past the deadline', async () => {
	const { uploads, cursors, stop } = await editPreview();
	await vi.advanceTimersByTimeAsync(16000);
	stop();
	await vi.advanceTimersByTimeAsync(90000);
	expect(cursors).toHaveLength(1);
	expect(uploads).toEqual([]);
});

it('preserves the edit deadline across focus review without reopening after the edit trigger is consumed', async () => {
	const { settings, load, listeners, adapter, select, cursors, messages } = upgrade(true);
	Object.assign(settings, { syncOnStartup: false, massDeleteThreshold: 1, pollIntervalMin: 0 });
	const stop = await load();
	await adapter.remove('note.md');
	listeners.get('delete')!({ path: 'note.md' });
	await vi.advanceTimersByTimeAsync(3000);
	listeners.get('focus')!();
	await vi.advanceTimersByTimeAsync(0);
	expect(messages.join(' ')).toMatch(/trash on drive/i);
	expect(messages.join(' ')).toMatch(/automatic sync.*deletions/i);
	await select('Close preview');
	await vi.advanceTimersByTimeAsync(9000);
	expect(cursors).toHaveLength(2);
	await select('Close preview');
	await vi.advanceTimersByTimeAsync(90000);
	expect(cursors).toHaveLength(2);
	stop();
});

it('stops when the app marker and the folder name resolve to different destinations', async () => {
	const { load, select, messages, drive, adapter } = host();
	drive.byName = ['another'];
	const stop = await load();
	await select('sync-now');
	expect(messages.join(' ')).toMatch(/multiple Drive folders.*rename/i);
	expect(drive.created).toEqual([]);
	expect(await adapter.exists(statePath)).toBe(false);
	stop();
});

it('rechecks a new destination and never creates over a newly visible empty library', async () => {
	const { load, select, messages, drive, adapter } = host();
	drive.tagged = false;
	const stop = await load();
	await select('sync-now');
	expect(messages.join(' ')).toContain('No matching folder is visible');
	await select('Cancel');
	expect(drive.created).toEqual([]);
	await select('sync-now');
	drive.empty = true;
	drive.byName = ['folder'];
	drive.folderName = 'Demo';
	await select('Create folder and sync');
	expect(messages.join(' ')).toMatch(/Changes detected.*Demo.*0 visible Drive items.*Existing folder/);
	await select('Receive only');
	drive.folderName = 'Renamed during review';
	await select('Confirm downloads');
	expect(messages.join(' ')).toMatch(/Changes detected.*Renamed during review/);
	await select('Cancel');
	expect(await adapter.exists(statePath)).toBe(false);
	expect(drive.created).toEqual([]);
	drive.byName = [];
	await select('sync-now');
	await select('Create folder and sync');
	expect(drive.created).toEqual(['Demo']);
	expect(await adapter.exists(statePath)).toBe(true);
	stop();
});

it.each(['Receive only', 'Merge both sides'])('reports creating only an empty local folder via %s', async mode => {
	const { load, drive, select, messages, expand, folders } = host({ 'note.md': 'abc' });
	drive.emptyFolder = true;
	const stop = await load();
	await select('preview-sync');
	await select(mode);
	expand();
	expect(messages).toContain('Create local folder · 1');
	expect(messages).toContain('Empty');
	expect(folders.has('Empty')).toBe(false);
	await select(mode === 'Receive only' ? 'Confirm downloads' : 'Confirm merge');
	expect(folders.has('Empty')).toBe(true);
	expect(messages.at(-1)).toContain('1 folder created');
	stop();
});

it('loads folder move descendants only on expansion and shows the next page on request', async () => {
	const { load, settings, snapshot, adapter, folders, select, expand, messages } = upgrade(true);
	settings.syncOnStartup = false;
	const saved = JSON.parse(snapshot) as { remoteNodes: Record<string, object>; base: Record<string, [string, number]> };
	folders.add('new');
	const root = { id: 'old', name: 'old', type: 'folder', parentId: 'folder', size: 0, md5: '', modifiedTime: note.modifiedTime, trashed: false };
	saved.remoteNodes.old = root;
	saved.base.old = ['old', 1000];
	for (let i = 0; i < 101; i++) {
		const id = 'file' + String(i).padStart(3, '0');
		const name = id + '.md';
		saved.remoteNodes[id] = { ...root, id, name, type: 'file', parentId: 'old', size: id.length,
			md5: createHash('md5').update(id).digest('hex') };
		saved.base['old/' + name] = [id, 1000];
		await adapter.write('new/' + name, id);
	}
	await adapter.write(statePath, JSON.stringify(saved));
	const stop = await load();
	await select('preview-sync');
	expect(messages).toContain('Move on Drive · old/ → new/ · 101 files, 1 folder');
	const visible = () => messages.filter(text => text.startsWith('old/file'));
	expect(visible()).toHaveLength(0);
	expand();
	expect(visible()).toHaveLength(100);
	await select('Show more');
	expect(visible()).toHaveLength(101);
	expect(visible().at(-1)).toBe('old/file100.md → new/file100.md');
	await select('Close preview');
	stop();
});

it('reviews even a single deletion on full rescan and leaves files and checkpoints intact on cancel', async () => {
	const { load, settings, select, messages, adapter, snapshot, cursor } = upgrade(true);
	settings.syncOnStartup = false;
	await adapter.remove('note.md');
	const stop = await load();
	await select('full-rescan-sync');
	expect(messages).toContain('Trash on Drive · 1 file, 0 folders');
	await select('Close preview');
	expect(adapter.write).not.toHaveBeenCalled();
	expect(await adapter.read(statePath)).toBe(snapshot);
	expect(await adapter.read(cursorPath)).toBe(cursor);
	expect(await adapter.exists('note.md')).toBe(false);
	stop();
});

it('labels full rescan consistently and requires review from settings too', async () => {
	const { load, settings, setting, commandNames, select, adapter, messages } = upgrade(true);
	settings.syncOnStartup = false;
	await adapter.write('note.md', 'changed');
	const stop = await load();
	expect(commandNames.get('full-rescan-sync')).toBe('Full rescan and sync');
	await setting('Diagnostics, log and safeguards', 'Maintenance');
	await setting('Index and rescan', 'Full rescan and sync');
	expect(messages).toContain('Update on Drive · 1');
	await select('Close preview');
	expect(await adapter.read('note.md')).toBe('changed');
	stop();
});

it('explains the consequences of resetting and keeps the original binding and cursor on cancellation', async () => {
	const { load, settings, setting, select, adapter, messages, snapshot, cursor, cursors } = upgrade(true);
	settings.syncOnStartup = false;
	const stop = await load();
	await setting('Diagnostics, log and safeguards', 'Maintenance');
	await setting('Index and rescan', 'Reset local index');
	expect(messages.join(' ')).toMatch(/binding.*baseline.*cursor.*keep.*files.*merge.*restore.*manual/i);
	await select('Cancel');
	expect(adapter.write).not.toHaveBeenCalled();
	expect(await adapter.read(statePath)).toBe(snapshot);
	expect(await adapter.read(cursorPath)).toBe(cursor);
	await select('sync-now');
	expect(cursors).toEqual(['current']);
	stop();
});

it('keeps all files after a confirmed reset and blocks background requests until manual setup across reload', async () => {
	const { load, settings, setting, select, adapter, listeners, messages, requests } = upgrade(true);
	const stop = await load();
	await setting('Diagnostics, log and safeguards', 'Maintenance');
	await setting('Index and rescan', 'Reset local index');
	await select('Reset local index');
	expect(messages.at(-1)).toMatch(/index reset/i);
	expect(await adapter.exists(cursorPath)).toBe(false);
	expect(await adapter.read('note.md')).toBe('abc');
	expect(await adapter.read('private.md')).toBe('local');
	requests.length = 0;
	listeners.get('focus')!();
	await vi.advanceTimersByTimeAsync(180000);
	stop();
	const unload = await load();
	listeners.get('modify')!({ path: 'note.md' });
	await vi.advanceTimersByTimeAsync(180000);
	expect(requests).toEqual([]);
	expect(settings.syncOnStartup).toBe(true);
	await select('sync-now');
	expect(messages).toContain('Set up this vault');
	await select('Merge both sides');
	await select('Confirm merge');
	await vi.advanceTimersByTimeAsync(180000);
	expect(requests).toContain('/drive/v3/changes');
	unload();
});

async function trackedNotes(count = 337, folder = false, threshold?: number) {
	const fixture = host();
	const { load, settings, tree, select, adapter, folders } = fixture;
	settings.syncOnStartup = false;
	if (threshold !== undefined) Object.assign(settings, { massDeleteThreshold: threshold });
	if (folder) {
		folders.add('Box');
		tree.items.push({ id: 'box', name: 'Box', parents: ['folder'], mimeType: 'application/vnd.google-apps.folder' });
	}
	const paths: string[] = [];
	for (let i = 0; i < count; i++) {
		const name = i + '.md';
		const path = (folder ? 'Box/' : '') + name;
		paths.push(path);
		await adapter.write(path, 'abc');
		tree.items.push({ ...note, name, id: 'id' + i, parents: [folder ? 'box' : 'folder'] });
	}
	const stop = await load();
	await select('sync-now');
	await select('Merge both sides');
	await select('Confirm merge');
	fixture.vault.readBinary.mockClear();
	fixture.driveIO.length = fixture.messages.length = fixture.requests.length = 0;
	return { ...fixture, stop, paths };
}

async function removedFiles(count: number, folder = false, threshold?: number) {
	const fixture = await trackedNotes(count, folder, threshold);
	const { paths, adapter, folders, stop } = fixture;
	for (const path of paths) await adapter.remove(path);
	folders.delete('Box');
	return { ...fixture, stop };
}

it('retains the previous checkpoint when a trash request loses access and retries only the remaining file', async () => {
	const { select, stop, messages, tree, cursors } = await removedFiles(2);
	tree.deny = 'id1';
	await select('sync-now');
	expect(messages.at(-1)).toMatch(/1 failed/);
	expect(tree.trash).toEqual(['id0']);
	tree.deny = '';
	await select('sync-now');
	expect(cursors).toEqual(['initial', 'initial']);
	expect(tree.trash).toEqual(['id0', 'id1']);
	stop();
});

it('requires another review when a descendant revision changed inside a collapsed folder deletion', async () => {
	const { select, stop, messages, tree } = await removedFiles(1, true);
	await select('sync-now');
	expect(messages).toContain('Trash on Drive · 1 file, 1 folder');
	const child = tree.items[1]!;
	child.modifiedTime = '2026-02-01T00:00:00Z';
	tree.changes.push({ fileId: child.id, file: child });
	await select('Sync now');
	expect(tree.trash).toEqual([]);
	expect(messages.join(' ')).toMatch(/changes detected during review/i);
	await select('Sync now');
	expect(tree.trash).toEqual(['box']);
	stop();
});

it.each([
	[19, undefined, false], [20, undefined, true], [20, 0, false],
] as const)('checks %i ordinary deletions at threshold %s', async (count, threshold, review) => {
	const { select, stop, tree, messages } = await removedFiles(count, false, threshold);
	await select('sync-now');
	if (review) {
		expect(messages).toContain('Trash on Drive · 20 files, 0 folders');
		await select('Close preview');
	}
	expect(tree.trash).toHaveLength(review ? 0 : count);
	stop();
});

it('protects an unlisted new child on the final subtree check even when the count limit is off', async () => {
	const { select, stop, tree, messages } = await removedFiles(1, true, 0);
	await select('sync-now');
	expect(messages).toContain('Trash on Drive · 1 file, 1 folder');
	tree.items.push({ ...note, name: 'new.md', parents: ['box'] });
	await select('Sync now');
	expect(messages.at(-1)).toMatch(/1 failed/);
	expect(tree.trash).toEqual([]);
	stop();
});

it('sends a reviewed Drive deletion through the vault trash preference', async () => {
	const { load, settings, tree, fileManager, select, adapter, messages } = upgrade(true);
	settings.syncOnStartup = false;
	tree.changes.push({ fileId: note.id, file: { ...note, trashed: true } });
	const stop = await load();
	await select('preview-sync');
	expect(messages).toContain('Trash on this device · 1 file, 0 folders');
	await select('Sync now');
	expect(fileManager.trashFile).toHaveBeenCalledWith(expect.objectContaining({ path: 'note.md' }));
	expect(await adapter.exists('note.md')).toBe(false);
	stop();
});

it('keeps the parent and an excluded child when a directory disappears locally', async () => {
	const { select, stop, tree, settings, load, messages } = await removedFiles(2, true, 0);
	stop();
	settings.ignorePatterns = 'Box/1.md';
	const unload = await load();
	await select('preview-sync');
	expect(messages).toContain('Trash on Drive · 1 file, 0 folders');
	await select('Sync now');
	expect(tree.trash).toEqual(['id0']);
	unload();
});

it('reviews retries and opens held recovery copies without sharing drafts until two-way approval', async () => {
	const { load, select, adapter, messages, expand, requests, writes, drive, opened } = host({ 'note.md': 'mine', 'draft.md': 'private' });
	const unload = await load();
	await select('sync-now');
	await select('Receive only');
	await select('Confirm downloads');
	const [copy] = (await adapter.list('GDrive recovery')).files;
	unload();
	const stop = await load();
	await select('sync-now');
	expect(messages.join(' ')).toContain('0 downloads remaining');
	await select('Retry downloads');
	await select('Confirm downloads');
	await select('sync-now');
	await select('View recovery copies');
	await select(copy!);
	expect(opened).toEqual([['tab', copy]]);
	await select('sync-now');
	await select('Review two-way sync');
	expand();
	expect(messages).toContain('draft.md');
	expect(messages.join(' ')).toMatch(/Two-way sync · ↑ 3 +↓ 0.*Move recovery copy/);
	await select('Close preview');
	await vi.advanceTimersByTimeAsync(180000);
	expect(writes.size).toBe(0);
	drive.allowUpload = true;
	await select('sync-now');
	await select('Review two-way sync');
	await select('Enable two-way sync');
	expect(writes.get('draft.md')).toBe('private');
	expect(writes.get('note.md')).toBe('mine');
	expect([...writes.values()].filter(value => value === 'abc')).toHaveLength(1);
	expect(await adapter.exists(copy!)).toBe(false);
	expect(requests.filter(p => p.endsWith('?alt=media'))).toHaveLength(1);
	stop();
});

it('keeps an indefinite automatic pause on one device after reload and preserves trigger preferences', async () => {
	const { load, select, listeners, settings, messages, cursors, adapter } = upgrade(true);
	const stop = await load();
	listeners.get('click')!();
	await select('Pause until resumed manually');
	expect(messages.join(' ')).toMatch(/paused until you resume/i);
	stop();
	const unload = await load();
	await adapter.write('note.md', 'local changes');
	listeners.get('modify')!({ path: 'note.md' });
	listeners.get('focus')!();
	await vi.advanceTimersByTimeAsync(7200000);
	expect(cursors).toEqual(['current']);
	expect(settings).toMatchObject({ syncOnStartup: true, syncOnFocus: true, autoSync: true, pollIntervalMin: 3 });
	await select('preview-sync');
	expect(messages.join(' ')).toMatch(/update on drive/i);
	await select('Close preview');
	unload();
	const second = upgrade(true);
	const unloadSecond = await second.load();
	expect(second.cursors).toEqual(['current']);
	unloadSecond();
});

it('offers a 15 minute automatic pause from review, holds one deletion on cancel and resumes only after approval', async () => {
	const { stop, select, messages, tree, listeners, cursors } = await removedFiles(1);
	await select('preview-sync');
	await select('Pause automatic sync');
	await select('Pause for 15 minutes');
	expect(messages.join(' ')).toMatch(/paused.*15 min/i);
	const before = cursors.length;
	await vi.advanceTimersByTimeAsync(899999);
	expect(cursors).toHaveLength(before);
	messages.length = 0;
	await vi.advanceTimersByTimeAsync(1);
	expect(messages.join(' ')).toMatch(/trash on drive/i);
	await select('Close preview');
	listeners.get('focus')!();
	await vi.advanceTimersByTimeAsync(180000);
	expect(tree.trash).toEqual([]);
	listeners.get('click')!();
	await select('Review and resume');
	await select('Sync and resume');
	expect(tree.trash).toEqual(['id0']);
	const resumed = cursors.length;
	await vi.advanceTimersByTimeAsync(180000);
	expect(cursors).toHaveLength(resumed + 1);
	stop();
});

it('restores triggers after an overdue one hour automatic pause without transferring a paused path', async () => {
	const { load, overview, settings, setting, select, messages, requests, cursors, adapter, listeners } = upgrade(true);
	Object.assign(settings, { pausedPaths: ['note.md'] });
	const stop = await load();
	await setting('Automatic sync', 'Pause automatic sync');
	await select('Pause for 1 hour');
	await adapter.write('note.md', 'paused draft');
	expect(await overview()).toMatch(/60 min until review/i);
	messages.length = 0;
	await vi.advanceTimersByTimeAsync(3540000);
	expect(cursors).toHaveLength(1);
	expect(messages.at(-1)).toMatch(/1 min until review/i);
	expect(messages).toContain('Paused · 1 min until review');
	const page = await overview();
	expect(page).toMatch(/1 min until review.*Review and resume/);
	expect(page).not.toContain('Automatic sync can run');
	stop();
	await vi.advanceTimersByTimeAsync(61000);
	messages.length = 0;
	const unload = await load();
	expect(messages).toContain('Automatic sync resumed.');
	expect(messages).not.toContain('Preview sync');
	expect(cursors).toHaveLength(2);
	expect(settings).toMatchObject({ pausedPaths: ['note.md'] });
	listeners.get('focus')!();
	await vi.advanceTimersByTimeAsync(0);
	expect(cursors).toHaveLength(3);
	expect(requests.filter(url => /upload|media/.test(url))).toHaveLength(0);
	expect(await adapter.read('note.md')).toBe('paused draft');
	unload();
});

it('reviews manual writes during an automatic pause and rechecks concurrent edits without releasing the pause', async () => {
	const { load, select, listeners, adapter, messages, drive, uploads, cursors } = upgrade(true);
	drive.allowUpload = true;
	const stop = await load();
	listeners.get('click')!();
	await select('Pause until resumed manually');
	await adapter.write('note.md', 'my first draft');
	listeners.get('modify')!({ path: 'note.md' });
	await select('sync-now');
	expect(uploads).toEqual([]);
	expect(messages.join(' ')).toMatch(/syncing once keeps automatic sync paused/i);
	await adapter.write('note.md', 'another edit');
	listeners.get('modify')!({ path: 'note.md' });
	await select('Sync now');
	expect(uploads).toEqual([]);
	expect(messages.join(' ')).toMatch(/changes detected during review/i);
	await select('Sync now');
	expect(uploads).toEqual(['another edit']);
	const after = cursors.length;
	listeners.get('focus')!();
	await vi.advanceTimersByTimeAsync(180000);
	expect(cursors).toHaveLength(after);
	stop();
});

it('keeps the automatic pause when expiry meets receive-only mode, without requesting a merge', async () => {
	const { load, select, listeners, adapter, messages, requests, cursors } = host();
	const stop = await load();
	await select('sync-now');
	await select('Receive only');
	await select('Confirm downloads');
	const saved = await adapter.read(statePath);
	listeners.get('click')!();
	await select('Pause for 15 minutes');
	messages.length = 0;
	const before = requests.length;
	await vi.advanceTimersByTimeAsync(900000);
	expect(messages.join(' ')).toMatch(/receive.only/i);
	expect(requests).toHaveLength(before);
	expect(await adapter.read(statePath)).toBe(saved);
	expect(cursors).toEqual([]);
	await select('sync-now');
	await select('Retry downloads');
	await select('Confirm downloads');
	const heldRequests = requests.length;
	listeners.get('click')!();
	await select('Review and resume');
	expect(requests).toHaveLength(heldRequests);
	await select('sync-now');
	await select('Review two-way sync');
	await select('Enable two-way sync');
	const stillPaused = requests.length;
	listeners.get('focus')!();
	await vi.advanceTimersByTimeAsync(180000);
	expect(requests).toHaveLength(stillPaused);
	stop();
});

it('finishes only in-flight operations on automatic pause, saving progress for a reviewed resume', async () => {
	const { select, stop, listeners, messages, tree, load, cursors } = await removedFiles(7);
	let finish!: () => void;
	tree.wait = new Promise<void>(resolve => { finish = resolve; });
	listeners.get('focus')!();
	await vi.advanceTimersByTimeAsync(0);
	const started = tree.trash.slice();
	expect(started.length).toBeGreaterThan(0);
	expect(started.length).toBeLessThan(7);
	listeners.get('click')!();
	await select('Pause until resumed manually');
	finish();
	await vi.advanceTimersByTimeAsync(0);
	expect(tree.trash).toEqual(started);
	expect(messages.join(' ')).toMatch(/finishing.*progress/i);
	stop();
	const unload = await load();
	listeners.get('click')!();
	await select('Review and resume');
	expect(cursors).toEqual(['initial', 'initial']);
	expect(messages.join(' ')).toContain((7 - started.length) + ' deletions');
	await select('Sync and resume');
	expect(tree.trash).toEqual(['id0', 'id1', 'id2', 'id3', 'id4', 'id5', 'id6']);
	unload();
});

it('runs a read-only quick diagnostic for 337 unchanged notes without reading content or listing the tree', async () => {
	const { select, messages, stop, driveIO, vault, adapter, requests } = await trackedNotes();
	const saved = await adapter.read(statePath);
	await select('check-sync-health');
	expect(vault.readBinary.mock.calls.length).toBe(0);
	expect(adapter.readBinary).not.toHaveBeenCalled();
	expect(requests).toEqual(['/drive/v3/about', '/drive/v3/files/folder', '/drive/v3/changes']);
	expect(driveIO.every(io => io.method === 'GET' && !io.sent)).toBe(true);
	expect(driveIO.reduce((sum, io) => sum + io.received, 0)).toBe(151);
	expect(await adapter.read(statePath)).toBe(saved);
	expect(await adapter.exists(cursorPath)).toBe(false);
	const report = messages.join(' ');
	expect(report).toMatch(/account.*account.*Renamed library/i);
	expect(report).toMatch(/index.*337.*cursor accepted/i);
	expect(report).toMatch(/duplicate.*not checked.*pending.*not checked/i);
	stop();
});

it('deep verification reads included notes and finds an equal-size edit with the original timestamp', async () => {
	const { select, setting, messages, stop, driveIO, vault, adapter, requests } = await trackedNotes();
	const saved = await adapter.read(statePath);
	await select('deep-verify-sync');
	expect(vault.readBinary.mock.calls.length).toBe(337);
	expect(requests).toEqual(['/drive/v3/about', '/drive/v3/files/folder', '/drive/v3/changes/startPageToken',
		'/drive/v3/files', '/drive/v3/changes']);
	expect(driveIO.every(io => io.method === 'GET' && !io.sent)).toBe(true);
	expect(driveIO.reduce((sum, io) => sum + io.received, 0)).toBe(59619);
	expect(messages.join(' ')).toMatch(/no duplicate.*uploads · 0/i);
	const stat = await adapter.stat('1.md');
	await adapter.write('1.md', 'xyz');
	expect(await adapter.stat('1.md')).toEqual(stat);
	await adapter.remove('2.md');
	messages.length = 0;
	await setting('Diagnostics, log and safeguards', 'Maintenance');
	await setting('Diagnostics', 'Deep verification');
	expect(messages.join(' ')).toMatch(/uploads · 1.*conflicts · 0.*deletions.*device · 0.*Drive · 1.*preview sync/i);
	expect(await adapter.read('1.md')).toBe('xyz');
	expect(await adapter.exists('2.md')).toBe(false);
	expect(await adapter.read(statePath)).toBe(saved);
	expect(await adapter.exists(cursorPath)).toBe(false);
	expect(driveIO.every(io => io.method === 'GET')).toBe(true);
	stop();
});

it.each(['quick', 'deep'])('reports missing bindings without picking a Drive folder during a %s check', async mode => {
	const { load, select, setting, adapter, requests, messages, driveIO } = host();
	const stop = await load();
	if (mode === 'quick') {
		await setting('Diagnostics, log and safeguards', 'Maintenance');
		await setting('Diagnostics', 'Quick check');
	}
	else await select('deep-verify-sync');
	expect(messages.join(' ')).toMatch(/unbound.*Demo.*preview sync/i);
	expect(requests.filter(path => path.startsWith('/drive/'))).toEqual(['/drive/v3/about']);
	expect(driveIO.every(io => io.method === 'GET')).toBe(true);
	expect(await adapter.exists(statePath)).toBe(false);
	stop();
});

it.each(['check-sync-health', 'deep-verify-sync'])('keeps a rejected cursor and warns during %s', async command => {
	const { load, settings, select, messages, drive, cursor, adapter } = upgrade(true);
	settings.syncOnStartup = false;
	drive.failedPath = '/drive/v3/changes';
	const stop = await load();
	await select(command);
	expect(messages.join(' ')).toMatch(/check incomplete.*cursor.*Full rescan and sync.*apply/i);
	expect(messages.join(' ')).not.toMatch(/fixture|cursor accepted/);
	expect(await adapter.read(cursorPath)).toBe(cursor);
	stop();
});

it.each([
	['check-sync-health', '/drive/v3/files/folder'],
	['deep-verify-sync', '/drive/v3/files/folder'],
	['deep-verify-sync', '/drive/v3/files'],
])('reports blocked checks without exposing the failed response for %s on %s', async (command, path) => {
	const { load, settings, select, messages, drive, cursor, snapshot, adapter } = upgrade(true);
	settings.syncOnStartup = false;
	drive.failedPath = path;
	const stop = await load();
	await select(command);
	const report = messages.join(' ');
	expect(report).toMatch(/check incomplete.*access.*retry/i);
	expect(report).not.toMatch(/fixture|no duplicate|conflicts · 0|deletions · 0|Sync health/);
	expect(await adapter.read(statePath)).toBe(snapshot);
	expect(await adapter.read(cursorPath)).toBe(cursor);
	stop();
});

it('reports duplicate Drive paths before attempting to count conflicts or deletions', async () => {
	const { load, settings, select, messages, tree, cursor, snapshot, adapter } = upgrade(true);
	settings.syncOnStartup = false;
	tree.items.push(note, { ...note, id: 'other' });
	const stop = await load();
	await select('deep-verify-sync');
	const report = messages.join(' ');
	expect(report).toMatch(/check incomplete.*duplicate.*note.md.*conflicts.*deletions.*unknown/i);
	expect(await adapter.read(statePath)).toBe(snapshot);
	expect(await adapter.read(cursorPath)).toBe(cursor);
	stop();
});

it('keeps an unreadable local index intact without exposing the malformed data', async () => {
	const { load, settings, select, messages, adapter, requests } = upgrade(true);
	settings.syncOnStartup = false;
	await adapter.write(statePath, 'malformed fixture data');
	const stop = await load();
	await select('check-sync-health');
	expect(messages.join(' ')).toMatch(/check incomplete.*read.*index/i);
	expect(messages.join(' ')).not.toMatch(/fixture|index readable/i);
	expect(requests).not.toContain('/drive/v3/files/folder');
	expect(await adapter.read(statePath)).toBe('malformed fixture data');
	stop();
});

it('checks cursor acceptance without replaying a backlog of Drive changes', async () => {
	const { load, settings, select, messages, drive, cursors, adapter, cursor } = upgrade(true);
	settings.syncOnStartup = false;
	drive.moreChanges = true;
	const stop = await load();
	await select('check-sync-health');
	expect(cursors).toEqual(['current']);
	expect(messages.join(' ')).toMatch(/cursor accepted/i);
	expect(await adapter.read(cursorPath)).toBe(cursor);
	stop();
});

it('does not show raw parsing errors after a malformed Drive listing', async () => {
	const { load, settings, select, messages, drive } = upgrade(true);
	settings.syncOnStartup = false;
	drive.badListing = true;
	const stop = await load();
	await select('deep-verify-sync');
	expect(messages.join(' ')).toMatch(/check incomplete.*access.*retry/i);
	expect(messages.join(' ')).not.toMatch(/fixture|no duplicate/i);
	stop();
});

it('requires approval for a recovery write during an automatic pause while leaving read-only checks available', async () => {
	const { load, select, panel, listeners, requests, messages, folders } = upgrade(true);
	const stop = await load();
	listeners.get('click')!();
	await select('Pause until resumed manually');
	await select('check-sync-health');
	expect(messages).toContain('Sync health');
	await panel();
	await select('Save Drive copy');
	expect(folders.has('GDrive recovery')).toBe(false);
	await select('Cancel');
	expect(requests.filter(url => url.endsWith('alt=media'))).toHaveLength(0);
	await panel();
	await select('Save Drive copy');
	await select('Save local copy');
	expect(folders.has('GDrive recovery')).toBe(true);
	expect(requests.filter(url => url.endsWith('alt=media'))).toHaveLength(1);
	stop();
});

it('keeps an automatic pause visible after the account binding becomes invalid', async () => {
	const { load, select, listeners, messages, requests, account } = upgrade(true);
	const stop = await load();
	listeners.get('click')!();
	await select('Pause for 15 minutes');
	stop();
	account.permissionId = 'other-account';
	await vi.advanceTimersByTimeAsync(900000);
	messages.length = 0;
	const unload = await load();
	expect(messages.join(' ')).toMatch(/check your account and folder/i);
	expect(messages.some(message => /paused.*error|error.*paused/i.test(message))).toBe(true);
	const before = requests.length;
	listeners.get('focus')!();
	await vi.advanceTimersByTimeAsync(360000);
	expect(requests).toHaveLength(before);
	unload();
});

it.each(['disconnected', 'unbound', 'receive only'])('limits Drive actions when %s', async state => {
	const { settings, panel, adapter, load, requests } = host({ 'note.md': 'draft' });
	settings.syncOnStartup = false;
	if (state === 'disconnected') settings.refreshToken = '';
	if (state === 'receive only') {
		const target = { accountId: 'account', clientId: 'demo', scope: 'drive.file', vaultName: 'TestVault', folderName: 'Demo' };
		await adapter.write(statePath, JSON.stringify({ version: 2, base: {}, remoteNodes: {}, rootFolderId: 'folder',
			changesPageToken: 'old', pendingMerge: true, target }));
	}
	const stop = await load();
	const actions = await panel();
	if (state === 'receive only') {
		expect(actions).toContain('Save Drive copy');
		expect(actions).toContain('Review vault setup');
		expect(actions).not.toContain('Sync this file with Drive');
	} else expect(actions).toEqual([state === 'disconnected' ? 'Connect Google Drive' : 'Review vault setup']);
	expect(requests).toEqual([]);
	stop();
});

it('previews and recovers a paused file despite unrelated duplicates without changing the original or cursor', async () => {
	const { settings, adapter, tree, remote, panel, select, requests, messages, load, snapshot, cursor } = upgrade(true);
	Object.assign(settings, { pausedPaths: ['note.md'], syncOnStartup: false });
	await adapter.write('note.md', 'unsynced');
	tree.items.push(remote, ...['one', 'two'].map(id => ({ ...note, id, name: 'other.md' })));
	const stop = await load();
	await panel();
	await select('View Drive version');
	expect(messages).toContain('abc');
	expect(messages.join(' ')).toMatch(/current accessible Drive version/i);
	expect(requests.filter(url => url.includes('media'))).toEqual(['/drive/v3/files/note?alt=media']);
	expect(await adapter.read('note.md')).toBe('unsynced');
	expect(await adapter.read(statePath)).toBe(snapshot);
	expect(await adapter.read(cursorPath)).toBe(cursor);
	await panel();
	await select('Save Drive copy');
	const { files } = await adapter.list('GDrive recovery');
	expect(files).toHaveLength(1);
	expect(await adapter.read(files[0]!)).toBe('abc');
	expect(await adapter.read('note.md')).toBe('unsynced');
	expect(await adapter.read(statePath)).toBe(snapshot);
	expect(await adapter.read(cursorPath)).toBe(cursor);
	stop();
});

it.each(['duplicate', 'replaced', 'inaccessible', 'account changed', 'wrong checksum', 'new revision', 'new duplicate', 'version only'])(
	'stops recovery with no writes or exposed credentials when target is %s', async reason => {
		const { settings, adapter, drive, tree, panel, select, messages, load, remote, account, snapshot, cursor, requests } = upgrade(true);
		settings.syncOnStartup = false;
		const stop = await load();
		if (reason === 'account changed') {
			await panel();
			await select('View Drive version');
			account.permissionId = 'other';
		}
		if (reason === 'replaced') remote.parents = ['outside'];
		if (reason === 'duplicate' || reason === 'replaced') tree.items.push(remote, { ...note, id: 'replacement' });
		if (reason === 'inaccessible') drive.inaccessible = true;
		if (reason === 'wrong checksum') remote.md5Checksum = 'd41d8cd98f00b204e9800998ecf8427e';
		if (reason === 'version only') drive.onDownload = () => { remote.version = '2'; };
		if (reason === 'new revision') drive.onDownload = () => { remote.modifiedTime = '2026-05-01T00:00:00Z'; };
		if (reason === 'new duplicate') drive.onDownload = () => { tree.items.push(remote, { ...note, id: 'extra' }); };
		requests.length = 0;
		await panel();
		await select('Save Drive copy');
		expect(messages.join(' ')).not.toContain('fixture');
		expect(messages.at(-1)).toMatch(/review|preview/i);
		expect(await adapter.exists('GDrive recovery')).toBe(false);
		expect(await adapter.read('note.md')).toBe('abc');
		expect(await adapter.read(statePath)).toBe(snapshot);
		expect(await adapter.read(cursorPath)).toBe(cursor);
		if (!['wrong checksum', 'new revision', 'new duplicate', 'version only'].includes(reason))
			expect(requests.filter(r => r.includes('media'))).toEqual([]);
		stop();
	},
);

it('opens and compares distinct recovery copies for same-named notes while preserving both originals', async () => {
	const { settings, adapter, tree, panel, opened, select, load, snapshot, cursor } = upgrade(true);
	settings.syncOnStartup = false;
	for (const name of ['A', 'B']) {
		await adapter.write(name + '/note.md', 'draft in ' + name);
		tree.items.push({ id: name, name, parents: ['folder'], mimeType: 'application/vnd.google-apps.folder' });
	}
	tree.items.push({ ...note, id: 'first', parents: ['A'] },
		{ ...note, id: 'second', parents: ['B'], md5Checksum: '4ed9407630eb1000c0f6b63842defa7d' });
	const stop = await load();
	await panel('A/note.md');
	await select('Save Drive copy');
	await select('Open copy');
	const [first] = (await adapter.list('GDrive recovery')).files;
	expect(await adapter.read(first!)).toBe('abc');
	expect(opened).toEqual([['tab', first]]);
	await panel('B/note.md');
	await select('Save Drive copy');
	await select('Compare with original');
	const copies = (await adapter.list('GDrive recovery')).files;
	expect(copies).toHaveLength(2);
	const second = copies.find(path => path !== first)!;
	expect(await adapter.read(first!)).toBe('abc');
	expect(await adapter.read(second)).toBe('def');
	expect(opened.slice(1)).toEqual([['tab', 'B/note.md'], ['split', second]]);
	for (const name of ['A', 'B']) expect(await adapter.read(name + '/note.md')).toBe('draft in ' + name);
	expect(await adapter.read(statePath)).toBe(snapshot);
	expect(await adapter.read(cursorPath)).toBe(cursor);
	stop();
});

it('compares bookmarks privately, cancels a draft choice and applies a reviewed replacement', async () => {
	const path = '.obsidian/bookmarks.json';
	const { load, select, adapter, settings, folders, remote, messages, writes } = host({
		[path]: '{"items":["local"],"refreshToken":"private-token"}',
		'.obsidian/plugins/demo/data.json': 'plugin-secret',
	});
	settings.syncConfigDir = true;
	folders.add('.obsidian');
	remote.name = 'bookmarks.json';
	remote.parents = ['config'];
	const unload = await load();
	await select('preview-sync');
	await select('Merge both sides');
	await select('Compare versions');
	expect(messages.join(' ')).toMatch(/Bookmarks.*This device.*local.*Drive.*abc/s);
	expect(messages.join(' ')).not.toMatch(/private-token|plugin-secret/);
	await select('Use cloud version');
	expect(messages.join(' ')).toMatch(/↑ 0 +↓ 1.*Replace on this device/s);
	await select('Cancel');
	expect(await adapter.read(path)).toContain('local');
	expect(await adapter.exists(statePath)).toBe(false);
	await select('preview-sync');
	await select('Merge both sides');
	await select('Compare versions');
	await select('Use cloud version');
	await select('Confirm merge');
	expect(await adapter.read(path)).toBe('abc');
	expect(writes.size).toBe(0);
	expect(await adapter.read(statePath)).not.toMatch(/private-token|plugin-secret/);
	unload();
});

it('never applies a draft bookmark upload after switching to receive only', async () => {
	const path = '.obsidian/bookmarks.json';
	const { load, select, adapter, settings, folders, remote, messages, writes } = host({ [path]: 'mine' });
	settings.syncConfigDir = true;
	folders.add('.obsidian');
	remote.name = 'bookmarks.json';
	remote.parents = ['config'];
	const unload = await load();
	await select('preview-sync');
	await select('Merge both sides');
	await select('Compare versions');
	await select('Use this device');
	expect(messages.join(' ')).toMatch(/↑ 1 +↓ 0.*Replace on Drive/s);
	await select('Back');
	await select('Receive only');
	await select('Confirm downloads');
	expect(await adapter.read(path)).toBe('mine');
	expect(writes.size).toBe(0);
	expect(messages.at(-1)).toMatch(/Automatic sync paused/);
	unload();
});

it('syncs a selected note past unrelated Drive duplicates without consuming the next edit or a stale account', async () => {
	const { load, settings, select, panel, tree, messages, adapter, cursors, drive, writes, account, listeners } = upgrade(true);
	settings.syncOnStartup = false;
	drive.allowUpload = true;
	tree.items.push(note, { ...note, id: 'a', name: 'duplicate.md' }, { ...note, id: 'b', name: 'duplicate.md' });
	const stop = await load();
	await adapter.write('pending.md', 'other edit');
	listeners.get('modify')!({ path: 'pending.md' });
	await adapter.write('note.md', 'edited');
	await panel();
	await select('Sync this file with Drive');
	expect(messages).toContain('File synced · note.md');
	expect([...writes.entries()]).toEqual([['note.md', 'edited']]);
	expect(cursors).toEqual([]);
	expect(JSON.parse(await adapter.read(statePath))).toMatchObject({ changesPageToken: 'current', lastSyncAt: 2000 });
	await vi.advanceTimersByTimeAsync(12000);
	expect(cursors).toEqual(['current']);
	expect(writes.get('pending.md')).toBe('other edit');
	await adapter.write('note.md', 'must stay local');
	account.permissionId = 'other';
	await panel();
	await select('Sync this file with Drive');
	expect(writes.get('note.md')).toBe('edited');
	expect(messages.join(' ')).toMatch(/preview vault sync/i);
	stop();
});

it.each([true, false])('keeps progress visible from approval through transfer and saving on desktop=%s', async desktop => {
	const { platform, progress, active, drive, load, select } = host();
	platform.isDesktopApp = desktop;
	const stop = await load();
	await select('preview-sync');
	expect(active.size).toBe(0);
	await select('Cancel');
	expect(active.size).toBe(0);
	await select('preview-sync');
	await select('Merge both sides');
	progress.length = 0;
	let transferring = '';
	drive.onDownload = () => { transferring = [...active.values()].join(); };
	await select('Confirm merge');
	expect(transferring).toMatch(/transfer/i);
	expect(progress.join(' ')).toMatch(/verify.*transfer.*sav/i);
	expect(active.size).toBe(0);
	stop();
});

it('shows a private partial receipt after restart and retries only the pending edit', async () => {
	const { load, select, settings, adapter, drive, cursors, messages, uploads } = upgrade(true);
	settings.syncOnStartup = false;
	drive.allowUpload = drive.failUpdate = true;
	await adapter.write('complete.md', 'private completed content');
	await adapter.write('note.md', 'private pending content');
	const stop = await load();
	await select('sync-now');
	expect(messages.at(-1)).toMatch(/partial.*↑1.*note\.md.*preview sync/i);
	expect(JSON.parse(await adapter.read(statePath))).toMatchObject({ changesPageToken: 'current', lastSyncAt: 2000 });
	await select('open-sync-log');
	expect(messages.join(' ')).not.toMatch(/fixture|raw response|private (pending|completed) content/);
	stop();
	messages.length = 0;
	const unload = await load();
	await select('open-sync-log');
	expect(messages.join(' ')).toMatch(/partial.*↑1.*note\.md.*preview sync/i);
	expect(messages.join(' ')).not.toMatch(/fixture|raw response|private (pending|completed) content/);
	await select('Close');
	await adapter.write('note.md', 'later edit');
	drive.failUpdate = false;
	await select('preview-sync');
	await select('Sync now');
	expect(cursors).toEqual(['current', 'current', 'current']);
	expect(uploads.filter(content => content === 'private completed content')).toHaveLength(1);
	expect(uploads.at(-1)).toBe('later edit');
	unload();
	messages.length = 0;
	const done = await load();
	await select('open-sync-log');
	expect(messages.join(' ')).not.toMatch(/partial/i);
	done();
});

it('keeps authorization responses out of failed checks, notices and the saved log', async () => {
	const { settings, drive, load, overview, select, messages, adapter, cursor, snapshot } = upgrade(true);
	settings.syncOnStartup = false;
	drive.failedPath = '/drive/v3/changes';
	const stop = await load();
	await select('check-sync-health');
	expect(messages.at(-1)).toMatch(/drive: check incomplete/i);
	await select('sync-now');
	await select('open-sync-log');
	expect(messages.join(' ')).not.toMatch(/fixture|raw response|synced|up to date/i);
	stop();
	messages.length = 0;
	const unload = await load();
	const page = await overview();
	expect(page).toMatch(/last failure.*sync failed.*preview sync/i);
	expect(page).not.toMatch(/fixture|raw response/i);
	messages.length = 0;
	await select('open-sync-log');
	expect(messages.join(' ')).toMatch(/sync failed.*preview sync/i);
	expect(messages.join(' ')).not.toMatch(/fixture|raw response/i);
	expect(await adapter.read(cursorPath)).toBe(cursor);
	expect(await adapter.read(statePath)).toBe(snapshot);
	unload();
});

it('dismisses the transfer notice on unload before an outstanding request returns', async () => {
	const { select, stop, tree, active, messages } = await removedFiles(1);
	let finish!: () => void;
	tree.wait = new Promise<void>(resolve => { finish = resolve; });
	await select('sync-now');
	expect([...active.values()].join()).toMatch(/transfer/i);
	stop();
	const count = messages.length;
	finish();
	await vi.advanceTimersByTimeAsync(0);
	expect(messages).toHaveLength(count);
	expect(active.size).toBe(0);
});

it('bounds and redacts failed paths after a restart and clears the saved summary on request', async () => {
	const { settings, drive, load, select, messages, adapter } = upgrade(true);
	settings.syncOnStartup = false;
	drive.allowUpload = drive.failUpload = true;
	for (let i = 0; i < 10; i++) await adapter.write('item-' + i + '-fixture.md', 'private');
	const stop = await load();
	await select('sync-now');
	stop();
	messages.length = 0;
	const unload = await load();
	await select('open-sync-log');
	const text = messages.join(' ');
	expect(text).toMatch(/10 failed.*item-.*preview sync/i);
	expect(text).not.toMatch(/fixture|private/);
	expect(text.match(/item-/g)).toHaveLength(3);
	await select('Clear log');
	unload();
	messages.length = 0;
	const last = await load();
	await select('open-sync-log');
	expect(messages).toContain('No sync activity recorded yet.');
	last();
});

it('reuses 337 tracked notes and verifies all bodies when confirmation spans a tracking gap', async () => {
	const { load, select, stop, vault, driveIO, adapter, messages } = await trackedNotes();
	const measure = async (command: string) => {
		vault.readBinary.mockClear();
		adapter.readBinary.mockClear();
		driveIO.length = 0;
		await select(command);
		const reads = vault.readBinary.mock.calls.length + adapter.readBinary.mock.calls.filter(([p]) => p.endsWith('.md')).length;
		return {
			reads, requests: driveIO.length, sent: driveIO.reduce((n, io) => n + io.sent, 0),
			received: driveIO.reduce((n, io) => n + io.received, 0),
		};
	};
	const idle = await measure('sync-now');
	const preview = await measure('preview-sync');
	const confirm = await measure('Sync now');
	expect({ idle, preview, confirm }).toEqual({
		idle: { reads: 0, requests: 1, sent: 0, received: 41 },
		preview: { reads: 0, requests: 2, sent: 0, received: 129 },
		confirm: { reads: 0, requests: 3, sent: 0, received: 164 },
	});
	expect(messages.at(-1)).toMatch(/up to date/i);
	stop();
	const unload = await load();
	await select('preview-sync');
	const afterReload = await measure('Sync now');
	expect(afterReload).toEqual({ reads: 337, requests: 3, sent: 0, received: 164 });
	unload();
});

it('rechecks same-stat edits with edit sync off and shows the same operations as a full rescan', async () => {
	const { select, stop, load, settings, listeners, vault, messages, expand, adapter, uploads } = await trackedNotes(3);
	stop();
	settings.autoSync = false;
	const unload = await load();
	await select('full-rescan-sync');
	await select('Sync now');
	await select('preview-sync');
	const path = '1.md';
	const mtime = (await adapter.stat(path))!.mtime;
	await adapter.writeBinary(path, new TextEncoder().encode('def').buffer, { mtime });
	listeners.get('modify')!({ path });
	vault.readBinary.mockClear();
	messages.length = 0;
	await select('Sync now');
	expand();
	expect(messages.join(' ')).toMatch(/Changes detected during review.*Update on Drive · 1.*1.md/);
	expect(vault.readBinary.mock.calls.map(([f]) => f.path)).toEqual([path]);
	expect(uploads).toEqual([]);
	const effects = messages.slice(messages.indexOf('Update on Drive · 1'));
	await select('Close preview');
	messages.length = 0;
	await select('full-rescan-sync');
	expand();
	expect(messages.slice(messages.indexOf('Update on Drive · 1'))).toEqual(effects);
	await select('Close preview');
	unload();
});

it('includes same-stat changes made while tracking was offline on the first review after reload', async () => {
	const { stop, load, select, messages, adapter, vault } = await trackedNotes(2);
	stop();
	const mtime = (await adapter.stat('1.md'))!.mtime;
	await adapter.writeBinary('1.md', new TextEncoder().encode('def').buffer, { mtime });
	const unload = await load();
	await select('sync-now');
	expect(vault.readBinary).not.toHaveBeenCalled();
	await select('preview-sync');
	await select('Sync now');
	expect(messages.join(' ')).toMatch(/Changes detected during review.*Update on Drive · 1/);
	await select('Close preview');
	unload();
});

it('rechecks the bound folder even when the preview had no transfers', async () => {
	const { stop, select, drive, messages } = await trackedNotes(1);
	await select('preview-sync');
	drive.folderName = 'Other name';
	await select('Sync now');
	expect(messages.join(' ')).toMatch(/Changes detected during review.*Drive folder: Other name/);
	await select('Close preview');
	stop();
});

it('rejects an upload approval when only the Drive revision changed', async () => {
	const { select, stop, adapter, tree, messages } = await trackedNotes(1);
	await adapter.write('0.md', 'edited');
	await select('preview-sync');
	const file = { ...tree.items[0]!, version: '2' };
	tree.items[0] = file;
	tree.changes.push({ file, fileId: file.id });
	await select('Sync now');
	expect(messages.join(' ')).toMatch(/Changes detected during review.*Update on Drive · 1/);
	await select('Close preview');
	stop();
});

it('rechecks affected local content before approving a deletion even without a modify event', async () => {
	const { select, stop, adapter, tree, messages, fileManager, vault } = await trackedNotes(3);
	tree.changes.push({ fileId: 'id1', file: { ...tree.items[1]!, trashed: true } });
	await select('preview-sync');
	expect(messages).toContain('Trash on this device · 1 file, 0 folders');
	const mtime = (await adapter.stat('1.md'))!.mtime;
	await adapter.writeBinary('1.md', new TextEncoder().encode('def').buffer, { mtime });
	await select('Sync now');
	expect(messages.join(' ')).toMatch(/Changes detected during review/);
	expect(fileManager.trashFile).not.toHaveBeenCalled();
	expect(vault.readBinary.mock.calls.map(([f]) => f.path)).toEqual(['1.md']);
	await select('Close preview');
	stop();
});

it('includes edits beyond the tracking limit when the queue fills during review', async () => {
	const { select, stop, paths, adapter, listeners, messages, expand } = await trackedNotes(514);
	await select('preview-sync');
	const mtime = (await adapter.stat('513.md'))!.mtime;
	await adapter.writeBinary('513.md', new TextEncoder().encode('def').buffer, { mtime });
	for (const path of paths) listeners.get('modify')!({ path });
	await select('Sync now');
	expand();
	expect(messages.join(' ')).toMatch(/Changes detected during review.*Update on Drive · 1.*513.md/);
	await select('Close preview');
	stop();
});

it.each([true, false])('shows the saved binding and active triggers without fetching Drive on desktop = %s', async desktop => {
	const { platform, settings, overview, adapter, snapshot, cursor, requests, load } = upgrade(true);
	platform.isDesktopApp = desktop;
	Object.assign(settings, { syncOnStartup: false, autoSync: false, autoSyncDelaySec: 27 });
	const stop = await load();
	const page = await overview();
	expect(page).toMatch(/Connected.*TestVault.*Demo.*Two-way/i);
	expect(page).toContain('Last success · ' + new Date(2000).toLocaleString());
	expect(page).toContain('Open folder in Google Drive');
	expect(page).toMatch(/window focus.*every 3 minutes/);
	expect(page).toMatch(/Sync now.*Preview sync/);
	expect(page).not.toMatch(/after edits|on startup|fixture|sample|Import JSON|Export JSON/);
	expect(requests).toEqual([]);
	expect(await adapter.read(statePath)).toBe(snapshot);
	expect(await adapter.read(cursorPath)).toBe(cursor);
	stop();
});

it('sends a ribbon edit from one store and reviews replacements separately from new downloads on another', async () => {
	const a = upgrade(true);
	a.settings.syncOnStartup = false;
	a.drive.allowUpload = true;
	const stop = await a.load();
	await a.adapter.write('note.md', 'def');
	await a.select('Sync vault with Google Drive');
	expect(a.uploads).toEqual(['def']);
	const saved = await a.adapter.read(statePath);
	stop();

	const b = upgrade(true);
	b.settings.syncOnStartup = false;
	b.platform.isDesktopApp = false;
	const incoming = { ...note, name: 'new.md', id: 'incoming' };
	const update = { ...note, version: '2', md5Checksum: '4ed9407630eb1000c0f6b63842defa7d' };
	b.tree.items.push(update, incoming);
	b.tree.changes.push(...b.tree.items.map(file => ({ fileId: file.id, file })));
	b.tree.media = a.writes;
	const unload = await b.load();
	await b.select('preview-sync');
	b.expand();
	expect(b.messages.join(' ')).toMatch(/Replace on this device · 1.*note.md/);
	expect(b.messages.join(' ')).toMatch(/Download new to this device · 1.*new.md/);
	expect(await b.adapter.read('note.md')).toBe('abc');
	expect(await b.adapter.exists('new.md')).toBe(false);
	await b.select('Sync now');
	expect(await b.adapter.read('note.md')).toBe('def');
	expect(await b.adapter.read('new.md')).toBe('abc');
	expect(b.requests.filter(r => r.includes('alt=media'))).toHaveLength(2);
	expect(b.driveIO.every(io => io.method === 'GET')).toBe(true);
	expect(await a.adapter.read(statePath)).toBe(saved);
	expect(await a.adapter.exists('new.md')).toBe(false);
	unload();
});

it('closes a single deletion preview without a write and keeps the next focus sync eligible', async () => {
	const { stop, select, tree, listeners, messages } = await removedFiles(1);
	await select('preview-sync');
	expect(messages).toContain('Trash on Drive · 1 file, 0 folders');
	expect(messages.join(' ')).toMatch(/automatic sync can run.*focus/i);
	await select('Close preview');
	expect(tree.trash).toEqual([]);
	listeners.get('focus')!();
	await vi.advanceTimersByTimeAsync(0);
	expect(tree.trash).toEqual(['id0']);
	stop();
});

it('retries just one interrupted download after reload while the other note and private draft stay local', async () => {
	const { load, select, requests, adapter, tree, driveIO, messages } = host({ 'draft.md': 'private' });
	const missing = { ...note, id: 'other', name: 'other.md' };
	tree.items.push(note, missing);
	tree.interrupt = missing.id;
	const stop = await load();
	await select('sync-now');
	await select('Receive only');
	await select('Confirm downloads');
	expect(messages.at(-1)).toMatch(/1 failed/);
	expect(await adapter.read('note.md')).toBe('abc');
	expect(await adapter.exists('other.md')).toBe(false);
	stop();

	tree.interrupt = '';
	requests.length = 0;
	const unload = await load();
	await vi.advanceTimersByTimeAsync(180000);
	expect(requests.filter(r => r.includes('/files') || r.includes('/changes'))).toEqual([]);
	await adapter.write('note.md', 'offline edit');
	await select('sync-now');
	expect(messages.join(' ')).toMatch(/1 downloads? remaining/);
	await select('Retry downloads');
	await select('Confirm downloads');
	expect(requests.filter(r => r.includes('alt=media'))).toEqual(['/drive/v3/files/other?alt=media']);
	expect(await adapter.read('other.md')).toBe('abc');
	expect(await adapter.read('note.md')).toBe('offline edit');
	expect(await adapter.read('draft.md')).toBe('private');
	expect(driveIO.every(io => io.method === 'GET')).toBe(true);
	unload();
});
