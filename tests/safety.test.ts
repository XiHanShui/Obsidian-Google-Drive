import { expect, it, vi } from 'vitest';

vi.mock('obsidian', () => {
	class TAbstractFile {
		path: string;
		constructor(path: string) {
			this.path = path;
		}
	}
	class TFile extends TAbstractFile {
		stat: { mtime: number; size: number };
		constructor(path: string, mtime = 1000, size = 0) {
			super(path);
			this.stat = { mtime, size };
		}
	}
	class TFolder extends TAbstractFile {
		children: TAbstractFile[] = [];
	}
	return {
		TAbstractFile,
		Modal: class {},
		TFile,
		TFolder,
		Platform: { isDesktopApp: true },
		requestUrl: vi.fn(),
	};
});

import { createInMemoryEnv } from './vault';
import { requestUrl } from 'obsidian';
import { GoogleDriveClient, type DriveChangeItem } from '../src/drive/client';
import type { GoogleAuthManager } from '../src/drive/auth';
import { SyncStore } from '../src/state/sync-store';
import { runSync, type SyncExecutorOptions } from '../src/sync/executor';
import { DEFAULT_SETTINGS, type SyncState, type RemoteNode, type PluginSettings } from '../src/types';
import { previewGroups } from '../src/ui/review-modal';
import { affectedItems } from '../src/sync/effects';
import { md5String } from '../src/utils/md5';

const bytes = (text: string) => new TextEncoder().encode(text).buffer;
const pluginId = 'gdrive-vault-sync-xhs';
const node = (id: string, name: string, parentId = 'root', body: string | null = 'old'): RemoteNode => ({
	id,
	name,
	parentId,
	type: body === null ? 'folder' : 'file',
	md5: body === null ? '' : md5String(body),
	size: body?.length ?? 0,
	modifiedTime: '2026-01-01T00:00:00Z',
	trashed: false,
});
const note = node('f', 'a.md');
const folder = node('dir', 'box', 'root', null);
type Entry = [string, RemoteNode];
function fixture(
	local: Record<string, string> = {},
	folders: string[] = [],
	entries: Entry[] = [['a.md', note]],
) {
	const env = createInMemoryEnv(local, folders);
	const store = new SyncStore(env.adapter as never, '.obsidian', pluginId);
	const base: SyncState['base'] = {},
		remoteNodes: SyncState['remoteNodes'] = {};
	for (const [path, n] of entries) {
		base[path] = {
			id: n.id,
			path,
			parentId: n.parentId,
			type: n.type,
			localMtime: 1000,
			localSize: n.size,
			md5: n.md5,
			remoteModifiedTime: n.modifiedTime,
		};
		remoteNodes[n.id] = n;
	}
	const drive = {
		requireUnchanged: vi.fn(async () => undefined),
		verifyFolderExists: vi.fn(async () => true),
		findRootFolder: vi.fn(async () => 'new-root'),
		getStartPageToken: async () => 'next',
		listSubtree: async () => ({}),
		listChanges: vi.fn(async () => ({
			changes: [] as DriveChangeItem[],
			newStartPageToken: 'next',
		})),
		downloadFile: async () => bytes('remote'),
		getNode: vi.fn(async (_id: string) => note),
		updateFile: vi.fn(async () => node('f', 'a.md', 'root', 'new')),
		moveOrRename: async (_id: string, _options: { name: string }): Promise<RemoteNode> => {
			throw new Error('timeout');
		},
		trashFile: vi.fn(async () => undefined),
	};
	const confirmMassDelete = vi.fn(async (_plan?: import('../src/types').SyncPlan) => false);
	async function run(
		settings: Partial<PluginSettings> = {},
		options: Partial<SyncExecutorOptions> = {},
	) {
		await store.save({
			version: 1,
			target: {
				accountId: 'account',
				clientId: '',
				scope: 'drive.file',
				vaultName: 'TestVault',
				folderName: 'TestVault',
			},
			rootFolderId: 'root',
			changesPageToken: 'token',
			base,
			remoteNodes,
			lastSyncAt: 1,
		});
		return runSync({
			app: env.app as never,
			auth: { getAccountId: async () => 'account' },
			store,
			drive: drive as unknown as GoogleDriveClient,
			pluginId,
			settings: { ...DEFAULT_SETTINGS, ...settings },
			review: async ({ plan }) => {
				const count = plan.summary.localDeletes + plan.summary.remoteDeletes;
				const threshold = settings.massDeleteThreshold ?? DEFAULT_SETTINGS.massDeleteThreshold;
				if (threshold && count >= threshold && !await confirmMassDelete(plan)) return false;
				return 'sync';
			},
			...options,
		});
	}
	return { env, drive, store, run, confirmMassDelete };
}
it('should preserve the note if root becomes unavailable and a different empty root is selected', async () => {
	const { env, drive, run } = fixture({ 'a.md': 'old' });
	drive.verifyFolderExists.mockResolvedValue(false);
	drive.listChanges.mockResolvedValue({
		newStartPageToken: 'next',
		changes: [{ fileId: 'f', file: { id: 'f', name: 'a.md', mimeType: 'text/plain', trashed: true } }],
	});
	await expect(run()).rejects.toThrow(/folder unavailable/);
	expect(drive.findRootFolder).not.toHaveBeenCalled();
	expect(env.files.has('a.md')).toBe(true);
});
it('should confirm before trashing 100 notes under a single folder', async () => {
	const entries: Entry[] = [
		['box', folder],
		...Array.from(
			{ length: 100 },
			(_, i): Entry => ['box/' + i + '.md', node('f' + i, i + '.md', 'dir')],
		),
	];
	const { drive, confirmMassDelete, run } = fixture({}, [], entries);
	await run();
	expect(confirmMassDelete).toHaveBeenCalled();
	expect(drive.trashFile).not.toHaveBeenCalled();
});
it('should preserve edits saved during a download', async () => {
	const { env, drive, run } = fixture({ 'a.md': 'old' });
	drive.listChanges.mockResolvedValue({
		newStartPageToken: 'next',
		changes: [
			{
				fileId: 'f',
				file: {
					id: 'f',
					name: 'a.md',
					parents: ['root'],
					mimeType: 'text/markdown',
					size: '6',
					md5Checksum: md5String('remote'),
				},
			},
		],
	});
	drive.downloadFile = async () => {
		await env.adapter.write('a.md', 'just typed');
		return bytes('remote');
	};
	await run();
	expect(await env.adapter.read('a.md')).toBe('just typed');
});
it('should not trash source folder when move fails', async () => {
	const { drive, store, run } = fixture(
		{ 'a.md': 'old' },
		[],
		[
			['box', folder],
			['box/a.md', node('f', 'a.md', 'dir')],
		],
	);
	await run();
	expect(drive.trashFile).not.toHaveBeenCalled();
	expect((await store.load()).base['box/a.md']).toBeDefined();
});
it('should leave ignored remote children alone', async () => {
	const { drive, run } = fixture(
		{},
		[],
		[
			['box', folder],
			['box/keep.md', node('f', 'keep.md', 'dir')],
		],
	);
	await run({ ignorePatterns: 'box/keep.md' });
	expect(drive.trashFile).not.toHaveBeenCalled();
});
it('should not persist changes outside the vault', async () => {
	const { drive, store, run } = fixture({ 'a.md': 'old' });
	drive.listChanges.mockResolvedValue({
		newStartPageToken: 'next',
		changes: [
			{
				fileId: 'x',
				file: {
					id: 'x',
					name: 'unrelated',
					parents: ['somewhere'],
					mimeType: 'text/plain',
				},
			},
		],
	});
	await run();
	expect((await store.load()).remoteNodes.x).toBeUndefined();
});
it('should use the newly configured root', async () => {
	const { drive, run } = fixture({ 'a.md': 'old' });
	await expect(run({ remoteFolderName: 'different' })).rejects.toThrow(/target changed/);
	expect(drive.listChanges).not.toHaveBeenCalledWith('token');
});

