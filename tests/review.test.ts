import { expect, it, vi } from 'vitest';
import { createInMemoryEnv } from './vault';
import { GoogleDriveClient } from '../src/drive/client';
import { SyncStore } from '../src/state/sync-store';
import { runSync, type SyncExecutorOptions } from '../src/sync/executor';
import { checkHealth } from '../src/sync/health';
import { cloudFile, saveRecoveryCopy } from '../src/sync/recovery';
import { DEFAULT_SETTINGS, type RemoteNode } from '../src/types';
import { md5String } from '../src/utils/md5';
import { RECOVERY_DIR, syncFilter } from '../src/utils/path';
import { previewGroups } from '../src/ui/review-modal';

vi.mock('obsidian', () => ({
	TFile: class {}, TFolder: class {}, Modal: class {}, Platform: {}, requestUrl: vi.fn(),
}));

const bytes = (s: string) => new TextEncoder().encode(s).buffer;
function node(name: string, text: string): RemoteNode {
	return {
		id: name, name, parentId: 'root', type: 'file', md5: md5String(text),
		size: bytes(text).byteLength, modifiedTime: '2026-01-01T00:00:00Z', trashed: false,
	};
}

function setup(local: Record<string, string> = {}, cloud: Record<string, string> = {}) {
	const env = createInMemoryEnv(local, []);
	const store = new SyncStore(env.adapter as never, '.obsidian', 'test');
	const write = (name: string, data: ArrayBuffer) => {
		cloud[name] = new TextDecoder().decode(data);
		return node(name, cloud[name]);
	};
	const drive = {
		findRootFolder: vi.fn(async () => 'root'),
		createRootFolder: vi.fn(async () => 'root'),
		verifyFolderExists: vi.fn(async () => true),
		getStartPageToken: vi.fn(async () => 'old'),
		listChanges: vi.fn(async () => ({ changes: [], newStartPageToken: 'new' })),
		listSubtree: vi.fn(async () => Object.fromEntries(Object.entries(cloud).map(([n, v]) => [n, node(n, v)]))),
		downloadFile: vi.fn(async (id: string) => bytes(cloud[id]!)),
		requireUnchanged: vi.fn(async () => undefined),
		uploadFile: vi.fn(async (name: string, _parent: string, data: ArrayBuffer) => write(name, data)),
		updateFile: vi.fn(async (id: string, data: ArrayBuffer) => write(id, data)),
		trashFile: vi.fn(),
	};
	const options: SyncExecutorOptions = {
		app: env.app as never, drive: drive as unknown as GoogleDriveClient, store,
		pluginId: 'test', allowInitial: true, accountId: 'account', settings: { ...DEFAULT_SETTINGS },
		review: async () => 'sync',
	};
	const run = (opts: Partial<SyncExecutorOptions> = {}) => runSync({ ...options, ...opts });
	return { ...env, options, run, drive, store, cloud };
}

it('does not mark an untagged Drive folder or create a missing one during lookup', async () => {
	const client = new GoogleDriveClient({} as never);
	const request = vi.fn<(method: string) => Promise<unknown>>().mockResolvedValueOnce({ json: { files: [] } })
		.mockResolvedValueOnce({ json: { files: [{ id: 'existing' }] } })
		.mockResolvedValue({ json: { files: [] } });
	Object.assign(client, { request });
	expect(await client.findRootFolder('Work')).toBe('existing');
	expect(await client.findRootFolder('Missing')).toBe('');
	expect(request.mock.calls.map(c => c[0])).toEqual(['GET', 'GET', 'GET', 'GET']);
});

it('only creates a new vault after explicit approval and a fresh lookup', async () => {
	const { run, drive, adapter } = setup({ 'note.md': 'new' });
	drive.findRootFolder.mockResolvedValue('');
	await run({ review: async () => false });
	expect(drive.createRootFolder).not.toHaveBeenCalled();
	expect(adapter.write).not.toHaveBeenCalled();
	await expect(run()).rejects.toThrow(/existing/);
	expect(drive.createRootFolder).not.toHaveBeenCalled();
	expect(await run({ review: async () => 'create' })).toMatchObject({ uploads: 1 });
	expect(drive.createRootFolder).toHaveBeenCalledExactlyOnceWith('TestVault');
});

