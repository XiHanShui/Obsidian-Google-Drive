import { createHash } from 'node:crypto';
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
	const { app, adapter, folders } = createInMemoryEnv(files, []);
	const commands = new Map<string, () => void>();
	const listeners = new Map<string, (event?: { path: string }) => void>();
	const buttons = new Map<string, () => void>();
	let dismiss: () => void;
	const messages: string[] = [];
	const cursors: string[] = [];
	const unexpected: string[] = [];
	const requests: string[] = [];
	const details: Element[] = [];
	const writes = new Map<string, string>();
	const remote = { ...note };
	const account = { permissionId: 'account' };
	const uploads: string[] = [];
	const drive = {
		allowUpload: false, failUpload: false, tagged: true, byName: [] as string[], empty: false,
		folderName: 'Renamed library', created: [] as string[],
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
	Object.assign(app, { workspace: { on, onLayoutReady: (fn: () => void) => fn() } });

	class Element {
		empty() { buttons.clear(); details.length = 0; }
		open = false;
		ontoggle?: () => void;
		querySelector() { return null; }
		toggleClass() {}
		addClass() {}
		setText(text: string) { messages.push(text); }
		createEl(_tag: string, options?: { text?: string }) {
			if (options?.text) messages.push(options.text);
			const child = new Element();
			if (_tag === 'details') details.push(child);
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
			open() { buttons.clear(); details.length = 0; dismiss = () => this.close(); this.onOpen(); }
			close() { buttons.clear(); this.onClose(); }
		},
		Setting: class {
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
			const ok = (json: object) => ({ status: 200, json });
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
			if (method === 'GET') {
				switch (pathname) {
					case '/drive/v3/about': return ok({ user: account });
					case '/drive/v3/files/generateIds': return ok({ ids: ['copy'] });
					case '/drive/v3/files':
						if (searchParams.get('q')?.includes('appProperties')) return ok({ files: drive.tagged ? [{ id: 'folder' }] : [] });
						if (searchParams.get('q')?.includes("'root' in parents")) return ok({ files: drive.byName.map(id => ({ id })) });
						if (drive.empty) return ok({ files: [] });
						return ok({ files: remote.parents[0] === 'folder' || searchParams.get('q')?.includes("'config' in parents") ? [remote]
							: [{ id: 'config', name: '.obsidian', mimeType: 'application/vnd.google-apps.folder', parents: ['folder'] }] });
					case '/drive/v3/files/copy': return ok({ id: 'copy', name: 'Demo', mimeType: 'application/vnd.google-apps.folder' });
					case '/drive/v3/files/folder': return ok({ id: 'folder', name: drive.folderName, mimeType: 'application/vnd.google-apps.folder' });
					case '/drive/v3/files/note': return searchParams.get('alt') === 'media'
						? { status: 200, arrayBuffer: new TextEncoder().encode('abc').buffer } : ok(remote);
					case '/drive/v3/changes/startPageToken': return ok({ startPageToken: 'initial' });
					case '/drive/v3/changes':
						cursors.push(searchParams.get('pageToken')!);
						return ok({ changes: [], newStartPageToken: 'next' });
				}
			}
			if (drive.allowUpload && ((method === 'POST' && pathname === '/upload/drive/v3/files') ||
				(method === 'PATCH' && pathname === '/upload/drive/v3/files/note'))) {
				const parts = new TextDecoder().decode(body as ArrayBuffer).split('\r\n\r\n');
				const metadata = JSON.parse(parts[1]!.split('\r\n')[0]!) as { name?: string; id?: string };
				const content = parts[2]!.split('\r\n--')[0]!;
				uploads.push(content);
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
		Date, document: { visibilityState: 'visible' }, URL, URLSearchParams, TextEncoder, TextDecoder, AbortController,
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
		expect(vi.getTimerCount()).toBe(settings.pollIntervalMin ? 1 : 0);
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
	const expand = () => {
		for (const item of details) {
			item.open = true;
			item.ontoggle?.();
		}
	};
	return { load, select, dismiss: async () => { dismiss(); await flush(); }, adapter, drive, uploads, requests, cursors, settings, messages, listeners, expand, writes, remote, account, folders };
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
	await select('Confirm downloads');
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
	await select('Close preview');
	stop();
	const unload = await load();
	await menu('Resume Drive sync for this path');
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
	expect(messages.at(-1)).toContain('↑0 ↓0 · 1 failed');
	stop();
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
