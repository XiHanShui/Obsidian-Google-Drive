import { createHash } from 'node:crypto';
import { Buffer } from 'node:buffer';
import { readFileSync } from 'node:fs';
import { setImmediate as realSetImmediate } from 'node:timers';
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
	const listeners = new Map<string, (event?: { path: string; children?: unknown[] }, old?: string) => void>();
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
	const bodyReads: { path: string; bytes: number }[] = [];
	const stateIO = {
		reads: 0,
		readBytes: 0,
		writes: 0,
		writeBytes: 0,
		entries: [] as { op: 'read' | 'write' | 'append'; path: string; bytes: number }[],
		reset() {
			this.reads = 0;
			this.readBytes = 0;
			this.writes = 0;
			this.writeBytes = 0;
			this.entries.length = 0;
		},
	};
	const readImpl = adapter.read.getMockImplementation()!;
	adapter.read.mockImplementation(async (p: string) => {
		const data = await readImpl(p);
		if (p.startsWith(dir)) {
			const bytes = Buffer.byteLength(data);
			stateIO.reads++;
			stateIO.readBytes += bytes;
			stateIO.entries.push({ op: 'read', path: p, bytes });
		}
		return data;
	});
	const readBinaryImpl = adapter.readBinary.getMockImplementation()!;
	adapter.readBinary.mockImplementation(async (p: string) => {
		const data = await readBinaryImpl(p);
		if (p.startsWith(dir)) {
			stateIO.reads++;
			stateIO.readBytes += data.byteLength;
			stateIO.entries.push({ op: 'read', path: p, bytes: data.byteLength });
		} else {
			bodyReads.push({ path: p, bytes: data.byteLength });
		}
		return data;
	});
	const writeImpl = adapter.write.getMockImplementation()!;
	adapter.write.mockImplementation(async (p: string, data: string) => {
		await writeImpl(p, data);
		if (p.startsWith(dir)) {
			const bytes = Buffer.byteLength(data);
			stateIO.writes++;
			stateIO.writeBytes += bytes;
			stateIO.entries.push({ op: 'write', path: p, bytes });
		}
	});
	const appendImpl = adapter.append.getMockImplementation()!;
	adapter.append.mockImplementation(async (p: string, data: string) => {
		await appendImpl(p, data);
		if (p.startsWith(dir)) {
			const bytes = Buffer.byteLength(data);
			stateIO.writes++;
			stateIO.writeBytes += bytes;
			stateIO.entries.push({ op: 'append', path: p, bytes });
		}
	});
	const writeBinaryImpl = adapter.writeBinary.getMockImplementation()!;
	adapter.writeBinary.mockImplementation(async (p: string, data: ArrayBuffer, opts?: { mtime?: number }) => {
		await writeBinaryImpl(p, data, opts);
		if (p.startsWith(dir)) {
			stateIO.writes++;
			stateIO.writeBytes += data.byteLength;
			stateIO.entries.push({ op: 'write', path: p, bytes: data.byteLength });
		}
	});
	const vaultReadBinaryImpl = app.vault.readBinary.getMockImplementation()!;
	app.vault.readBinary.mockImplementation(async (file: TFile) => {
		const data = await vaultReadBinaryImpl(file);
		bodyReads.push({ path: file.path, bytes: data.byteLength });
		return data;
	});
	const details: Element[] = [];
	const unownedButtons = new Set<string>();
	let pasteInput!: Element;
	const writes = new Map<string, string>();
	let uploadedCopy: DriveApiFile | undefined;
	const createdFolders = new Map<string, DriveApiFile>();
	const copiedFiles = new Map<string, DriveApiFile>();
	let copySeq = 0;
	const remote = { ...note, version: '1' };
	const account = { permissionId: 'account' };
	const uploads: string[] = [];
	const drive = {
		revisionData: 'old', badListing: false, failedPath: '', moreChanges: false, failUpdate: false, allowUpload: false, failUpload: false, failCopy: false, tagged: true, byName: [] as string[], empty: false,
		folderName: 'Renamed library', created: [] as string[], generateIdsCounts: [] as number[],
		extraTokens: new Set<string>(), rotateRefreshToken: '',
		emptyFolder: false, onDownload: () => {}, inaccessible: false,
		onCopy: undefined as ((sourceId: string, req: { name: string; parents?: string[] }, copied: DriveApiFile) => DriveApiFile | { status: number; text: string } | void) | undefined,
		flatPageSize: 1000,
		batchRequests: [] as { count: number; methods: string[]; contentIds: string[] }[],
		onRequest: undefined as undefined | ((req: { method: string; pathname: string; searchParams: URLSearchParams; body?: string | ArrayBuffer }) => Promise<{ status: number; headers?: Record<string, string>; text?: string; json?: object } | undefined>),
		onBatchPart: undefined as undefined | ((part: { index: number; contentId: string; method: string; pathname: string; body?: string; batchCall: number }) => { status: number; headers?: Record<string, string>; body?: unknown } | undefined),
		onPatch: undefined as ((id: string, base: DriveApiFile, content: string, uploaded: DriveApiFile) => DriveApiFile | void) | undefined,
		revisions: new Map<string, {
			pages: { revisions: { id: string; modifiedTime: string; md5Checksum?: string; size?: string; keepForever?: boolean }[]; nextPageToken?: string }[];
			media: Map<string, string>;
			failList?: boolean;
			failDownload?: Set<string>;
		}>(),
	};
	let batchSeq = 0;
	const resumableSessions = new Map<string, { id: string; name: string; parents: string[]; size: number; chunks: Uint8Array[] }>();
	const tree = {
		media: new Map<string, string>(), binaryMedia: new Map<string, Uint8Array>(), interrupt: '',
		wait: undefined as Promise<void> | undefined, items: [] as DriveApiFile[], trash: [] as string[], changes: [] as DriveChangeItem[], deny: '',
	};
	const settings = {
		settingsVersion: 2, syncConfigDir: false, clientId: 'demo', clientSecret: 'sample', refreshToken: 'fixture',
		remoteFolderName: 'Demo', oauthScope: 'drive.file', ignorePatterns: 'private.md',
		autoSync: true, autoSyncDelaySec: 12, pollIntervalMin: 3, adaptivePolling: false, syncOnFocus: true, syncOnStartup: true,
		enableBootstrapSnapshot: false,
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
		readonly ownButtons = new Set<string>();
		constructor(private readonly owner?: Element) {
			super();
		}
		trackButton(label: string, handler: () => void) {
			buttons.set(label, handler);
			(this.owner ?? this).ownButtons.add(label);
		}
		empty() {
			for (const label of this.ownButtons) buttons.delete(label);
			this.ownButtons.clear();
			details.length = 0;
		}
		open = false;
		value = '';
		files: unknown[] = [];
		remove() {}
		querySelector() { return null; }
		querySelectorAll() { return []; }
		toggleClass() {}
		addClass() {}
		setText(text: string) { messages.push(text); }
		appendText(text: string) { messages.push(text); }
		createEl(_tag: string, options?: { text?: string; cls?: string }) {
			if (options?.text) messages.push(options.text);
			const child = new Element(this.owner ?? this);
			if (_tag === 'details') details.push(child);
			if (_tag === 'input' && options?.cls === 'gdrive-transfer-input') pasteInput = child;
			if (_tag === 'button' && options?.text) this.trackButton(options.text, () => child.dispatchEvent(new Event('click')));
			return child;
		}
		createDiv(options?: { text?: string }) {
			const child = new Element(this.owner ?? this);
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
			open() {
				for (const label of unownedButtons) buttons.delete(label);
				unownedButtons.clear();
				this.contentEl.empty();
				dismiss = () => this.close();
				this.onOpen();
			}
			close() { this.contentEl.empty(); this.onClose(); }
		},
		Setting: class {
			constructor(private readonly container?: Element) {}
			// 真机 Setting.then 会回传自身。测试中拦截 Promise 的同化调用，避免卡死进程。
			then(cb: (setting: this) => void, reject?: (error: Error) => void) {
				if (reject) {
					unexpected.push('Setting returned to a promise');
					reject(new Error('Setting returned to a promise'));
				} else cb(this);
				return this;
			}
			nameEl = new Element();
			inputEl = { type: '', autocomplete: '', setAttribute() {} };
			addText(render: (input: this) => void) { render(this); return this; }
			addTextArea(render: (input: this) => void) { render(this); return this; }
			addDropdown(render: (dropdown: this) => void) { render(this); return this; }
			addOption() { return this; }
			setName(text: string) { messages.push(text); return this; }
			setPlaceholder() { return this; }
			descEl = new Element();
			setDesc(text: string) { messages.push(text); return this; }
			label = '';
			addToggle(render: (toggle: this) => void) { render(this); return this; }
			value = false;
			setValue(value: boolean) { this.value = value; return this; }
			onChange(fn: (value: boolean) => void) {
				if (this.container) this.container.trackButton('Toggle', () => fn(!this.value));
				else { buttons.set('Toggle', () => fn(!this.value)); unownedButtons.add('Toggle'); }
				return this;
			}
			addButton(render: (button: this) => void) { render(this); return this; }
			setButtonText(label: string) { this.label = label; return this; }
			setDisabled() { return this; }
			setCta() { return this; }
			setClass() { return this; }
			onClick(fn: () => void) {
				if (this.container) this.container.trackButton(this.label, fn);
				else { buttons.set(this.label, fn); unownedButtons.add(this.label); }
				return this;
			}
		},
		async requestUrl({ url, method = 'GET', body, contentType, headers }: RequestUrlParam) {
			const { pathname, searchParams } = new URL(url);
			requests.push(searchParams.get('alt') === 'media' ? pathname + '?alt=media' : pathname);
			const io = { method, sent: typeof body === 'string' ? Buffer.byteLength(body) : body?.byteLength ?? 0, received: 0 };
			if (pathname.includes('/drive/v3')) driveIO.push(io);
			if (drive.onRequest) {
				const intercepted = await drive.onRequest({ method, pathname, searchParams, body });
				if (intercepted) return intercepted;
			}
			const handleDriveRoute = async (
				routeMethod: string,
				routePathname: string,
				routeSearch: URLSearchParams,
				routeBody?: string | ArrayBuffer,
				routeHeaders?: Record<string, string>,
			): Promise<{ status: number; headers?: Record<string, string>; json?: object; text?: string; arrayBuffer?: ArrayBuffer } | undefined> => {
				const ok = (json: object) => {
					io.received += Buffer.byteLength(JSON.stringify(json));
					return { status: 200, json };
				};
				const media = (text: string) => {
					const arrayBuffer = new TextEncoder().encode(text).buffer;
					io.received += arrayBuffer.byteLength;
					return { status: 200, arrayBuffer };
				};
				if (routeMethod === 'POST' && routePathname === '/drive/v3/files' && typeof routeBody === 'string') {
					const { name, id, parents } = JSON.parse(routeBody) as { name: string; id: string; parents?: string[] };
					drive.created.push(name);
					const folder: DriveApiFile = {
						id, name, mimeType: 'application/vnd.google-apps.folder',
						parents: parents ?? ['folder'], trashed: false, modifiedTime: note.modifiedTime,
					};
					createdFolders.set(id, folder);
					if (tree.items.length) tree.items.push(folder);
					return ok(folder);
				}
				const copyMatch = routeMethod === 'POST' ? /^\/drive\/v3\/files\/([^/]+)\/copy$/.exec(routePathname) : null;
				if (drive.allowUpload && copyMatch && typeof routeBody === 'string') {
					const sourceId = decodeURIComponent(copyMatch[1]!);
					const source = tree.items.find(f => f.id === sourceId) ?? (sourceId === remote.id ? remote : undefined);
					if (!source) return { status: 404, text: 'File not found' };
					const req = JSON.parse(routeBody) as { name: string; parents?: string[] };
					if (tree.wait) await tree.wait;
					if (drive.failCopy || drive.failUpload) return { status: 403, text: 'Insufficient permissions' };
					const content = tree.media.get(source.name) ?? (source.id === 'second' ? 'def' : 'abc');
					const copyId = ++copySeq === 1 ? 'copy' : `copy-${copySeq}`;
					let copied: DriveApiFile = {
						...source,
						id: copyId,
						name: req.name,
						parents: req.parents?.length ? req.parents : source.parents,
						modifiedTime: new Date().toISOString(),
						md5Checksum: source.md5Checksum ?? createHash('md5').update(content).digest('hex'),
						size: source.size ?? String(Buffer.byteLength(content)),
						trashed: false,
						version: '1',
						headRevisionId: `rev-${copyId}-1`,
					};
					if (drive.onCopy) {
						const override = drive.onCopy(sourceId, req, copied);
						if (override && 'status' in override) return override;
						if (override) copied = override;
					}
					writes.set(req.name, content);
					uploadedCopy = copied;
					copiedFiles.set(copied.id, copied);
					if (tree.items.length) {
						tree.items.push(copied);
						tree.media.set(req.name, content);
					}
					return ok(copied);
				}
				if (routePathname === drive.failedPath)
					return { status: routePathname.endsWith('/changes') ? 410 : 403, text: 'token=fixture' };
				if (tree.items.length && routePathname.startsWith('/drive/v3/files')) {
					const query = routeSearch.get('q') ?? '';
					if (query === 'trashed=false') {
						const activeItems = tree.items.filter(f => !f.trashed);
						const offset = Number(routeSearch.get('pageToken') ?? 0);
						const page = activeItems.slice(offset, offset + drive.flatPageSize);
						const nextPageToken = offset + drive.flatPageSize < activeItems.length
							? String(offset + drive.flatPageSize)
							: undefined;
						return ok({ files: page, ...(nextPageToken ? { nextPageToken } : {}) });
					}
					if (query.includes('in parents') && !query.includes('appProperties'))
						return ok({ files: tree.items.filter(f => !f.trashed && query.includes("'" + f.parents![0] + "' in parents")) });
					const item = tree.items.find(f => routePathname === '/drive/v3/files/' + f.id);
					if (item && routeMethod === 'GET' && routeSearch.get('alt') === 'media') {
						if (tree.interrupt === item.id) return { status: 403, text: 'Download denied' };
						const bin = tree.binaryMedia.get(item.id) ?? tree.binaryMedia.get(item.name);
						if (bin) {
							const arrayBuffer = bin.slice().buffer;
							io.received += arrayBuffer.byteLength;
							return { status: 200, arrayBuffer };
						}
						return media(tree.media.get(item.name) ?? (item.id === 'second' ? 'def' : 'abc'));
					}
					if (item && routeMethod === 'GET') return ok(item);
					if (item && routeMethod === 'PATCH' && typeof routeBody === 'string') {
						const patch = JSON.parse(routeBody) as { trashed?: boolean; name?: string };
						if (patch.trashed) {
							if (item.id === tree.deny) return { status: 404, text: 'File not found' };
							tree.trash.push(item.id);
							if (tree.wait) await tree.wait;
							item.trashed = true;
							return ok(item);
						}
						if (patch.name !== undefined || routeSearch.has('addParents')) {
							if (patch.name !== undefined) item.name = patch.name;
							const addParent = routeSearch.get('addParents');
							if (addParent) item.parents = [addParent];
							return ok(item);
						}
					}
				}
				if (routeMethod === 'GET') {
					const revListMatch = /^\/drive\/v3\/files\/([^/]+)\/revisions$/.exec(routePathname);
					if (revListMatch && drive.revisions.has(revListMatch[1]!)) {
						const fixture = drive.revisions.get(revListMatch[1]!)!;
						if (fixture.failList) return { status: 403, text: 'Revisions denied token=fixture' };
						const pageToken = routeSearch.get('pageToken');
						const idx = pageToken ? Number(pageToken) : 0;
						return ok(fixture.pages[idx] ?? { revisions: [] });
					}
					const revMediaMatch = /^\/drive\/v3\/files\/([^/]+)\/revisions\/([^/]+)$/.exec(routePathname);
					if (revMediaMatch && routeSearch.get('alt') === 'media' && drive.revisions.has(revMediaMatch[1]!)) {
						const fixture = drive.revisions.get(revMediaMatch[1]!)!;
						const revId = revMediaMatch[2]!;
						if (fixture.failDownload?.has(revId)) return { status: 403, text: 'Revision download denied token=fixture' };
						const bodyText = fixture.media.get(revId);
						if (bodyText === undefined) return { status: 404, text: 'Revision not found' };
						return media(bodyText);
					}
					switch (routePathname) {
						case '/drive/v3/about': return ok({ user: account });
						case '/drive/v3/files/generateIds': {
							const count = Number(routeSearch.get('count') ?? 1);
							drive.generateIdsCounts.push(count);
							const size = Math.max(1, Math.min(count, 1000));
							const batch = drive.generateIdsCounts.length;
							const ids = Array.from({ length: size }, (_, i) =>
								i === size - 1 && batch === 1 ? 'copy' : `gen-${batch}-${i}`,
							);
							return ok({ ids });
						}
						case '/drive/v3/files':
							if (drive.badListing) return { status: 200, get json(): object { throw new SyntaxError('Invalid response token=fixture'); } };
							if (routeSearch.get('q')?.includes('appProperties')) return ok({ files: drive.tagged ? [{ id: 'folder' }] : [] });
							if (routeSearch.get('q')?.includes("'root' in parents")) return ok({ files: drive.byName.map(id => ({ id })) });
							if (drive.empty) return ok({ files: [] });
							if (drive.emptyFolder) {
								return ok({ files: routeSearch.get('q')?.includes("'empty' in parents") ? [] : [
									remote, { id: 'empty', name: 'Empty', parents: ['folder'], mimeType: 'application/vnd.google-apps.folder' },
								] });
							}
							if (routeSearch.get('q') === 'trashed=false') {
								const list: DriveApiFile[] = uploadedCopy ? [remote, uploadedCopy] : [remote];
								if (remote.parents[0] !== 'folder') {
									list.unshift({ id: 'config', name: '.obsidian', mimeType: 'application/vnd.google-apps.folder', parents: ['folder'] });
								}
								return ok({ files: list });
							}
							if (remote.parents[0] === 'folder' || routeSearch.get('q')?.includes("'config' in parents"))
								return ok({ files: uploadedCopy ? [remote, uploadedCopy] : [remote] });
							return ok({ files: [{ id: 'config', name: '.obsidian', mimeType: 'application/vnd.google-apps.folder', parents: ['folder'] }] });
						case '/drive/v3/files/copy': return ok(uploadedCopy ?? createdFolders.get('copy') ?? { id: 'copy', name: 'Demo', mimeType: 'application/vnd.google-apps.folder' });
						case '/drive/v3/files/folder': return ok({ id: 'folder', name: drive.folderName, mimeType: 'application/vnd.google-apps.folder' });
						case '/drive/v3/files/note/revisions':
							return ok(routeSearch.get('pageToken') === 'second' ? {
								revisions: [{ id: 'old', modifiedTime: note.modifiedTime, keepForever: true, size: '3',
									md5Checksum: createHash('md5').update('old').digest('hex') }],
							} : { revisions: [{ id: 'unavailable', modifiedTime: note.modifiedTime }], nextPageToken: 'second' });
						case '/drive/v3/files/note/revisions/old':
							if (routeSearch.get('alt') === 'media') return media(drive.revisionData);
							break;
						case '/drive/v3/files/note':
							if (drive.inaccessible) return { status: 403, text: 'token=fixture' };
							if (routeSearch.get('alt') !== 'media') return ok(remote);
							drive.onDownload();
							return media('abc');
						case '/drive/v3/changes/startPageToken': return ok({ startPageToken: 'initial' });
						case '/drive/v3/changes':
							cursors.push(routeSearch.get('pageToken')!);
							if (drive.moreChanges && routeSearch.get('pageToken') === 'current') return ok({ nextPageToken: 'second-page' });
							if (!routeSearch.get('fields')?.includes('changes(')) return ok({ newStartPageToken: 'next' });
							return ok({ changes: tree.changes, newStartPageToken: 'next' });
						default: {
							const folderId = routePathname.startsWith('/drive/v3/files/') ? routePathname.slice('/drive/v3/files/'.length) : '';
							const created = createdFolders.get(folderId) ?? copiedFiles.get(folderId);
							if (created) return ok(created);
						}
					}
				}
				if (drive.allowUpload && routeMethod === 'POST' && routePathname === '/upload/drive/v3/files' && routeSearch.get('uploadType') === 'resumable' && typeof routeBody === 'string') {
					const metadata = JSON.parse(routeBody) as { id?: string; name?: string; parents?: string[] };
					const sessionId = `resumable-${++batchSeq}`;
					resumableSessions.set(sessionId, {
						id: metadata.id ?? sessionId,
						name: metadata.name ?? 'file.bin',
						parents: metadata.parents ?? ['folder'],
						size: Number(routeHeaders?.['X-Upload-Content-Length'] ?? 0),
						chunks: [],
					});
					return { status: 200, headers: { location: `https://www.googleapis.com/upload/session/${sessionId}` }, json: {} };
				}
				if (drive.allowUpload && routeMethod === 'PUT' && routePathname.startsWith('/upload/session/')) {
					const sessionId = routePathname.slice('/upload/session/'.length);
					const session = resumableSessions.get(sessionId);
					if (session && routeBody instanceof ArrayBuffer) {
						const range = routeHeaders?.['Content-Range'] ?? '';
						const match = range.match(/^bytes (\d+)-(\d+)\/(\d+)$/);
						session.chunks.push(new Uint8Array(routeBody));
						const end = Number(match?.[2] ?? 0);
						const total = Number(match?.[3] ?? 0);
						if (end + 1 < total) {
							return { status: 308, headers: { range: `bytes=0-${end}` }, json: {} };
						}
						const merged = Buffer.concat(session.chunks);
						const uploaded: DriveApiFile = {
							id: session.id, name: session.name, parents: session.parents,
							mimeType: 'application/octet-stream', size: String(merged.byteLength),
							md5Checksum: createHash('md5').update(merged).digest('hex'),
							modifiedTime: note.modifiedTime, trashed: false, version: '1',
						};
						writes.set(session.name, `<binary:${merged.byteLength}>`);
						if (tree.items.length) tree.items.push(uploaded);
						resumableSessions.delete(sessionId);
						return ok(uploaded);
					}
				}
				const uploadTarget = routeMethod === 'PATCH' && routePathname.startsWith('/upload/drive/v3/files/')
					? (routePathname === '/upload/drive/v3/files/note' ? remote : tree.items.find(f => routePathname === '/upload/drive/v3/files/' + f.id))
					: undefined;
				if (drive.allowUpload && ((routeMethod === 'POST' && routePathname === '/upload/drive/v3/files') || uploadTarget)) {
					const rawBuf = Buffer.from(routeBody as ArrayBuffer);
					const sep = Buffer.from('\r\n\r\n');
					const firstSep = rawBuf.indexOf(sep);
					const secondSep = rawBuf.indexOf(sep, firstSep + 4);
					const metaEnd = rawBuf.indexOf(Buffer.from('\r\n'), firstSep + 4);
					const metadata = JSON.parse(rawBuf.subarray(firstSep + 4, metaEnd).toString('utf8')) as {
						name?: string; id?: string; parents?: string[]; mimeType?: string; modifiedTime?: string;
					};
					const closingIdx = rawBuf.lastIndexOf(Buffer.from('\r\n--'));
					const rawContent = rawBuf.subarray(secondSep + 4, closingIdx);
					const content = rawContent.toString('utf8');
					uploads.push(content);
					if (tree.wait) await tree.wait;
					if (drive.failUpdate && routeMethod === 'PATCH') return { status: 403, text: 'Bearer fixture raw response' };
					if (drive.failUpload) return { status: 403, text: 'Insufficient permissions' };
					const base = uploadTarget ?? remote;
					const name = metadata.name ?? base.name;
					const mimeType = metadata.mimeType ?? base.mimeType;
					writes.set(name, content);
					let uploaded: DriveApiFile = {
						...base,
						id: metadata.id ?? base.id,
						name,
						mimeType,
						parents: metadata.parents ?? base.parents,
						size: String(rawContent.byteLength),
						md5Checksum: createHash('md5').update(rawContent).digest('hex'),
					};
					if (routeMethod === 'PATCH' && drive.onPatch) {
						uploaded = drive.onPatch(uploaded.id, base, content, uploaded) ?? uploaded;
					}
					if (mimeType === 'application/gzip' || name === '.gdrive-sync-bootstrap.v1.gz') {
						tree.binaryMedia.set(uploaded.id, new Uint8Array(rawContent));
					}
					if (uploadTarget && uploadTarget !== remote) Object.assign(uploadTarget, uploaded);
					if (routeMethod === 'POST') {
						if (metadata.id === 'copy') uploadedCopy = uploaded;
						if (tree.items.length) tree.items.push(uploaded);
					}
					return ok(uploaded);
				}
				return undefined;
			};

			if (pathname === '/token' && method === 'POST' && typeof body === 'string') {
				const params = new URLSearchParams(body);
				const cid = params.get('client_id');
				const csec = params.get('client_secret');
				const rtok = params.get('refresh_token');
				if (cid && csec && rtok && (
					(cid === 'demo' && csec === 'sample' && rtok === 'fixture') ||
					drive.extraTokens.has(`${cid}\0${csec}\0${rtok}`)
				)) {
					const rotated = drive.rotateRefreshToken;
					drive.rotateRefreshToken = '';
					if (rotated) drive.extraTokens.add(`${cid}\0${csec}\0${rotated}`);
					const payload = {
						access_token: 'sample',
						expires_in: 3600,
						...(rotated ? { refresh_token: rotated } : {}),
					};
					return { status: 200, json: payload };
				}
			}

			if (method === 'POST' && pathname === '/batch/drive/v3' && typeof body === 'string') {
				const boundaryMatch = (contentType ?? '').match(/boundary=(?:"([^"]+)"|([^\s;]+))/i);
				const reqBoundary = boundaryMatch?.[1] ?? boundaryMatch?.[2] ?? '';
				const rawParts = body.split(`--${reqBoundary}`).slice(1);
				const batchCall = ++batchSeq;
				const respBoundary = `batch_smoke_${batchCall}`;
				const methods: string[] = [];
				const contentIds: string[] = [];
				const parsedParts: {
					idx: number;
					contentId: string;
					subMethod: string;
					subUrl: URL;
					innerBody: string;
				}[] = [];
				for (let idx = 0; idx < rawParts.length; idx++) {
					let chunk = rawParts[idx] ?? '';
					if (chunk.startsWith('--')) break;
					chunk = chunk.replace(/^\r?\n/, '').replace(/\r?\n$/, '');
					if (!chunk.trim()) continue;
					const firstSep = chunk.indexOf('\r\n\r\n');
					const outerHead = chunk.slice(0, firstSep);
					const innerRaw = chunk.slice(firstSep + 4);
					const cidMatch = outerHead.match(/Content-ID:\s*<?([^>\r\n]+)>?/i);
					const contentId = cidMatch?.[1]?.trim() ?? `item-${idx}`;
					const secondSep = innerRaw.indexOf('\r\n\r\n');
					const innerHead = secondSep === -1 ? innerRaw : innerRaw.slice(0, secondSep);
					const innerBody = secondSep === -1 ? '' : innerRaw.slice(secondSep + 4).trim();
					const reqLine = innerHead.split('\r\n')[0] ?? '';
					const reqMatch = reqLine.match(/^([A-Z]+)\s+(\S+)\s+HTTP\/1\.1$/);
					if (!reqMatch) continue;
					parsedParts.push({
						idx,
						contentId,
						subMethod: reqMatch[1]!,
						subUrl: new URL(reqMatch[2]!, 'https://www.googleapis.com'),
						innerBody,
					});
				}
				const respChunks = await Promise.all(parsedParts.map(async ({ idx, contentId, subMethod, subUrl, innerBody }) => {
					methods.push(subMethod);
					contentIds.push(contentId);

					const override = drive.onBatchPart?.({
						index: idx,
						contentId,
						method: subMethod,
						pathname: subUrl.pathname,
						body: innerBody || undefined,
						batchCall,
					});
					let subStatus = 404;
					let subHeaders: Record<string, string> = {};
					let subPayload: unknown = { error: { code: 404, message: 'Not found' } };
					if (override) {
						subStatus = override.status;
						subHeaders = override.headers ?? {};
						subPayload = override.body ?? {};
					} else {
						const routed = await handleDriveRoute(
							subMethod,
							subUrl.pathname,
							subUrl.searchParams,
							innerBody || undefined,
						);
						if (routed) {
							subStatus = routed.status;
							subHeaders = routed.headers ?? {};
							subPayload = routed.json ?? (routed.text ? { error: { code: routed.status, message: routed.text } } : {});
						}
					}
					const extra = Object.entries(subHeaders).map(([k, v]) => `${k}: ${v}`);
					return [
						`--${respBoundary}`,
						'Content-Type: application/http',
						`Content-ID: <response-${contentId}>`,
						'',
						`HTTP/1.1 ${subStatus} ${subStatus === 200 ? 'OK' : 'Error'}`,
						'Content-Type: application/json; charset=UTF-8',
						...extra,
						'',
						JSON.stringify(subPayload),
					].join('\r\n');
				}));
				drive.batchRequests.push({ count: contentIds.length, methods, contentIds });
				const respText = `${respChunks.join('\r\n')}\r\n--${respBoundary}--\r\n`;
				io.received = Buffer.byteLength(respText);
				return {
					status: 200,
					headers: { 'Content-Type': `multipart/mixed; boundary=${respBoundary}` },
					text: respText,
					json: {},
				};
			}

			const routed = await handleDriveRoute(method, pathname, searchParams, body, headers);
			if (routed) return routed;

			unexpected.push(method + ' ' + pathname);
			return { status: 400, json: {} };
		},
	};
	let streamsInFlight = 0;
	const trackStream = <T extends typeof CompressionStream | typeof DecompressionStream>(Ctor: T) =>
		class extends (Ctor as unknown as { new (format: CompressionFormat): CompressionStream }) {
			constructor(format: CompressionFormat) {
				super(format);
				streamsInFlight++;
				let settled = false;
				const finish = () => {
					if (settled) return;
					settled = true;
					streamsInFlight--;
				};
				const readable = this.readable;
				const origGetReader = readable.getReader.bind(readable);
				Object.defineProperty(readable, 'getReader', {
					configurable: true,
					value: () => {
						const reader = origGetReader();
						const origRead = reader.read.bind(reader);
						reader.read = async () => {
							try {
								const res = await origRead();
								if (res.done) finish();
								return res;
							} catch (err) {
								finish();
								throw err;
							}
						};
						const origCancel = reader.cancel.bind(reader);
						reader.cancel = async (reason?: unknown) => {
							finish();
							return origCancel(reason);
						};
						return reader;
					},
				});
			}
		};
	const doc = { visibilityState: 'visible' as 'visible' | 'hidden' };
	const module = { exports: {} as typeof import('../src/main') };
	// 只给生产包注入宿主 API，不提供网络、文件系统和插件内部模块。
	runInNewContext(readFileSync('main.js', 'utf8'), {
		module, require(name: string) {
			if (name !== 'obsidian') throw new Error(name);
			return obsidian;
		},
		window: { setInterval, clearInterval, setTimeout, clearTimeout },
		Date, Error, document: doc, URL, URLSearchParams, TextEncoder, TextDecoder, AbortController,
		CompressionStream: trackStream(CompressionStream),
		DecompressionStream: trackStream(DecompressionStream),
	});
	const flush = async () => {
		await vi.advanceTimersByTimeAsync(0);
		while (streamsInFlight > 0) {
			await new Promise<void>(resolve => realSetImmediate(resolve));
			await vi.advanceTimersByTimeAsync(0);
		}
	};
	async function load() {
		expect(manifest.id).toBe('gdrive-vault-sync-xhs');
		const plugin = new module.exports.default(app as unknown as App, manifest);
		await plugin.onload();
		await flush();
		for (const id of ['preview-sync', 'check-sync-health', 'deep-verify-sync', 'sync-now', 'full-rescan-sync', 'open-sync-log'])
			expect(commands.has(id), id).toBe(true);
		for (const name of ['file-menu', 'focus', 'online', 'visibilitychange', 'blur', 'active-leaf-change', 'create', 'modify', 'delete', 'rename'])
			expect(listeners.has(name), name).toBe(true);
		const pause = (settings as { automaticPause?: number | 'manual' }).automaticPause;
		const adaptive = (settings as { adaptivePolling?: boolean }).adaptivePolling !== false;
		const pollActive = settings.pollIntervalMin > 0 && !(adaptive && doc.visibilityState === 'hidden');
		expect(vi.getTimerCount()).toBe(pause === 'manual' ? 0 : pause || pollActive ? 1 : 0);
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
	async function importCredentials(creds: {
		clientId: string;
		clientSecret: string;
		refreshToken: string;
		oauthScope?: 'drive.file' | 'drive';
		remoteFolderName?: string;
	}) {
		drive.extraTokens.add(`${creds.clientId}\0${creds.clientSecret}\0${creds.refreshToken}`);
		await setting('Account and folder', 'Connection');
		await setting('Import or export credentials', 'Import JSON');
		pasteInput.value = JSON.stringify({
			oauthScope: 'drive.file',
			remoteFolderName: settings.remoteFolderName,
			...creds,
		});
		await select('Import');
		await select('Verify account');
		await select('Save connection');
		await select('Later');
		await setting('Connection', 'Back to overview');
	}
	return { document: doc, requireApiVersion: obsidian.requireApiVersion, getLanguage, saveData, buttons, platform: obsidian.Platform, overview, progress, active, driveIO, stateIO, bodyReads, vault: app.vault, load, select, panel, opened, setting, importCredentials, commandNames, tree, fileManager: app.fileManager, dismiss: async () => { dismiss(); await flush(); }, adapter, drive, uploads, requests, cursors, settings, messages, listeners, expand, writes, remote, account, folders };
}

export { host, statePath, cursorPath, note };