it('rejects stale approval if a different root appears while the preview is open', async () => {
	const { drive, run, adapter } = setup({ 'local.md': 'test' });
	drive.findRootFolder.mockResolvedValueOnce('first').mockResolvedValue('second');
	const seen: string[] = [];
	await run({ review: async ({ root, changed }) => {
		seen.push(root);
		return changed ? false : 'sync';
	} });
	expect(seen).toEqual(['first', 'second']);
	expect(drive.uploadFile).not.toHaveBeenCalled();
	expect(adapter.write).not.toHaveBeenCalled();
});

it('preview cancellation and health checks cannot advance an idle cursor', async () => {
	const { run, adapter, store, options, drive } = setup({ a: 'x' }, { a: 'x' });
	await run();
	adapter.write.mockClear();
	const saved = await store.load();
	const result = await run({ preview: true, review: async ({ plan }) => {
		expect(previewGroups(plan).size).toBe(0);
		return false;
	} });
	expect(result.status).toBe('cancelled');
	expect((await checkHealth(options)).messages.join(' ')).toContain('cursor accepted');
	expect(adapter.write).not.toHaveBeenCalled();
	expect(await store.load()).toEqual(saved);
	drive.listSubtree.mockResolvedValue({ a: node('a', 'x'), b: { ...node('a', 'x'), id: 'b' } });
	await expect(checkHealth(options)).rejects.toThrow(/duplicate/);
	await expect(checkHealth({ ...options, accountId: 'other' })).rejects.toThrow(/target changed/);
	expect(await store.load()).toEqual(saved);
});

it('receives missing files and conflict copies only, and persists a hold until manual approval', async () => {
	const { run, drive, cloud, adapter, store, files } = setup(
		{ local: 'local', same: 'equal', both: 'local edit' },
		{ remote: 'remote', same: 'equal', both: 'remote edit' },
	);
	const result = await run({ review: async ({ plan }) => {
		expect(previewGroups(plan).get('Keep both')).toEqual(['both']);
		return 'receive';
	} });
	expect(result).toMatchObject({ uploads: 0, downloads: 2, deletes: 0, pendingMerge: true });
	expect(await adapter.read('both')).toBe('local edit');
	expect(await adapter.read(result.conflicts[0]!)).toBe('remote edit');
	expect(await adapter.read('remote')).toBe('remote');
	expect(drive.downloadFile).toHaveBeenCalledTimes(2);
	expect((await store.load()).pendingMerge).toBe(true);
	expect((await run({ allowInitial: false })).status).toBe('cancelled');
	await run({ review: async () => false });
	expect(drive.uploadFile).not.toHaveBeenCalled();
	expect(drive.updateFile).not.toHaveBeenCalled();
	expect(drive.trashFile).not.toHaveBeenCalled();
	expect(cloud.local).toBeUndefined();
	files.set('both', { content: bytes('remote edit'), mtime: 2000 });
	await run({ review: async ({ pendingMerge }) => pendingMerge ? 'sync' : false });
	expect((await store.load()).pendingMerge).toBeUndefined();
	expect(cloud.local).toBe('local');
	expect(drive.uploadFile).toHaveBeenCalledOnce();
});

it('keeps a partially received vault on hold across a failed download', async () => {
	const { run, drive, store } = setup({ local: 'mine' }, { remote: 'new' });
	drive.downloadFile.mockRejectedValueOnce(new Error('offline'));
	expect((await run({ review: async () => 'receive' })).status).toBe('partial');
	expect((await store.load()).pendingMerge).toBe(true);
	await run({ allowInitial: false });
	expect(drive.uploadFile).not.toHaveBeenCalled();
});

it('requires a review even for one empty directory with the count guard disabled', async () => {
	const { run, app, drive, folders, options } = setup();
	folders.add('docs');
	drive.listSubtree.mockResolvedValue({ dir: { ...node('docs', ''), type: 'folder', id: 'dir', md5: '' } });
	await run();
	folders.clear();
	options.settings.massDeleteThreshold = 0;
	expect((await run({ review: undefined })).status).toBe('cancelled');
	expect((await run({ review: async ({ plan }) => {
		expect(previewGroups(plan).get('Trash on Drive')).toEqual(['docs/']);
		return false;
	} })).status).toBe('cancelled');
	expect(drive.trashFile).not.toHaveBeenCalled();
	expect(app.fileManager.trashFile).not.toHaveBeenCalled();
});