it('uses one Drive request for an idle poll with a valid access token', async () => {
	const { drive, run } = fixture({ 'a.md': 'old' });
	await run();
	expect(drive.verifyFolderExists.mock.calls.length + drive.listChanges.mock.calls.length).toBe(1);
});

it('resumes at the byte acknowledged by Drive after a partial chunk', async () => {
	const client = new GoogleDriveClient({
		getAccessToken: async () => 'test',
	} as unknown as GoogleAuthManager);
	const req = vi.mocked(requestUrl);
	const response = (status: number, headers: Record<string, string>) => ({
		status,
		headers,
		json: { id: 'file' },
		text: '',
		arrayBuffer: new ArrayBuffer(0),
	});
	req
		.mockResolvedValueOnce({ ...response(200, {}), json: { ids: ['file'] } })
		.mockResolvedValueOnce(response(200, { location: 'https://example.invalid/session' }))
		.mockResolvedValueOnce(response(308, { range: 'bytes=0-1048575' }))
		.mockResolvedValueOnce(response(308, { range: 'bytes=0-3145727' }))
		.mockResolvedValueOnce(response(308, { range: 'bytes=0-5242879' }))
		.mockResolvedValueOnce(response(200, {}));
	const result = client.uploadFile(
		'file.pdf',
		'root',
		new ArrayBuffer(6 * 1024 * 1024),
		'application/pdf',
	);
	await result;
	const secondChunk = req.mock.calls[3]?.[0];
	expect(typeof secondChunk === 'object' && secondChunk.headers?.['Content-Range']).toMatch(
		/^bytes 1048576-/,
	);
});

