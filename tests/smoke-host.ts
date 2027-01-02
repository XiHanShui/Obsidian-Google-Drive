import { createHash } from 'node:crypto';
import { Buffer } from 'node:buffer';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { expect, vi } from 'vitest';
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
	let uploadedCopy: DriveApiFile | undefined;
	const remote = { ...note, version: '1' };
	const account = { permissionId: 'account' };
	const uploads: string[] = [];
	const drive = {
		revisionData: 'old', badListing: false, failedPath: '', moreChanges: false, failUpdate: false, allowUpload: false, failUpload: false, tagged: true, byName: [] as string[], empty: false,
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

	class Element extends EventTarget {
		empty() { buttons.clear(); details.length = 0; }
		open = false;
		remove() {}
		querySelector() { return null; }
		toggleClass() {}
		addClass() {}
		setText(text: string) { messages.push(text); }
		createEl(_tag: string, options?: { text?: string }) {
			if (options?.text) messages.push(options.text);
			const child = new Element();
			if (_tag === 'details') details.push(child);
			if (_tag === 'button' && options?.text) buttons.set(options.text, () => child.dispatchEvent(new Event('click')));
			return child;
		}
		createDiv(options?: { text?: string }) {
			const child = new Element();
			if (options?.text) child.setText(options.text);
			return child;
		}
		createSpan(options?: { text?: string }) { return this.createDiv(options); }
	}

	const saveData = vi.fn(async (data: object) => { Object.assign(settings, data); });
	const getLanguage = vi.fn(() => 'en');
	const obsidian = {
		getLanguage,
		TFile, TFolder, Platform: { isDesktopApp: true },
		Plugin: class {
			cleanup: (() => void)[] = [];
			constructor(public app: App, public manifest: PluginManifest) {}
			loadData() { return structuredClone(settings); }
			saveData = saveData;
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
		requireApiVersion: vi.fn(() => true),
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
			// 真机 Setting.then 会回传自身。测试中拦截 Promise 的同化调用，避免卡死进程。
			then(cb: (setting: this) => void, reject?: (error: Error) => void) {
				if (reject) {
					unexpected.push('Setting returned to a promise');
					reject(new Error('Setting returned to a promise'));
				} else cb(this);
				return this;
			}
			nameEl = new Element();
			inputEl = {};
			addText(render: (input: this) => void) { render(this); return this; }
			addTextArea(render: (input: this) => void) { render(this); return this; }
			setName(text: string) { messages.push(text); return this; }
			setPlaceholder() { return this; }
			descEl = new Element();
			setDesc(text: string) { messages.push(text); return this; }
			label = '';
			addToggle(render: (toggle: this) => void) { render(this); return this; }
			value = false;
			setValue(value: boolean) { this.value = value; return this; }
			onChange(fn: (value: boolean) => void) { buttons.set('Toggle', () => fn(!this.value)); return this; }
			addButton(render: (button: this) => void) { render(this); return this; }
			setButtonText(label: string) { this.label = label; return this; }
			setDisabled() { return this; }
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
						if (remote.parents[0] === 'folder' || searchParams.get('q')?.includes("'config' in parents"))
							return ok({ files: uploadedCopy ? [remote, uploadedCopy] : [remote] });
						return ok({ files: [{ id: 'config', name: '.obsidian', mimeType: 'application/vnd.google-apps.folder', parents: ['folder'] }] });
					case '/drive/v3/files/copy': return ok(uploadedCopy ?? { id: 'copy', name: 'Demo', mimeType: 'application/vnd.google-apps.folder' });
					case '/drive/v3/files/folder': return ok({ id: 'folder', name: drive.folderName, mimeType: 'application/vnd.google-apps.folder' });
					case '/drive/v3/files/note/revisions':
						return ok(searchParams.get('pageToken') === 'second' ? {
							revisions: [{ id: 'old', modifiedTime: note.modifiedTime, keepForever: true, size: '3',
								md5Checksum: createHash('md5').update('old').digest('hex') }],
						} : { revisions: [{ id: 'unavailable', modifiedTime: note.modifiedTime }], nextPageToken: 'second' });
					case '/drive/v3/files/note/revisions/old':
						if (searchParams.get('alt') === 'media') return media(drive.revisionData);
						break;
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
				if (tree.wait) await tree.wait;
				if (drive.failUpdate && method === 'PATCH') return { status: 403, text: 'Bearer fixture raw response' };
				if (drive.failUpload) return { status: 403, text: 'Insufficient permissions' };
				const name = metadata.name ?? remote.name;
				writes.set(name, content);
				const uploaded = { ...remote, id: metadata.id ?? remote.id, name, size: String(content.length),
					md5Checksum: createHash('md5').update(content).digest('hex') };
				if (metadata.id === 'copy') {
					uploadedCopy = uploaded;
					if (tree.items.length) tree.items.push(uploaded);
				}
				return ok(uploaded);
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
			messages.push(row.name);
			if (typeof row.desc === 'string') messages.push(row.desc);
			row.render(new obsidian.Setting() as never);
		}
		await flush();
		return [...messages.slice(start), ...buttons.keys()].join(' ');
	}
	const expand = () => {
		for (const item of details) {
			item.open = true;
			item.dispatchEvent(new Event('toggle'));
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
		const label = getLanguage() === 'zh' ? '云端文件操作' : 'Drive actions';
		expect([...actions.keys()]).toEqual([label]);
		actions.get(label)!();
		await flush();
		return [...buttons.keys()];
	}
	return { requireApiVersion: obsidian.requireApiVersion, getLanguage, saveData, buttons, platform: obsidian.Platform, overview, progress, active, driveIO, vault: app.vault, load, select, panel, opened, setting, commandNames, tree, fileManager: app.fileManager, dismiss: async () => { dismiss(); await flush(); }, adapter, drive, uploads, requests, cursors, settings, messages, listeners, expand, writes, remote, account, folders };
}

export { host, statePath, cursorPath, note };