it('syncs only the selected file without committing unrelated edits or deletions', async () => {
	const { run, cloud, store, adapter, files, drive } = setup({ a: 'a', b: 'b', c: 'c' });
	await run();
	await adapter.write('a', 'aa');
	await adapter.write('b', 'bb');
	files.delete('c');
	expect(await run({ onlyFile: 'a' })).toMatchObject({ uploads: 1, deletes: 0 });
	expect(cloud).toEqual({ a: 'aa', b: 'b', c: 'c' });
	expect((await store.load()).changesPageToken).toBe('old');
	expect((await store.load()).base.b?.md5).toBe(md5String('b'));
	expect(drive.trashFile).not.toHaveBeenCalled();
});

it('pauses an exact path, restores verified copies without overwriting or uploading', async () => {
	const { run, options, drive, adapter, cloud } = setup({ 'a*.md': 'old' });
	await run();
	options.settings.pausedPaths = ['a*.md'];
	await adapter.write('a*.md', 'edit');
	await adapter.write('ab.md', 'different');
	const remote = await cloudFile(options, 'a*.md');
	const save = () => saveRecoveryCopy(options.app, options.drive, remote, () => {});
	const first = await save();
	const second = await save();
	expect(first.startsWith(RECOVERY_DIR + '/')).toBe(true);
	expect(second).not.toBe(first);
	expect(await adapter.read(first)).toBe('old');
	drive.downloadFile.mockResolvedValueOnce(bytes('changed'));
	await expect(save()).rejects.toThrow(/verify/);
	await run();
	expect(cloud).toEqual({ 'a*.md': 'old', 'ab.md': 'different' });
	expect(await adapter.read('a*.md')).toBe('edit');
});

it('selects individual config groups without exposing credentials or workspace files', () => {
	const filter = syncFilter('.custom', 'test', {
		...DEFAULT_SETTINGS, syncConfigDir: true, configGroups: ['themes', 'bookmarks'],
	});
	expect(filter('.custom/bookmarks.json', 'file')).toBe(true);
	expect(filter('.custom/themes/theme/theme.css', 'file')).toBe(true);
	for (const p of ['hotkeys.json', 'appearance.json', 'app.json', 'snippets/x.css',
		'plugins/test/data.json', 'workspace.json', 'community-plugins.json'])
		expect(filter('.custom/' + p, 'file')).toBe(false);
});

it.each(['syncNotes', 'syncAttachments'] as const)('turning off %s never propagates deletions', async key => {
	const names = { 'a.MD': 'markdown', 'image.png': 'image' };
	const { options, run, drive, cloud, adapter } = setup({ ...names }, { ...names });
	await run();
	options.settings[key] = false;
	await adapter.write('a.MD', 'edited');
	await adapter.write('image.png', 'updated');
	const result = await run();
	expect(result).toMatchObject({ uploads: 1, deletes: 0 });
	expect(drive.trashFile).not.toHaveBeenCalled();
	expect(cloud['image.png']).toBe(key === 'syncNotes' ? 'updated' : 'image');
	expect(cloud['a.MD']).toBe(key === 'syncNotes' ? 'markdown' : 'edited');
});

it('can resume two-way mode even when every local file already matches', async () => {
	const { run, store } = setup({ a: 'same' }, { a: 'same' });
	await run({ review: async () => 'receive' });
	expect((await store.load()).pendingMerge).toBe(true);
	await run();
	expect((await store.load()).pendingMerge).toBeUndefined();
	expect((await run({ allowInitial: false })).status).toBe('ok');
});

it('keeps both Drive copies when two folders contain a conflicting file with the same name', async () => {
	const { drive, run, folders, adapter } = setup({ 'x/a.md': '1', 'y/a.md': '2' }, { first: 'first', second: 'second' });
	folders.add('x');
	folders.add('y');
	drive.listSubtree.mockResolvedValue({
		x: { ...node('x', ''), type: 'folder', md5: '' },
		y: { ...node('y', ''), type: 'folder', md5: '' },
		first: { ...node('a.md', 'first'), id: 'first', parentId: 'x' },
		second: { ...node('a.md', 'second'), id: 'second', parentId: 'y' },
	});
	const result = await run({ review: async () => 'receive' });
	expect(result.status).toBe('ok');
	expect(new Set(result.conflicts).size).toBe(2);
	expect((await Promise.all(result.conflicts.map(path => adapter.read(path)))).sort()).toEqual(['first', 'second']);
	expect(await adapter.read('x/a.md')).toBe('1');
	expect(await adapter.read('y/a.md')).toBe('2');
});