it('aborts before applying a download or saving a checkpoint after unload', async () => {
	const { env, drive, store, run } = fixture({ 'a.md': 'old' });
	await run();
	const controller = new AbortController();
	drive.listChanges.mockResolvedValue({
		newStartPageToken: 'late',
		changes: [
			{
				fileId: 'b',
				file: {
					id: 'b',
					name: 'b.md',
					parents: ['root'],
					mimeType: 'text/markdown',
					md5Checksum: md5String('remote'),
				},
			},
		],
	});
	drive.downloadFile = async () => {
		controller.abort();
		return bytes('remote');
	};
	await expect(
		runSync({
			app: env.app as never,
			auth: { getAccountId: async () => 'account' },
			pluginId,
			drive: drive as unknown as GoogleDriveClient,
			store,
			settings: DEFAULT_SETTINGS,
			signal: controller.signal,
		}),
	).rejects.toThrow();
	expect(env.files.has('b.md')).toBe(false);
	expect((await store.load()).changesPageToken).toBe('next');
});

it('refuses a different account even with an unchanged root name', async () => {
	const { env, drive, store, run } = fixture({ 'a.md': 'old' });
	await run();
	drive.listChanges.mockClear();
	await expect(
		runSync({
			app: env.app as never,
			auth: { getAccountId: async () => 'other' },
			pluginId,
			drive: drive as unknown as GoogleDriveClient,
			store,
			settings: DEFAULT_SETTINGS,
		}),
	).rejects.toThrow(/target changed/);
	expect(drive.listChanges).not.toHaveBeenCalled();
});

it('checks local content again after the user reviews the deletion list', async () => {
	const { env, drive, run } = fixture({ 'a.md': 'old' });
	drive.listChanges.mockResolvedValue({
		newStartPageToken: 'new',
		changes: [{ fileId: 'f', file: { id: 'f', name: 'a.md', mimeType: 'text/plain', trashed: true } }],
	});
	const review = vi.fn(async ({ changed }: { changed: boolean }) => {
		if (changed) return false;
		env.files.set('a.md', { content: bytes('new'), mtime: 1000 });
		return 'sync' as const;
	});
	expect((await run({ massDeleteThreshold: 1 }, { review })).status).toBe('cancelled');
	expect(review).toHaveBeenCalledTimes(2);
	expect(await env.adapter.read('a.md')).toBe('new');
});

it('does not trash Drive when a local directory is restored during the subtree check', async () => {
	const { drive, env, run } = fixture({}, [], [['box', folder]]);
	drive.listSubtree = async () => {
		env.folders.add('box');
		return {};
	};
	expect((await run()).status).toBe('partial');
	expect(drive.trashFile).not.toHaveBeenCalled();
});

it('blocks folder trash when a new file appears after planning', async () => {
	const { drive, run } = fixture({}, [], [['box', folder]]);
	drive.listSubtree = async () => ({ late: node('late', 'late.md', 'dir') });
	expect((await run()).status).toBe('partial');
	expect(drive.trashFile).not.toHaveBeenCalled();
});

it('saves only a small cursor on an idle poll and ignores it after a reset', async () => {
	const { env, run, store } = fixture({ 'a.md': 'old' });
	await run();
	expect(env.adapter.write.mock.calls.map((c) => c[0].split('/').pop())).toEqual([
		'local-state.json.next',
		'local-cursor.json',
	]);
	expect((await store.load()).changesPageToken).toBe('next');
	await store.reset();
	expect((await store.load()).changesPageToken).toBe('');
});

it('keeps the original checkpoint if a download fails checksum validation', async () => {
	const { env, drive, run, store } = fixture({ 'a.md': 'old' });
	drive.listChanges.mockResolvedValue({
		newStartPageToken: 'new',
		changes: [
			{
				fileId: 'f',
				file: {
					id: 'f',
					name: 'a.md',
					parents: ['root'],
					mimeType: 'text/markdown',
					md5Checksum: md5String('different'),
				},
			},
		],
	});
	expect((await run()).status).toBe('partial');
	expect(await env.adapter.read('a.md')).toBe('old');
	expect((await store.load()).changesPageToken).toBe('token');
});

it('does not auto-bind an empty index or silently replace a damaged one', async () => {
	const { env, drive, store } = fixture();
	const sync = () =>
		runSync({
			app: env.app as never,
			auth: { getAccountId: async () => 'account' },
			pluginId,
			drive: drive as unknown as GoogleDriveClient,
			store,
			settings: DEFAULT_SETTINGS,
		});
	await expect(sync()).rejects.toThrow(/manually/);
	await env.adapter.write(store.getStateFilePath(), '{');
	await expect(sync()).rejects.toThrow();
	expect(drive.findRootFolder).not.toHaveBeenCalled();
});

it.each([false, true])(
	'syncs folder deletion across two devices, preserving offline edits = %s',
	async (edited) => {
		const desktop = createInMemoryEnv({ 'box/a.md': 'old' }, ['box']);
		const mobile = createInMemoryEnv({}, []);
		const stores = [desktop, mobile].map(
			(env) => new SyncStore(env.adapter as never, '.obsidian', pluginId),
		);
		const nodes: Record<string, RemoteNode> = {};
		const changes: DriveChangeItem[] = [];
		const drive = {
			findRootFolder: async () => 'root',
			verifyFolderExists: async () => true,
			getStartPageToken: async () => String(changes.length),
			listChanges: async (token: string) => ({
				changes: changes.slice(Number(token)),
				newStartPageToken: String(changes.length),
			}),
			listSubtree: async (id: string) =>
				Object.fromEntries(Object.entries(nodes).filter(([, n]) => id === 'root' || n.parentId === id)),
			requireUnchanged: async (n: RemoteNode) => expect(nodes[n.id]).toEqual(n),
			getNode: async (id: string) => ({ ...(id === 'dir' ? folder : node('f', 'a.md', 'dir')), trashed: true }),
			createFolder: async () => (nodes.dir = folder),
			uploadFile: async (name: string, parent: string, content: ArrayBuffer) =>
				(nodes.f = node('f', name, parent, new TextDecoder().decode(content))),
			downloadFile: async () => bytes('old'),
			trashFile: vi.fn(async (id: string) => {
				changes.push({
					fileId: id,
					file: { id, name: 'box', mimeType: 'application/vnd.google-apps.folder', trashed: true },
				});
				delete nodes.dir;
				delete nodes.f;
			}),
		};
		async function sync(device: 0 | 1) {
			const result = await runSync({
				app: (device === 0 ? desktop : mobile).app as never,
				auth: { getAccountId: async () => 'account' },
				pluginId,
				drive: drive as unknown as GoogleDriveClient,
				store: stores[device]!,
				settings: DEFAULT_SETTINGS,
				allowInitial: true,
				review: async () => 'sync',
			});
			expect(result.errors).toEqual([]);
			return result;
		}
		await sync(0);
		await sync(1);
		expect(await mobile.adapter.read('box/a.md')).toBe('old');
		expect((await sync(1)).downloads).toBe(0);
		if (edited) await mobile.adapter.write('box/a.md', 'mobile edit');
		desktop.files.delete('box/a.md');
		desktop.folders.delete('box');
		await sync(0);
		expect(drive.trashFile).toHaveBeenCalledExactlyOnceWith('dir');
		await sync(1);
		expect(mobile.folders.has('box')).toBe(edited);
		expect(mobile.files.has('box/a.md')).toBe(edited);
		if (edited) expect(nodes.f?.md5).toBe(md5String('mobile edit'));
	},
);

it.each([
	{ fileId: 'f', removed: true },
	{ fileId: 'f' },
	{ fileId: 'f', file: { id: 'f', name: 'a.md', parents: ['outside'], mimeType: 'text/plain' } },
])('stops without deleting or committing when a visible item becomes unavailable %j', async (change) => {
	const { env, drive, store, run } = fixture({ 'a.md': 'old' });
	drive.listChanges.mockResolvedValue({ changes: [change], newStartPageToken: 'next' });
	await expect(run()).rejects.toThrow(/unavailable/);
	expect(await env.adapter.read('a.md')).toBe('old');
	expect((await store.load()).changesPageToken).toBe('token');
	expect(drive.trashFile).not.toHaveBeenCalled();
});

it('requires evidence of trash for missing entries on a full scan', async () => {
	const { env, drive, run } = fixture({ 'a.md': 'old' });
	await expect(run({}, { forceFullScan: true })).rejects.toThrow(/unavailable/);
	expect(env.files.has('a.md')).toBe(true);
	drive.getNode.mockResolvedValue({ ...note, trashed: true });
	expect((await run({}, { forceFullScan: true })).deletes).toBe(1);
	expect(env.files.has('a.md')).toBe(false);
});

it('ignores an older removal when access was restored in the same change stream', async () => {
	const { drive, run } = fixture({ 'a.md': 'old' });
	drive.listChanges.mockResolvedValue({
		changes: [
			{ fileId: 'f', removed: true },
			{
				fileId: 'f',
				file: {
					id: 'f',
					name: 'a.md',
					mimeType: 'text/plain',
					parents: ['root'],
					md5Checksum: note.md5,
					modifiedTime: note.modifiedTime,
					size: '3',
				},
			},
		],
		newStartPageToken: 'next',
	});
	expect((await run()).deletes).toBe(0);
});

function renameFixture(onDrive: boolean, extra: Entry[] = []) {
	const root = onDrive ? 'new' : 'box';
	const sub = node('sub', 'nested', 'dir', null);
	const a = node('a', 'a.md', 'dir', 'first');
	const b = node('b', 'b.md', 'sub', 'second');
	const fx = fixture(
		{ [root + '/a.md']: 'first', [root + '/nested/b.md']: 'second' },
		[root, root + '/nested'],
		[['box', folder], ['box/nested', sub], ['box/a.md', a], ['box/nested/b.md', b], ...extra],
	);
	const move = vi.fn(async (id: string, { name }: { name: string }) => ({ ...folder, id, name }));
	fx.drive.moveOrRename = move;
	fx.drive.listSubtree = async () => ({ a, b, sub });
	if (!onDrive)
		fx.drive.listChanges.mockResolvedValue({
			newStartPageToken: 'next',
			changes: [
				{
					fileId: 'dir',
					file: {
						id: 'dir',
						name: 'new',
						parents: ['root'],
						mimeType: 'application/vnd.google-apps.folder',
						modifiedTime: folder.modifiedTime,
					},
				},
			],
		});
	return { ...fx, move };
}

it.each([true, false])('reviews a single nested rename with all descendants, onDrive = %s', async onDrive => {
	const { run, move, env } = renameFixture(onDrive);
	const result = await run({}, { preview: true, review: async ({ plan }) => {
		expect(affectedItems(plan)).toBe(4);
		expect([...previewGroups(plan).values()]).toEqual([['box/a.md', 'box/nested/', 'box/nested/b.md']]);
		return false;
	} });
	expect(result.status).toBe('cancelled');
	expect(move).not.toHaveBeenCalled();
	expect(env.app.fileManager.renameFile).not.toHaveBeenCalled();
});

it.each([true, false])('renames an intact nested directory once, onDrive = %s', async (onDrive) => {
	const { env, drive, store, run, move, confirmMassDelete } = renameFixture(onDrive);
	const result = await run({ massDeleteThreshold: 1 });
	expect(result).toMatchObject({ status: 'ok', moves: 1, deletes: 0, downloads: 0, uploads: 0 });
	expect(confirmMassDelete).not.toHaveBeenCalled();
	expect(drive.trashFile).not.toHaveBeenCalled();
	expect(move).toHaveBeenCalledTimes(onDrive ? 1 : 0);
	if (onDrive) expect(move).toHaveBeenCalledWith('dir', { name: 'new' });
	expect(env.app.fileManager.renameFile).toHaveBeenCalledTimes(onDrive ? 0 : 1);
	expect(await env.adapter.read('new/nested/b.md')).toBe('second');
	const saved = await store.load();
	expect(saved.base.box).toBeUndefined();
	expect(saved.base['new']?.id).toBe('dir');
	expect(saved.base['new/nested/b.md']?.id).toBe('b');
	expect(saved.remoteNodes.dir?.name).toBe('new');
	drive.listChanges.mockResolvedValue({ changes: [], newStartPageToken: 'after' });
	const next = await runSync({
		app: env.app as never,
		auth: { getAccountId: async () => 'account' },
		store,
		drive: drive as unknown as GoogleDriveClient,
		pluginId,
		settings: DEFAULT_SETTINGS,
	});
	expect(next).toMatchObject({ status: 'ok', moves: 0, deletes: 0, downloads: 0, uploads: 0 });
});

it('renames a Drive folder directly without listing its Drive subtree and fails closed on unexpected Drive rename results', async () => {
	const { drive, move, store, run } = renameFixture(true);
	const listSubtree = vi.fn(async () => ({ extra: node('extra', 'x', 'dir') }));
	drive.listSubtree = listSubtree;
	move.mockResolvedValueOnce({ ...folder, name: 'new', parentId: 'moved-elsewhere' });
	expect((await run()).status).toBe('partial');
	expect(listSubtree).not.toHaveBeenCalled();
	expect(move).toHaveBeenCalledTimes(1);
	expect(drive.trashFile).not.toHaveBeenCalled();
	expect((await store.load()).changesPageToken).toBe('token');
});

it('keeps the local folder when an empty Drive subfolder appears after a matching review', async () => {
	const { env, drive, run } = renameFixture(false);
	const listSubtree = drive.listSubtree;
	drive.listSubtree = async () => ({ ...await listSubtree(), late: node('late', 'new', 'sub', null) });
	const result = await run({}, { preview: true });
	expect(result.status).toBe('partial');
	expect(env.app.fileManager.renameFile).not.toHaveBeenCalled();
	expect(await env.adapter.read('box/nested/b.md')).toBe('second');
});

it('blocks a Drive folder rename when an untracked local file appears during local directory verification', async () => {
	const { run, move, env, drive } = renameFixture(true);
	const listSubtree = vi.fn(drive.listSubtree);
	drive.listSubtree = listSubtree;
	const list = env.adapter.list.getMockImplementation()!;
	env.adapter.list.mockImplementation(async path => {
		if (path === 'new') env.files.set('new/untracked.md', { content: bytes('late'), mtime: 2000 });
		return list(path);
	});
	expect(await run({}, { preview: true })).toMatchObject({ status: 'partial', moves: 0 });
	expect(listSubtree).not.toHaveBeenCalled();
	expect(move).not.toHaveBeenCalled();
});

it('keeps the Drive folder when a local child stat changes during directory verification', async () => {
	const { env, move, run } = renameFixture(true);
	const list = env.adapter.list.getMockImplementation()!;
	env.adapter.list.mockImplementation(async path => {
		if (path === 'new') env.files.set('new/nested/b.md', { content: bytes('edited-longer'), mtime: 2000 });
		return list(path);
	});
	const result = await run({}, { preview: true });
	expect(result.status).toBe('partial');
	expect(move).not.toHaveBeenCalled();
	expect(await env.adapter.read('new/nested/b.md')).toBe('edited-longer');
});

it('does not relocate a hidden local child when receiving a folder rename', async () => {
	const { env, run } = renameFixture(false);
	env.files.set('box/private.md', { content: bytes('private'), mtime: 1000 });
	const result = await run({ ignorePatterns: 'box/private.md' });
	expect(result.status).toBe('partial');
	expect(env.app.fileManager.renameFile).not.toHaveBeenCalled();
	expect(env.files.has('box/private.md')).toBe(true);
});

it('detects a same-size edit even with a preserved timestamp and uploads optimistically without pre-write GETs', async () => {
	const { drive, run } = fixture({ 'a.md': 'new' }, [], [['a.md', { ...note, version: '1' }]]);
	drive.updateFile.mockResolvedValue({ ...node('f', 'a.md', 'root', 'new'), version: '2' });
	const result = await run({}, { dirtyPaths: new Set(['a.md']) });
	expect(result.uploads).toBe(1);
	expect(drive.updateFile).toHaveBeenCalledTimes(1);
	expect(drive.requireUnchanged).not.toHaveBeenCalled();
	expect(drive.verifyFolderExists).not.toHaveBeenCalled();
});

it('loads legacy snapshots and preserves diverged metadata when writing compact checkpoints', async () => {
	const { env, store, run } = fixture({ 'a.md': 'old' });
	await run();
	const old = await store.load();
	const path = store.getStateFilePath();
	await env.adapter.write(path, JSON.stringify(old));
	expect(await store.load()).toEqual(old);
	old.remoteNodes.f!.md5 = md5String('different');
	await store.save(old);
	expect((await store.load()).base['a.md']?.md5).toBe(note.md5);
	old.remoteNodes.f!.md5 = note.md5;
	await store.save(old);
	const raw = await env.adapter.read(path);
	expect(raw.length).toBeLessThan(JSON.stringify(old).length);
	await env.adapter.write(path, JSON.stringify({ ...(JSON.parse(raw) as object), remoteNodes: {} }));
	await expect(store.load()).rejects.toThrow(/metadata/);
});

it('skips the full index rewrite for a matching Drive echo', async () => {
	const { env, drive, run } = fixture({ 'a.md': 'old' });
	drive.listChanges.mockResolvedValue({
		newStartPageToken: 'next',
		changes: [
			{
				fileId: 'f',
				file: {
					id: 'f',
					name: 'a.md',
					mimeType: 'text/plain',
					parents: ['root'],
					modifiedTime: note.modifiedTime,
					md5Checksum: note.md5,
					size: '3',
				},
			},
		],
	});
	expect((await run()).status).toBe('ok');
	expect(env.adapter.write.mock.calls.at(-1)?.[0]).toContain('local-cursor.json');
});

it('keeps the original deletion guard for an unrelated folder alongside a rename', async () => {
	const { run, move, confirmMassDelete } = renameFixture(true, [
		['other', node('other', 'other', 'root', null)],
	]);
	const result = await run({ massDeleteThreshold: 1 });
	expect(result.status).toBe('cancelled');
	expect(confirmMassDelete).toHaveBeenCalledWith(
		expect.objectContaining({ deletePreview: { local: [], remote: ['other/'] } }),
	);
	expect(move).not.toHaveBeenCalled();
});

it('does not mistake two unpaired empty folders for a proven rename', async () => {
	const { run, drive, confirmMassDelete } = fixture({}, ['new'], [['box', folder]]);
	expect((await run({ massDeleteThreshold: 1 })).status).toBe('cancelled');
	expect(confirmMassDelete).toHaveBeenCalledWith(
		expect.objectContaining({ deletePreview: { local: [], remote: ['box/'] } }),
	);
	expect(drive.trashFile).not.toHaveBeenCalled();
});

it('fails closed if the bound root disappears in changes before a single update', async () => {
	const { run, drive, store } = fixture({ 'a.md': 'new' });
	drive.listChanges.mockResolvedValue({
		newStartPageToken: 'next',
		changes: [{ fileId: 'root', removed: true }],
	});
	await expect(run({}, { dirtyPaths: new Set(['a.md']) })).rejects.toThrow(/folder unavailable/);
	expect(drive.updateFile).not.toHaveBeenCalled();
	expect((await store.load()).changesPageToken).toBe('token');
});

it('creates siblings concurrently, never exceeding four Drive calls or using an unresolved parent', async () => {
	const folders = Array.from({ length: 8 }, (_, i) => 'top' + i);
	const { run, drive } = fixture({}, [...folders, ...folders.map((p) => p + '/nested')], []);
	const ready = new Set(['root']);
	let active = 0,
		peak = 0;
	Object.assign(drive, {
		createFolder: async (name: string, parent: string) => {
			expect(ready.has(parent)).toBe(true);
			peak = Math.max(peak, ++active);
			await Promise.resolve();
			const id = parent + '-' + name;
			ready.add(id);
			active--;
			return node(id, name, parent, null);
		},
	});
	const result = await run({}, { preview: true, review: async ({ plan }) => {
		expect(previewGroups(plan).get('Create folder on Drive')).toHaveLength(16);
		return 'sync';
	} });
	expect(result).toMatchObject({ status: 'ok', folderCreates: 16, uploads: 0 });
	expect(ready.size).toBe(17);
	expect(peak).toBe(4);
});

it('reduces a 183-file, ten-folder rename to one write with no delete or upload', async () => {
	const entries: Entry[] = [['box', folder]];
	const folders = ['new'];
	const files: Record<string, string> = {};
	const descendants: Record<string, RemoteNode> = {};
	for (let i = 0; i < 9; i++) {
		const id = 'sub' + i;
		const dir = node(id, id, folder.id, null);
		entries.push(['box/' + id, dir]);
		folders.push('new/' + id);
		descendants[id] = dir;
	}
	for (let i = 0; i < 183; i++) {
		const parent = 'sub' + (i % 9);
		const name = i + '.md';
		const child = node('f' + i, name, parent, 'note' + i);
		entries.push(['box/' + parent + '/' + name, child]);
		files['new/' + parent + '/' + name] = 'note' + i;
		descendants[child.id] = child;
	}
	const { drive, run, store, env } = fixture(files, folders, entries);
	const listSubtree = vi.fn(async () => descendants);
	drive.listSubtree = listSubtree;
	const move = vi.fn(async () => ({ ...folder, name: 'new' }));
	drive.moveOrRename = move;
	const result = await run({ massDeleteThreshold: 1 }, { folderRename: { from: 'box', to: 'new' } });
	expect(env.app.vault.readBinary).toHaveBeenCalledTimes(0);
	expect(listSubtree).not.toHaveBeenCalled();
	expect(result).toMatchObject({ status: 'ok', moves: 1, movedItems: 193, uploads: 0, downloads: 0, deletes: 0 });
	expect(move).toHaveBeenCalledExactlyOnceWith('dir', { name: 'new' });
	expect(drive.trashFile).not.toHaveBeenCalled();
	const saved = await store.load();
	for (const [path, item] of entries) {
		expect(saved.base[path]).toBeUndefined();
		expect(saved.base['new' + path.slice(3)]?.id).toBe(item.id);
	}
});

it('reviews trash separately and reports all files and folders, including a single cascade on Drive', async () => {
	const sub = node('sub', 'nested', 'dir', null);
	const a = node('a', 'a.md', 'sub');
	const { run, drive, env } = fixture({ 'gone/b.md': 'old' }, ['gone'], [
		['box', folder], ['box/nested', sub], ['box/nested/a.md', a],
		['gone', node('g', 'gone', 'root', null)], ['gone/b.md', node('b', 'b.md', 'g')],
	]);
	drive.listSubtree = async () => ({ sub, a });
	drive.getNode.mockImplementation(async id => ({
		...(id === 'g' ? node('g', 'gone', 'root', null) : node('b', 'b.md', 'g')), trashed: true,
	}));
	drive.listChanges.mockResolvedValue({
		changes: [{ fileId: 'g', file: { id: 'g', name: 'gone', mimeType: 'application/vnd.google-apps.folder', trashed: true } }],
		newStartPageToken: 'next',
	});
	const result = await run({}, { review: async ({ plan }) => {
		expect(affectedItems(plan)).toBe(5);
		expect(previewGroups(plan)).toEqual(new Map([
			['Trash on this device', ['gone/', 'gone/b.md']],
			['Trash on Drive', ['box/', 'box/nested/', 'box/nested/a.md']],
		]));
		return 'sync';
	} });
	expect(result).toMatchObject({ status: 'ok', deletes: 5, folderRemovals: 3 });
	expect(drive.trashFile).toHaveBeenCalledExactlyOnceWith('dir');
	expect(env.folders.has('gone')).toBe(false);
	expect(env.files.has('gone/b.md')).toBe(false);
});

it.each(['rename', 'trash'])('requires fresh approval for a revised descendant before a folded Drive %s', async effect => {
	const { run, drive, env, move } = renameFixture(true);
	if (effect === 'trash') {
		env.folders.clear();
		env.files.clear();
	}
	const decisions: boolean[] = [];
	const result = await run({}, { preview: true, review: async ({ changed }) => {
		decisions.push(changed);
		if (changed) return false;
		drive.listChanges.mockResolvedValue({
			changes: [{ fileId: 'b', file: {
				id: 'b', name: 'b.md', parents: ['sub'], mimeType: 'text/plain',
				modifiedTime: '2026-06-01T00:00:00Z', size: '6', md5Checksum: md5String('second'),
			} }],
			newStartPageToken: 'next',
		});
		return 'sync';
	} });
	expect(decisions).toEqual([false, true]);
	expect(result.status).toBe('cancelled');
	expect(move).not.toHaveBeenCalled();
	expect(drive.trashFile).not.toHaveBeenCalled();
});

it('omits ancestor removals from review while a local child is excluded', async () => {
	const { run, drive, env } = fixture({ 'box/private.md': 'private' }, ['box'], [['box', folder]]);
	drive.listChanges.mockResolvedValue({
		changes: [{ fileId: 'dir', file: { id: 'dir', name: 'box', mimeType: 'application/vnd.google-apps.folder', trashed: true } }],
		newStartPageToken: 'next',
	});
	const result = await run({ ignorePatterns: 'box/private.md' }, {
		preview: true, review: async ({ plan }) => {
			expect(plan.deletePreview.local).toEqual([]);
			return 'sync';
		},
	});
	expect(result.deletes).toBe(0);
	expect(await env.adapter.read('box/private.md')).toBe('private');
});

it.each([
	{ dir: 'box', file: 'photo.png', exclude: { syncAttachments: false } },
	{ dir: '.obsidian', file: 'bookmarks.json', exclude: { configGroups: [] } },
])('reviews a one-sided change after restoring $file', async ({ dir, file, exclude }) => {
	const path = dir + '/' + file;
	const { env, run, drive, store } = fixture({ [path]: 'old' }, [dir], [
		[dir, node('dir', dir, 'root', null)], [path, node('f', file, 'dir')],
	]);
	const config = dir === '.obsidian';
	expect((await run({ syncConfigDir: config, ...exclude })).deletes).toBe(0);
	await env.adapter.write(path, 'new');
	drive.updateFile.mockResolvedValue(node('f', file, 'dir', 'new'));
	const result = await runSync({
		app: env.app as never, auth: { getAccountId: async () => 'account' }, pluginId,
		drive: drive as unknown as GoogleDriveClient, store,
		settings: { ...DEFAULT_SETTINGS, syncConfigDir: config },
		review: async ({ plan }) => {
			expect(plan.actions).toContainEqual(expect.objectContaining({ kind: 'uploadUpdate', path }));
			return 'sync';
		},
	});
	expect(result).toMatchObject({ uploads: 1, deletes: 0, conflicts: [] });
	expect(await env.adapter.read(path)).toBe('new');
});

it.each(['moved', 'inaccessible'])('protects the %s child of a trashed Drive folder on full scan', async mode => {
	const child = node('x', 'x.md', 'dir');
	const { run, drive, env } = fixture({ 'box/x.md': 'old' }, ['box'], [['box', folder], ['box/x.md', child]]);
	drive.getNode.mockImplementation(async id => {
		if (id === 'dir') return { ...folder, trashed: true };
		if (mode === 'inaccessible') throw new Error('403');
		return { ...child, parentId: 'outside' };
	});
	const review = vi.fn(async () => 'sync' as const);
	await expect(run({}, { forceFullScan: true, review })).rejects.toThrow(/403|unavailable/);
	expect(review).not.toHaveBeenCalled();
	expect(await env.adapter.read('box/x.md')).toBe('old');
});

it('rejects a tracked same-size same-time edit before applying an event-hinted directory rename', async () => {
	const { env, run, move } = renameFixture(true);
	env.files.get('new/a.md')!.content = bytes('other');
	const result = await run({}, {
		folderRename: { from: 'box', to: 'new' },
		dirtyPaths: new Set(['new/a.md']),
		review: async ({ plan }) => {
			expect(plan.actions.some(a => a.kind === 'renameFolder')).toBe(false);
			expect(plan.actions.some(a => a.kind === 'uploadCreate' && a.path === 'new/a.md')).toBe(true);
			return false;
		},
	});
	expect(result.status).toBe('cancelled');
	expect(move).not.toHaveBeenCalled();
	expect(await env.adapter.read('new/a.md')).toBe('other');
});

it('discards a stale folder rename hint before showing any deletion or upload', async () => {
	const { run, env, move } = renameFixture(true);
	env.files.get('new/a.md')!.content = bytes('other');
	await env.adapter.write('extra.md', 'new');
	const result = await run({}, { folderRename: { from: 'box', to: 'new' }, review: async ({ plan }) => {
		expect(plan.actions.some(a => a.kind === 'renameFolder')).toBe(false);
		expect(plan.actions.some(a => a.kind === 'uploadCreate' && a.path === 'new/a.md')).toBe(true);
		return false;
	} });
	expect(result.status).toBe('cancelled');
	expect(move).not.toHaveBeenCalled();
});
