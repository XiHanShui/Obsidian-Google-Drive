import { expect, it, vi } from 'vitest';
import { createInMemoryEnv } from './vault';
import { GoogleDriveClient } from '../src/drive/client';
import { DRIVE_FOLDER_MIME, type DriveApiFile, type DriveChangeItem } from '../src/drive/tree';
import { SyncStore } from '../src/state/sync-store';
import { runSync, type SyncExecutorOptions } from '../src/sync/executor';
import { checkHealth } from '../src/sync/health';
import { cloudFile, saveRecoveryCopy } from '../src/sync/recovery';
import { DEFAULT_SETTINGS, type RemoteNode } from '../src/types';
import { md5String } from '../src/utils/md5';
import { RECOVERY_DIR, syncFilter } from '../src/utils/path';
import { failureSummary } from '../src/ui/receipt';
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

function apiFile(item: RemoteNode): DriveApiFile {
	return {
		id: item.id, name: item.name, parents: [item.parentId],
		mimeType: item.type === 'folder' ? DRIVE_FOLDER_MIME : 'text/markdown',
		md5Checksum: item.md5 || undefined, modifiedTime: item.modifiedTime,
		size: String(item.size), trashed: item.trashed, version: item.version,
	};
}

function cloudChanges(cloud: Record<string, string>): DriveChangeItem[] {
	return Object.entries(cloud).map(([n, v]) => ({ fileId: n, file: apiFile(node(n, v)) }));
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
		checkCursor: vi.fn(async () => undefined),
		listChanges: vi.fn(async (): Promise<{ changes: DriveChangeItem[]; newStartPageToken: string }> => ({ changes: [], newStartPageToken: 'new' })),
		listChildren: vi.fn(async (_parent?: string) => Object.entries(cloud).map(([n, v]) => node(n, v))),
		listSubtree: vi.fn(async () => Object.fromEntries(Object.entries(cloud).map(([n, v]) => [n, node(n, v)]))),
		downloadFile: vi.fn(async (id: string) => bytes(cloud[id]!)),
		requireUnchanged: vi.fn(async (_expected: RemoteNode): Promise<void> => {}),
		uploadFile: vi.fn(async (name: string, _parent: string, data: ArrayBuffer) => write(name, data)),
		copyFile: vi.fn(async (id: string, name: string, _parent: string) => write(name, bytes(cloud[id]!))),
		updateFile: vi.fn(async (id: string, data: ArrayBuffer) => write(id, data)),
		trashFile: vi.fn(),
	};
	const options: SyncExecutorOptions = {
		app: env.app as never, drive: drive as unknown as GoogleDriveClient, store,
		pluginId: 'test', allowInitial: true, auth: { getAccountId: async () => 'account' }, settings: { ...DEFAULT_SETTINGS },
		review: async () => 'sync',
	};
	const run = (opts: Partial<SyncExecutorOptions> = {}) => runSync({ ...options, ...opts });
	return { ...env, options: { ...options, accountId: 'account' }, run, drive, store, cloud };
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
	expect((await checkHealth(options, 'deep')).messages.join(' ')).toContain('cursor accepted');
	expect(adapter.write).not.toHaveBeenCalled();
	expect(await store.load()).toEqual(saved);
	drive.listSubtree.mockResolvedValue({ a: node('a', 'x'), b: { ...node('a', 'x'), id: 'b' } });
	await expect(checkHealth(options, 'deep')).rejects.toThrow(/duplicate/);
	await expect(checkHealth({ ...options, accountId: 'other' }, 'deep')).rejects.toThrow(/target changed/);
	expect(await store.load()).toEqual(saved);
});

it('receives missing files and conflict copies only, and persists a hold until manual approval', async () => {
	const { run, drive, cloud, adapter, store, files } = setup(
		{ local: 'local', same: 'equal', both: 'local edit' },
		{ remote: 'remote', same: 'equal', both: 'remote edit' },
	);
	const result = await run({ review: async ({ plan }) => {
		expect(previewGroups(plan).get('Keep both')?.[0]).toContain('both · Keep local and update Drive');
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

it('separates new files from replacements in each direction', async () => {
	const { run, adapter, cloud } = setup({ a: 'old', b: 'old' }, { a: 'old', b: 'old' });
	await run();
	await adapter.write('a', 'new local');
	await adapter.write('c', 'new local');
	cloud.b = 'new remote';
	cloud.d = 'new remote';
	await run({ forceFullScan: true, preview: true, review: async ({ plan }) => {
		expect(previewGroups(plan)).toEqual(new Map([
			['Upload new to Drive', ['c']], ['Update on Drive', ['a']],
			['Download new to this device', ['d']], ['Replace on this device', ['b']],
		]));
		return false;
	} });
});

it('reuses only a verified recovery version for the two-way copy, and invalidates approval if it changes', async () => {
	const { run, drive, adapter, cloud } = setup({ a: 'mine' }, { a: 'theirs' });
	const held = await run({ review: async () => 'receive' });
	const recovery = held.conflicts[0]!;
	drive.downloadFile.mockClear();
	const cancelled = await run({ review: async ({ plan, changed }) => {
		expect(plan.summary).toMatchObject({ uploads: 2, downloads: changed ? 1 : 0 });
		if (changed) return false;
		await adapter.write(recovery, 'changed');
		return 'sync';
	} });
	expect(cancelled.status).toBe('cancelled');
	expect(cloud).toEqual({ a: 'theirs' });
	await adapter.write(recovery, 'theirs');
	const merged = await run();
	expect(merged).toMatchObject({ uploads: 2, downloads: 0, status: 'ok' });
	expect(drive.downloadFile).not.toHaveBeenCalled();
	expect(cloud[merged.conflicts[0]!]).toBe('theirs');
	expect(await adapter.read(merged.conflicts[0]!)).toBe('theirs');
	expect(await adapter.exists(recovery)).toBe(false);
	expect(merged.movedItems).toBe(1);
	expect(cloud.a).toBe('mine');
});

it('reports completed transfers when the last conflict write fails and retries only the remaining update', async () => {
	const { run, drive, adapter, cloud } = setup({ 'a.md': 'mine' }, { 'a.md': 'theirs' });
	drive.updateFile.mockRejectedValueOnce(new Error('Offline'));
	const partial = await run();
	expect(partial).toMatchObject({ status: 'partial', uploads: 1, downloads: 1 });
	const copy = partial.conflicts[0]!;
	expect(await adapter.read(copy)).toBe('theirs');
	expect(cloud[copy]).toBe('theirs');
	expect(cloud['a.md']).toBe('theirs');
	const retry = await run({ preview: true, review: async ({ plan }) => {
		expect(plan.summary).toMatchObject({ uploads: 1, downloads: 0 });
		return 'sync';
	} });
	expect(retry).toMatchObject({ status: 'ok', uploads: 1, downloads: 0 });
	expect(drive.copyFile).toHaveBeenCalledOnce();
	expect(drive.uploadFile).not.toHaveBeenCalled();
	expect(drive.listChildren).not.toHaveBeenCalled();
	expect(drive.downloadFile).toHaveBeenCalledOnce();
	expect(cloud['a.md']).toBe('mine');
});

it.each(['local', 'Drive'])('keeps the Drive original when the %s conflict copy changes during copy creation', async side => {
	const { run, app, drive, adapter, cloud } = setup({ 'a.md': 'mine' }, { 'a.md': 'theirs' });
	let localWritten!: () => void;
	const wroteLocal = new Promise<void>(resolve => { localWritten = resolve; });
	const createBinary = app.vault.createBinary.getMockImplementation()!;
	app.vault.createBinary.mockImplementationOnce(async (...args) => {
		const created = await createBinary(...args);
		localWritten();
		return created;
	});
	const copyFile = drive.copyFile.getMockImplementation()!;
	drive.copyFile.mockImplementationOnce(async (id, name, parent) => {
		const created = await copyFile(id, name, parent);
		if (side === 'local') {
			await wroteLocal;
			await adapter.write(name, 'edited');
			return created;
		}
		cloud[name] = 'edited';
		return { ...created, md5: md5String('edited') };
	});
	const result = await run();
	const copy = result.conflicts[0]!;
	expect(result).toMatchObject({ status: 'partial', uploads: side === 'local' ? 1 : 0, downloads: 1, errors: ['a.md'] });
	expect(await adapter.read(copy)).toBe(side === 'local' ? 'edited' : 'theirs');
	expect(await adapter.read('a.md')).toBe('mine');
	expect(cloud).toEqual({ 'a.md': 'theirs', [copy]: side === 'Drive' ? 'edited' : 'theirs' });
});

it('retains a verified local conflict copy across a failed first copy without duplicating it', async () => {
	const { run, drive, cloud, adapter } = setup({ 'a.md': 'mine' }, { 'a.md': 'theirs' });
	drive.copyFile.mockRejectedValueOnce(new Error('Offline'));
	const partial = await run();
	expect(partial).toMatchObject({ status: 'partial', uploads: 0, downloads: 1 });
	const path = partial.conflicts[0]!;
	expect(await adapter.read(path)).toBe('theirs');
	expect(await run()).toMatchObject({ status: 'ok', uploads: 2, downloads: 0 });
	expect(drive.uploadFile).not.toHaveBeenCalled();
	expect(cloud).toEqual({ 'a.md': 'mine', [path]: 'theirs' });
});

it('syncs a note independently and leaves the unreadable attachment pending for vault sync', async () => {
	const { run, cloud, store, adapter, app, drive } = setup({ 'a.md': 'a', 'b.bin': 'b' });
	await run();
	const saved = await store.load();
	await adapter.write('a.md', 'local');
	await adapter.write('b.bin', 'pending');
	const read = app.vault.readBinary.mockImplementation(file => {
		if (file.path === 'b.bin') throw new Error('unreadable');
		return adapter.readBinary(file.path);
	});
	expect(await run({ onlyFile: 'a.md' })).toMatchObject({ status: 'ok', uploads: 1 });
	expect(cloud).toEqual({ 'a.md': 'local', 'b.bin': 'b' });
	expect((await store.load()).lastSyncAt).toBe(saved.lastSyncAt);
	expect((await store.load()).changesPageToken).toBe(saved.changesPageToken);
	expect(drive.listChanges).toHaveBeenCalledOnce();
	expect(drive.listChildren).not.toHaveBeenCalled();
	read.mockReset();
	expect(await run()).toMatchObject({ uploads: 1 });
	expect(cloud['b.bin']).toBe('pending');
});

it('uploads an untracked note but sends a possible local rename to vault review', async () => {
	const { run, adapter, cloud } = setup({ 'old.md': 'original' });
	await run();
	await adapter.write('new.md', 'new note');
	expect(await run({ onlyFile: 'new.md' })).toMatchObject({ status: 'ok', uploads: 1 });
	await adapter.rename('old.md', 'renamed.md');
	await expect(run({ onlyFile: 'renamed.md' })).rejects.toThrow(/preview/i);
	expect(cloud).toEqual({ 'old.md': 'original', 'new.md': 'new note' });
});

it('does not replace a note if the downloaded body fails checksum verification', async () => {
	const { run, drive, cloud, adapter } = setup({ 'a.md': 'base' });
	await run();
	cloud['a.md'] = 'from Drive';
	drive.listChanges.mockResolvedValue({ changes: cloudChanges(cloud), newStartPageToken: 'new' });
	drive.downloadFile.mockResolvedValueOnce(bytes('corrupted'));
	expect(await run({ onlyFile: 'a.md' })).toMatchObject({ status: 'partial', downloads: 0 });
	expect(await adapter.read('a.md')).toBe('base');
	expect(drive.listChildren).not.toHaveBeenCalled();
});

it('detects a newly arrived remote file via incremental changes before creating a duplicate', async () => {
	const { run, drive, adapter, cloud } = setup();
	await run();
	await adapter.write('draft.md', 'local draft');
	cloud['draft.md'] = 'remote draft';
	drive.listChanges.mockImplementation(async () => ({ changes: cloudChanges(cloud), newStartPageToken: 'new' }));
	const result = await run({ onlyFile: 'draft.md' });
	expect(result).toMatchObject({ status: 'ok', uploads: 2, downloads: 1 });
	expect(cloud['draft.md']).toBe('local draft');
	expect(cloud[result.conflicts[0]!]).toBe('remote draft');
	expect(await adapter.read(result.conflicts[0]!)).toBe('remote draft');
});

it('keeps both edits and never overwrites an unindexed Drive conflict copy', async () => {
	const { run, drive, adapter, cloud } = setup({ 'a.md': 'base' });
	await run();
	await adapter.write('a.md', 'local');
	cloud['a.md'] = 'remote';
	drive.listChanges.mockImplementation(async () => ({ changes: cloudChanges(cloud), newStartPageToken: 'new' }));
	const time = new Date('2026-05-01T01:02:03Z');
	vi.useFakeTimers({ now: time });
	try {
		let copy = '';
		await run({ onlyFile: 'a.md', preview: true, review: async ({ plan }) => {
			copy = plan.actions.find(a => a.kind === 'conflict')!.copyPath!;
			return false;
		} });
		cloud[copy] = 'another file';
		const result = await run({ onlyFile: 'a.md' });
		expect(result).toMatchObject({ status: 'ok', uploads: 2, downloads: 1 });
		expect(cloud[copy]).toBe('another file');
		expect(cloud['a.md']).toBe('local');
		expect(cloud[result.conflicts[0]!]).toBe('remote');
		expect(await adapter.read(result.conflicts[0]!)).toBe('remote');
		expect(drive.trashFile).not.toHaveBeenCalled();
	} finally {
		vi.useRealTimers();
	}
});

it('blocks a missing checksum, lost access, duplicate target and paused or excluded selection', async () => {
	const { run, drive, adapter, cloud, options } = setup({ 'a.md': 'base' });
	await run();
	await adapter.write('a.md', 'mine');
	const onlyFile = 'a.md';
	const original = node(onlyFile, 'base');
	drive.listChanges.mockResolvedValueOnce({
		changes: [{ fileId: original.id, file: apiFile({ ...original, md5: '' }) }],
		newStartPageToken: 'new',
	});
	await expect(run({ onlyFile })).rejects.toThrow(/preview/i);
	drive.listChanges.mockResolvedValueOnce({
		changes: [{ fileId: original.id, removed: true }],
		newStartPageToken: 'new',
	});
	await expect(run({ onlyFile })).rejects.toThrow(/preview/i);
	drive.listChanges.mockResolvedValueOnce({
		changes: [{ fileId: 'other', file: apiFile({ ...original, id: 'other' }) }],
		newStartPageToken: 'new',
	});
	await expect(run({ onlyFile })).rejects.toThrow(/ambiguous/i);
	drive.listChanges.mockRejectedValueOnce(new Error('access denied'));
	await expect(run({ onlyFile })).rejects.toThrow(/access denied/i);
	options.settings.pausedPaths = [onlyFile];
	await expect(run({ onlyFile })).rejects.toThrow(/paused/i);
	options.settings.pausedPaths = [];
	options.settings.syncNotes = false;
	await expect(run({ onlyFile })).rejects.toThrow(/excluded/i);
	expect(cloud).toEqual({ 'a.md': 'base' });
	expect(await adapter.read(onlyFile)).toBe('mine');
});

it('requires fresh approval for a changed Drive revision with unchanged metadata', async () => {
	const { run, drive, adapter, cloud } = setup({ 'a.md': 'base' });
	await run();
	await adapter.write('a.md', 'edit');
	let version = '1';
	drive.listChanges.mockImplementation(async () => ({
		changes: [{ fileId: 'a.md', file: apiFile({ ...node('a.md', 'base'), version }) }],
		newStartPageToken: 'new',
	}));
	expect(await run({ onlyFile: 'a.md', preview: true, review: async ({ changed }) => {
		version = '2';
		return changed ? false : 'sync';
	} })).toMatchObject({ status: 'cancelled' });
	expect(cloud['a.md']).toBe('base');
});

it('downloads only the selected nested note and stops for a folder move or local edit mid-download', async () => {
	const onlyFile = 'notes/a.md';
	const { run, drive, adapter, folders, store } = setup({ [onlyFile]: 'base' });
	folders.add('notes');
	const dir: RemoteNode = { ...node('notes', ''), type: 'folder', md5: '' };
	const a = { ...node('a.md', 'base'), parentId: dir.id };
	drive.listSubtree.mockResolvedValue({ notes: dir, 'a.md': a });
	await run();
	const change = { ...node('a.md', 'edit'), parentId: dir.id };
	let current = change;
	drive.listChanges.mockImplementation(async () => ({
		changes: [{ fileId: current.id, file: apiFile(current) }],
		newStartPageToken: 'new',
	}));
	drive.downloadFile.mockResolvedValueOnce(bytes('edit'));
	expect(await run({ onlyFile })).toMatchObject({ status: 'ok', downloads: 1 });
	expect(drive.listChildren).not.toHaveBeenCalled();
	expect(await adapter.read(onlyFile)).toBe('edit');
	const original = await store.load();
	drive.listChanges.mockResolvedValueOnce({
		changes: [{ fileId: dir.id, file: apiFile({ ...dir, name: 'moved' }) }],
		newStartPageToken: 'new',
	});
	await expect(run({ onlyFile })).rejects.toThrow(/preview/i);
	expect(await store.load()).toEqual(original);
	current = a;
	drive.downloadFile.mockImplementationOnce(async () => {
		await adapter.write(onlyFile, 'concurrent');
		return bytes('base');
	});
	expect(await run({ onlyFile })).toMatchObject({ status: 'partial', downloads: 0 });
	expect(await adapter.read(onlyFile)).toBe('concurrent');
	expect(drive.updateFile).not.toHaveBeenCalled();
});

it('cannot bypass the receive-only hold with a file-menu sync', async () => {
	const { run, drive, store } = setup({ 'draft.md': 'private' }, { 'a.md': 'remote' });
	await run({ review: async () => 'receive' });
	await expect(run({ onlyFile: 'draft.md' })).rejects.toThrow(/setup/i);
	expect((await store.load()).pendingMerge).toBe(true);
	expect(drive.uploadFile).not.toHaveBeenCalled();
});

it.each(['copy', 'original'])('reuses the same conflict copy after a failed %s upload', async failure => {
	const { run, drive, adapter, cloud } = setup({ 'a.md': 'base' });
	await run();
	const onlyFile = 'a.md';
	await adapter.write(onlyFile, 'mine');
	cloud[onlyFile] = 'remote';
	drive.listChanges.mockImplementation(async () => ({ changes: cloudChanges(cloud), newStartPageToken: 'new' }));
	if (failure === 'copy') drive.copyFile.mockRejectedValueOnce(new Error('offline'));
	else drive.updateFile.mockRejectedValueOnce(new Error('offline'));
	const first = await run({ onlyFile });
	expect(first.status).toBe('partial');
	expect(cloud[onlyFile]).toBe('remote');
	const copy = first.conflicts[0]!;
	expect(await adapter.read(copy)).toBe('remote');
	expect(await run({ onlyFile })).toMatchObject({ status: 'ok', downloads: 0, conflicts: [] });
	expect(cloud).toEqual({ [onlyFile]: 'mine', [copy]: 'remote' });
});

it('retries only outstanding downloads after restart, preserving edits, deletions and drafts on device two', async () => {
	const first = setup({ same: 'abc', both: 'remote', edited: 'original', removed: 'delete', missing: 'retry' });
	await first.run();
	const second = setup({ same: 'abc', both: 'mine', draft: 'private' }, first.cloud);
	const { run, adapter, drive, files } = second;
	let offline = true;
	drive.downloadFile.mockImplementation(async id => {
		if (id === 'missing' && offline) throw new Error('offline');
		return bytes(first.cloud[id]!);
	});
	const receive = () => run({
		store: new SyncStore(adapter as never, '.obsidian', 'test'),
		review: async () => 'receive',
	});
	const partial = await receive();
	expect(partial).toMatchObject({ status: 'partial', pendingMerge: true, downloads: 3 });
	await adapter.write('edited', 'my edit');
	files.delete('removed');
	offline = false;
	drive.downloadFile.mockClear();
	expect(await receive()).toMatchObject({ status: 'ok', pendingMerge: true, downloads: 1 });
	expect(await receive()).toMatchObject({ status: 'ok', pendingMerge: true, downloads: 0 });
	expect(drive.downloadFile).toHaveBeenCalledExactlyOnceWith('missing');
	expect(await adapter.read('missing')).toBe('retry');
	expect(await adapter.read('edited')).toBe('my edit');
	expect(await adapter.read('both')).toBe('mine');
	expect(files.has('removed')).toBe(false);
	expect((await adapter.list(RECOVERY_DIR)).files).toEqual(partial.conflicts);
	expect((await run({ allowInitial: false })).status).toBe('cancelled');
	expect(drive.createRootFolder).not.toHaveBeenCalled();
	expect(drive.uploadFile).not.toHaveBeenCalled();
	expect(drive.updateFile).not.toHaveBeenCalled();
	expect(drive.trashFile).not.toHaveBeenCalled();
	expect(first.cloud).toEqual({ same: 'abc', both: 'remote', edited: 'original', removed: 'delete', missing: 'retry' });
});

it('never re-creates deleted originals or their parent directories during receipt, even if Drive changes', async () => {
	const { run, files, folders, drive, cloud } = setup({ conflict: 'mine' }, { conflict: 'theirs', known: 'old', child: 'old' });
	const receive = () => run({ forceFullScan: true, review: async () => 'receive' });
	const source = () => ({
		conflict: node('conflict', cloud.conflict!), known: node('known', cloud.known!),
		dir: { ...node('dir', ''), type: 'folder' as const, md5: '' },
		child: { ...node('child', cloud.child!), parentId: 'dir' },
	});
	drive.listSubtree.mockImplementation(async () => source());
	expect(await receive()).toMatchObject({ status: 'ok', downloads: 3 });
	for (const path of ['conflict', 'known', 'dir/child']) files.delete(path);
	folders.delete('dir');
	cloud.child = cloud.known = 'updated';
	drive.downloadFile.mockClear();
	expect(await receive()).toMatchObject({ status: 'ok', downloads: 0, deletes: 0, folderCreates: 0 });
	expect(drive.downloadFile).not.toHaveBeenCalled();
	expect(folders.has('dir')).toBe(false);
	for (const path of ['conflict', 'known', 'dir/child']) expect(files.has(path)).toBe(false);
});

it('holds automation even if unloaded mid-transfer and reuses the finished recovery file on restart', async () => {
	const { run, drive, adapter } = setup({ a: 'mine', b: 'mine', draft: 'private' }, { a: 'first', b: 'second', note: 'original' });
	const stop = new AbortController();
	drive.downloadFile.mockImplementationOnce(async () => bytes('original'))
		.mockImplementationOnce(async () => bytes('first')).mockImplementationOnce(async () => {
			stop.abort(new Error('unloaded'));
			throw new Error('unloaded');
		});
	await expect(run({ signal: stop.signal, review: async () => 'receive' })).rejects.toThrow('unloaded');
	const store = new SyncStore(adapter as never, '.obsidian', 'test');
	expect(await adapter.read('note')).toBe('original');
	await adapter.remove('note');
	expect(await run({ store, allowInitial: false })).toMatchObject({ status: 'cancelled', pendingMerge: true });
	expect(await run({ store, review: async () => 'receive' })).toMatchObject({ status: 'ok', downloads: 1 });
	expect((await adapter.list(RECOVERY_DIR)).files).toHaveLength(2);
	expect(await adapter.exists('note')).toBe(false);
	expect(drive.uploadFile).not.toHaveBeenCalled();
});

it('rechecks configuration recovery copies and preserves modified copies without repeatedly downloading', async () => {
	const path = '.obsidian/bookmarks.json';
	const { run, options, drive, adapter, folders } = setup({ [path]: 'mine' }, { cfg: 'theirs' });
	folders.add('.obsidian');
	options.settings.syncConfigDir = true;
	drive.listSubtree.mockResolvedValue({
		settings: { ...node('.obsidian', ''), type: 'folder', md5: '', id: 'settings' },
		cfg: { ...node('bookmarks.json', 'theirs'), id: 'cfg', parentId: 'settings' },
	});
	const receive = () => run({ review: async () => 'receive' });
	const copy = (await receive()).conflicts[0]!;
	expect(await adapter.read(copy)).toBe('theirs');
	expect((await receive()).downloads).toBe(0);
	await adapter.write(copy, 'my changes');
	const fresh = (await receive()).conflicts[0]!;
	expect(await adapter.read(fresh)).toBe('theirs');
	expect((await receive()).downloads).toBe(0);
	expect(await adapter.read(copy)).toBe('my changes');
	expect(await adapter.read(path)).toBe('mine');
	expect(drive.downloadFile).toHaveBeenCalledTimes(2);
});

it('remembers newly observed drafts on an idle retry so a later Drive addition cannot undo a local deletion', async () => {
	const { run, adapter, files, cloud } = setup();
	const receive = () => run({ review: async () => 'receive' });
	await receive();
	await adapter.write('private.md', 'unshared');
	await receive();
	files.delete('private.md');
	cloud['private.md'] = 'from Drive';
	expect(await run({ forceFullScan: true, review: async () => 'receive' })).toMatchObject({ downloads: 0 });
	expect(files.has('private.md')).toBe(false);
});

it('keeps unverified downloads outstanding until Drive supplies a matching checksum', async () => {
	const { run, drive, files } = setup({}, { a: 'actual' });
	drive.listSubtree.mockResolvedValueOnce({ a: { ...node('a', 'actual'), md5: '' } })
		.mockResolvedValueOnce({ a: { ...node('a', 'actual'), md5: '' } });
	const receive = () => run({ review: async () => 'receive' });
	expect(await receive()).toMatchObject({ status: 'partial', downloads: 0, pendingMerge: true });
	expect(files.has('a')).toBe(false);
	expect(await receive()).toMatchObject({ status: 'ok', downloads: 1, pendingMerge: true });
});

it('protects completed files when a parallel download is still in flight at unload', async () => {
	const { run, drive, adapter } = setup({}, { first: 'done', slow: 'later' });
	const stop = new AbortController();
	let finish!: () => void;
	const wait = new Promise<void>(resolve => { finish = resolve; });
	drive.downloadFile.mockImplementation(async id => {
		if (id === 'slow') await wait;
		return bytes(id === 'slow' ? 'later' : 'done');
	});
	await expect(run({ signal: stop.signal, review: async () => 'receive', onProgress: p => {
		if (p.phase === 'executing' && p.detail === 'first') {
			stop.abort(new Error('unloaded'));
			finish();
		}
	} })).rejects.toThrow('unloaded');
	expect(await adapter.read('first')).toBe('done');
	await adapter.remove('first');
	const store = new SyncStore(adapter as never, '.obsidian', 'test');
	drive.downloadFile.mockClear();
	expect(await run({ store, review: async () => 'receive' })).toMatchObject({ status: 'ok', downloads: 1 });
	expect(drive.downloadFile).toHaveBeenCalledExactlyOnceWith('slow');
	expect(await adapter.exists('first')).toBe(false);
	expect(await adapter.read('slow')).toBe('later');
});

it('rechecks both sides after an interrupted conflict copy without creating another copy', async () => {
	const { run, app, drive, cloud, adapter, store } = setup({ 'a.md': 'my edit' }, { 'a.md': 'Drive edit' });
	const stop = new AbortController();
	let localWritten!: () => void;
	const wroteLocal = new Promise<void>(resolve => { localWritten = resolve; });
	const createBinary = app.vault.createBinary.getMockImplementation()!;
	app.vault.createBinary.mockImplementationOnce(async (...args) => {
		const created = await createBinary(...args);
		localWritten();
		return created;
	});
	const copyFile = drive.copyFile.getMockImplementation()!;
	drive.copyFile.mockImplementationOnce(async (id, name, parent) => {
		await copyFile(id, name, parent);
		await wroteLocal;
		stop.abort(new Error('unloaded'));
		throw new Error('Lost response');
	});
	await expect(run({ signal: stop.signal })).rejects.toThrow('unloaded');
	const copy = Object.keys(cloud).find(path => path !== 'a.md')!;
	expect(await adapter.read(copy)).toBe('Drive edit');
	expect((await store.load()).changesPageToken).toBe('');
	const restart = new SyncStore(adapter as never, '.obsidian', 'test');
	const retry = () => run({ store: restart, preview: true });
	drive.updateFile.mockRejectedValueOnce(new Error('Still offline'));
	expect(await retry()).toMatchObject({ status: 'partial', uploads: 0, downloads: 0 });
	expect(await retry()).toMatchObject({ status: 'ok', uploads: 1, downloads: 0 });
	expect(await retry()).toMatchObject({ status: 'ok', uploads: 0, downloads: 0 });
	expect(drive.copyFile).toHaveBeenCalledOnce();
	expect(drive.uploadFile).not.toHaveBeenCalled();
	expect(drive.downloadFile).toHaveBeenCalledOnce();
	expect(cloud).toEqual({ 'a.md': 'my edit', [copy]: 'Drive edit' });
});

it('keeps a verified conflict copy when a retry pauses before updating the original', async () => {
	const { run, drive, adapter, cloud } = setup({ 'a.md': 'mine' }, { 'a.md': 'theirs' });
	const copyFile = drive.copyFile.getMockImplementation()!;
	drive.copyFile.mockImplementationOnce(async (id, name, parent) => {
		await copyFile(id, name, parent);
		throw new Error('Lost response');
	});
	const first = await run();
	const copy = first.conflicts[0]!;
	let pause = false;
	const paused = await run({
		onProgress: progress => { if (progress.phase === 'executing') pause = true; },
		pauseRequested: () => pause,
	});
	expect(paused).toMatchObject({ status: 'paused', uploads: 0, downloads: 0 });
	const store = new SyncStore(adapter as never, '.obsidian', 'test');
	expect(await run({ store })).toMatchObject({ status: 'ok', uploads: 1, downloads: 0, conflicts: [] });
	expect(cloud).toEqual({ 'a.md': 'mine', [copy]: 'theirs' });
});

it('retains the previous checkpoint and completed transfers when saving the index is interrupted', async () => {
	const { run, adapter, store, drive } = setup({ 'a.md': 'original' }, { 'a.md': 'original' });
	await run();
	const before = await store.load();
	await adapter.write('a.md', 'changed');
	const write = adapter.write.getMockImplementation()!;
	adapter.write.mockImplementationOnce(async (path, text) => {
		await write(path, text.slice(0, 4));
		throw new Error('Interrupted write');
	});
	expect(await run()).toMatchObject({ status: 'partial', uploads: 1 });
	const restart = new SyncStore(adapter as never, '.obsidian', 'test');
	expect(await restart.load()).toMatchObject({ lastSyncAt: before.lastSyncAt, changesPageToken: before.changesPageToken });
	expect(await run({ store: restart })).toMatchObject({ status: 'ok', uploads: 0 });
	expect(drive.updateFile).toHaveBeenCalledOnce();
});

it('keeps a removed folder missing if its creation acknowledgement is lost before a child download', async () => {
	const { run, adapter, app, folders, drive } = setup({}, { child: 'new' });
	drive.listSubtree.mockResolvedValue({
		dir: { ...node('dir', ''), type: 'folder', md5: '' },
		child: { ...node('child', 'new'), parentId: 'dir' },
	});
	const create = app.vault.createFolder.getMockImplementation()!;
	app.vault.createFolder.mockImplementationOnce(async path => {
		await create(path);
		folders.delete(path);
		throw new Error('write outcome unknown');
	});
	expect(await run({ review: async () => 'receive' })).toMatchObject({ status: 'partial', pendingMerge: true });
	expect(folders.has('dir')).toBe(false);
	const store = new SyncStore(adapter as never, '.obsidian', 'test');
	drive.downloadFile.mockClear();
	expect(await run({ store, review: async () => 'receive' })).toMatchObject({ downloads: 0, folderCreates: 0, pendingMerge: true });
	expect(folders.has('dir')).toBe(false);
	expect(drive.downloadFile).not.toHaveBeenCalled();
	expect(drive.uploadFile).not.toHaveBeenCalled();
});

it('retains confirmed writes when recording the completion fails and Drive renames the file', async () => {
	const { run, adapter, drive, files } = setup({}, { note: 'new' });
	const append = adapter.append.getMockImplementation()!;
	adapter.append.mockImplementation(async (path, data) => {
		if (files.has('note')) throw new Error('disk full');
		await append(path, data);
	});
	expect(await run({ review: async () => 'receive' })).toMatchObject({ status: 'partial', pendingMerge: true });
	expect(await adapter.read('note')).toBe('new');
	await adapter.remove('note');
	adapter.append.mockImplementation(append);
	drive.listSubtree.mockResolvedValue({ note: { ...node('renamed', 'new'), id: 'note' } });
	drive.downloadFile.mockClear();
	const store = new SyncStore(adapter as never, '.obsidian', 'test');
	expect(await run({ store, review: async () => 'receive', forceFullScan: true })).toMatchObject({ downloads: 0, pendingMerge: true });
	expect(drive.downloadFile).not.toHaveBeenCalled();
	expect(files.has('renamed')).toBe(false);
});

it('ignores a damaged completion naming another Drive file while retaining the uncertain path', async () => {
	const { run, adapter, app, drive } = setup({}, { done: 'new', other: 'retry' });
	const stop = new AbortController();
	drive.downloadFile.mockImplementation(async id => {
		if (id === 'other') throw new Error('offline');
		return bytes('new');
	});
	const create = app.vault.createBinary.getMockImplementation()!;
	app.vault.createBinary.mockImplementationOnce(async (...args) => {
		const file = await create(...args);
		stop.abort(new Error('unloaded'));
		return file;
	});
	const append = adapter.append.getMockImplementation()!;
	adapter.append.mockImplementation((path, data) => append(path, data.replace('"done","done"', '"done","other"')));
	await expect(run({ review: async () => 'receive', signal: stop.signal })).rejects.toThrow('unloaded');
	await adapter.remove('done');
	const store = new SyncStore(adapter as never, '.obsidian', 'test');
	drive.downloadFile.mockResolvedValue(bytes('retry')).mockClear();
	expect(await run({ store, review: async () => 'receive' })).toMatchObject({ downloads: 1, pendingMerge: true });
	expect(drive.downloadFile).toHaveBeenCalledExactlyOnceWith('other');
	expect(await adapter.exists('done')).toBe(false);
	expect(await adapter.read('other')).toBe('retry');
});

it.each(['returned', 'lost response'])('preserves a deliberate deletion after unload as createBinary finishes (%s)', async outcome => {
	const { run, adapter, app } = setup({}, { 'note.md': 'new' });
	const stop = new AbortController();
	const create = app.vault.createBinary.getMockImplementation()!;
	app.vault.createBinary.mockImplementationOnce(async (...args) => {
		const file = await create(...args);
		stop.abort(new Error('unloaded'));
		if (outcome === 'lost response') throw new Error('write outcome unknown');
		return file;
	});
	await expect(run({ review: async () => 'receive', signal: stop.signal })).rejects.toThrow('unloaded');
	expect(await adapter.read('note.md')).toBe('new');
	await adapter.remove('note.md');
	const store = new SyncStore(adapter as never, '.obsidian', 'test');
	expect(await run({ review: async () => 'receive', store })).toMatchObject({ downloads: 0, pendingMerge: true });
	expect(await adapter.exists('note.md')).toBe(false);
});

it.each(['write', 'replace'])('keeps the receive-only checkpoint across interrupted retry %s', async stage => {
	const { run, adapter, drive } = setup({ draft: 'mine' }, { b: 'theirs', saved: 'done' });
	drive.downloadFile.mockImplementation(async id => {
		if (id === 'b') throw new Error('outage');
		return bytes('done');
	});
	expect(await run({ review: async () => 'receive' })).toMatchObject({ status: 'partial', pendingMerge: true, downloads: 1 });
	expect(await adapter.read('saved')).toBe('done');
	await adapter.remove('saved');
	drive.downloadFile.mockResolvedValue(bytes('theirs')).mockClear();
	if (stage === 'write') {
		const write = adapter.write.getMockImplementation()!;
		adapter.write.mockImplementationOnce(async (path, text) => {
			await write(path, text.slice(0, 4));
			throw new Error('disk interrupted');
		});
	} else {
		const rename = adapter.rename.getMockImplementation()!;
		adapter.rename.mockImplementationOnce(rename).mockRejectedValueOnce(new Error('disk interrupted'));
	}
	await expect(run({ review: async () => 'receive' })).rejects.toThrow('disk interrupted');
	const store = new SyncStore(adapter as never, '.obsidian', 'test');
	expect(await run({ store, allowInitial: false })).toMatchObject({ status: 'cancelled', pendingMerge: true });
	expect(await run({ store, review: async () => 'receive' })).toMatchObject({ downloads: 1, pendingMerge: true });
	expect(drive.downloadFile).toHaveBeenCalledExactlyOnceWith('b');
	expect(await adapter.exists('saved')).toBe(false);
	expect(drive.uploadFile).not.toHaveBeenCalled();
});

it.each([
	['file', 'file'], ['file', 'vault'], ['vault', 'file'],
])('recognizes a lost copy upload after restarting from %s to %s sync', async (start, retry) => {
	const onlyFile = 'a.md';
	const { run, adapter, drive, cloud } = setup({ [onlyFile]: 'base' });
	await run();
	await adapter.write(onlyFile, 'mine');
	cloud[onlyFile] = 'theirs';
	drive.listChanges.mockImplementation(async () => ({ changes: cloudChanges(cloud), newStartPageToken: 'new' }));
	drive.copyFile.mockImplementationOnce(async (id, name) => {
		cloud[name] = cloud[id]!;
		throw new Error('response lost');
	});
	const restart = (mode: string) => run({
		store: new SyncStore(adapter as never, '.obsidian', 'test'),
		...(mode === 'file' ? { onlyFile } : { forceFullScan: true }),
	});
	const first = await restart(start);
	expect(first.status).toBe('partial');
	const copy = first.conflicts[0]!;
	expect(await restart(retry)).toMatchObject({ status: 'ok', uploads: 1, downloads: 0, conflicts: [] });
	expect(cloud).toEqual({ 'a.md': 'mine', [copy]: 'theirs' });
	expect(await adapter.read(copy)).toBe('theirs');
	const store = new SyncStore(adapter as never, '.obsidian', 'test');
	expect((await store.load()).base[copy]?.id).toBe(copy);
	expect(await run({ store })).toMatchObject({ status: 'ok', uploads: 0, downloads: 0 });
	expect(drive.downloadFile).toHaveBeenCalledOnce();
});

it.each([
	['file', 'ambiguous'], ['file', 'edited'], ['vault', 'ambiguous'], ['vault', 'edited'],
])('stops a %s retry if the verified sibling becomes %s before updating the original', async (scope, change) => {
	const onlyFile = 'a.md';
	const { run, adapter, drive, cloud } = setup({ [onlyFile]: 'base' });
	await run();
	await adapter.write(onlyFile, 'mine');
	cloud[onlyFile] = 'theirs';
	drive.listChanges.mockImplementation(async () => ({ changes: cloudChanges(cloud), newStartPageToken: 'new' }));
	drive.updateFile.mockRejectedValueOnce(new Error('offline'));
	const first = await run({ forceFullScan: true });
	expect(first.status).toBe('partial');
	const copy = first.conflicts[0]!;
	if (change === 'edited') {
		cloud[copy] = 'edited';
	} else {
		drive.listChanges.mockResolvedValue({
			changes: [
				...cloudChanges(cloud),
				{ fileId: 'duplicate', file: apiFile({ ...node(copy, 'other'), id: 'duplicate' }) },
			],
			newStartPageToken: 'new',
		});
	}
	const store = new SyncStore(adapter as never, '.obsidian', 'test');
	if (change === 'ambiguous' || scope === 'file') {
		await expect(run({ onlyFile: scope === 'file' ? onlyFile : undefined, store })).rejects.toThrow(/duplicate|changed/i);
	} else {
		// Vault sync sees the edited copy as modified rather than reusing it as the verified conflict copy.
		const retried = await run({
			store,
			preview: true,
			review: async ({ plan }) => {
				const conflict = plan.actions.find(
					(a): a is Extract<typeof a, { kind: 'conflict' }> => a.kind === 'conflict' && a.path === onlyFile,
				);
				expect(conflict?.copyId).toBeUndefined();
				expect(conflict?.copyPath).not.toBe(copy);
				return false;
			},
		});
		expect(retried.status).toBe('cancelled');
	}
	expect(cloud).toEqual({ [onlyFile]: 'theirs', [copy]: change === 'edited' ? 'edited' : 'theirs' });
	expect(await adapter.read(onlyFile)).toBe('mine');
});

it.each(['note', 'renamed'])('does not resurrect a deleted unacknowledged local write as %s', async name => {
	const { run, adapter, app, drive } = setup({}, { note: 'new' });
	const create = app.vault.createBinary.getMockImplementation()!;
	app.vault.createBinary.mockImplementationOnce(async (...args) => {
		await create(...args);
		throw new Error('write outcome unknown');
	});
	expect(await run({ review: async () => 'receive' })).toMatchObject({ status: 'partial' });
	await adapter.remove('note');
	drive.listSubtree.mockResolvedValue({ note: { ...node(name, 'new'), id: 'note' } });
	const store = new SyncStore(adapter as never, '.obsidian', 'test');
	for (const forceFullScan of [true, false]) {
		expect(await run({ review: async () => 'receive', store, forceFullScan })).toMatchObject({ downloads: 0 });
		expect(await adapter.exists(name)).toBe(false);
	}
});

it('limits failure receipts to three affected paths and three copies while preserving retry advice', () => {
	const names = (kind: string) => [1, 2, 3].map(n => 'x'.repeat(150) + kind + n);
	const summary = failureSummary({
		status: 'partial', uploads: 1, downloads: 3, folderCreates: 0, folderRemovals: 0, deletes: 0,
		moves: 0, movedItems: 0, skipped: 0, durationMs: 0, errors: names('failed-file'),
		conflicts: names('copy-path'), configConflicts: names('config-file'),
	}, DEFAULT_SETTINGS);
	expect(summary.match(/(?:failed-file|config-file)\d/g)).toHaveLength(3);
	expect(summary.match(/copy-path\d/g)).toHaveLength(3);
	expect(summary).toMatch(/configuration.*preview sync/i);
	expect(summary.length).toBeLessThanOrEqual(1200);
});

it.each(['original', 'copy'])('preserves a late local %s edit during conflict update', async edit => {
	const { run, app, drive, adapter, cloud } = setup({ 'a.md': 'mine' }, { 'a.md': 'theirs' });
	let localWritten!: () => void;
	const wroteLocal = new Promise<void>(resolve => { localWritten = resolve; });
	const createBinary = app.vault.createBinary.getMockImplementation()!;
	app.vault.createBinary.mockImplementationOnce(async (...args) => {
		const created = await createBinary(...args);
		localWritten();
		return created;
	});
	const copyFile = drive.copyFile.getMockImplementation()!;
	drive.copyFile.mockImplementationOnce(async (id, name, parent) => {
		const created = await copyFile(id, name, parent);
		await wroteLocal;
		await adapter.write(edit === 'copy' ? name : 'a.md', 'edited');
		return created;
	});
	const result = await run();
	const copy = result.conflicts[0]!;
	expect(result).toMatchObject({ status: 'partial', uploads: 1, errors: ['a.md'] });
	expect(cloud).toEqual({ 'a.md': 'theirs', [copy]: 'theirs' });
	expect(await adapter.read(copy)).toBe(edit === 'copy' ? 'edited' : 'theirs');
	expect(await adapter.read('a.md')).toBe(edit === 'original' ? 'edited' : 'mine');
});

it('requires fresh approval if a saved conflict copy has a different Drive revision with identical bytes', async () => {
	const { run, drive, cloud } = setup({ 'a.md': 'mine' }, { 'a.md': 'theirs' });
	drive.updateFile.mockRejectedValueOnce(new Error('offline'));
	const copy = (await run()).conflicts[0]!;
	let version = '1';
	drive.listSubtree.mockImplementation(async () => ({
		'a.md': node('a.md', 'theirs'), [copy]: { ...node(copy, 'theirs'), version },
	}));
	const result = await run({ forceFullScan: true, review: async data => {
		if (data.changed) return false;
		version = '2';
		return 'sync';
	} });
	expect(result.status).toBe('cancelled');
	expect(cloud).toEqual({ 'a.md': 'theirs', [copy]: 'theirs' });
});

it('does not overwrite the Drive original when server-side copy returns an unverified checksum', async () => {
	const { run, drive, adapter, cloud } = setup({ 'a.md': 'mine' }, { 'a.md': 'theirs' });
	const copyFile = drive.copyFile.getMockImplementation()!;
	drive.copyFile.mockImplementationOnce(async (id, name, parent) => {
		const created = await copyFile(id, name, parent);
		return { ...created, md5: '' };
	});
	const result = await run();
	const copy = result.conflicts[0]!;
	expect(result).toMatchObject({ status: 'partial', uploads: 0 });
	expect(cloud['a.md']).toBe('theirs');
	expect(await adapter.read(copy)).toBe('theirs');
	expect(await adapter.read('a.md')).toBe('mine');
});

it('leaves a recovery copy excluded when it changes right before moving it into place', async () => {
	const { run, app, adapter, drive, cloud } = setup({ 'a.md': 'mine' }, { 'a.md': 'theirs' });
	const copy = (await run({ review: async () => 'receive' })).conflicts[0]!;
	const readBinary = app.vault.readBinary.getMockImplementation()!;
	let reads = 0;
	app.vault.readBinary.mockImplementation(async file => {
		const data = await readBinary(file);
		// 前两次分别为预览前/确认后的扫描阶段，第 3 次是执行阶段 moveRecovery 前的 local.verify('a.md')。
		if (file.path === 'a.md' && ++reads === 3) {
			await adapter.write(copy, 'edited');
		}
		return data;
	});
	expect(await run()).toMatchObject({ status: 'partial', moves: 0, uploads: 0 });
	expect(drive.copyFile).not.toHaveBeenCalled();
	expect(await adapter.read(copy)).toBe('edited');
	expect(await adapter.read('a.md')).toBe('mine');
	expect(cloud).toEqual({ 'a.md': 'theirs' });
});

it.each(['vault', 'file'])('stops %s sync without updating the original when server-side copy fails verification', async scope => {
	const onlyFile = 'a.md';
	const { run, adapter, drive, cloud } = setup({ [onlyFile]: 'base' });
	await run();
	await adapter.write(onlyFile, 'mine');
	cloud[onlyFile] = 'theirs';
	drive.listChanges.mockImplementation(async () => ({ changes: cloudChanges(cloud), newStartPageToken: 'new' }));
	const copyFile = drive.copyFile.getMockImplementation()!;
	drive.copyFile.mockImplementationOnce(async (id, name, parent) => {
		const created = await copyFile(id, name, parent);
		return { ...created, md5: md5String('mismatch') };
	});
	const result = await run(scope === 'file' ? { onlyFile } : { forceFullScan: true });
	expect(result).toMatchObject({ status: 'partial', uploads: 0 });
	expect(drive.listChildren).not.toHaveBeenCalled();
	expect(cloud[onlyFile]).toBe('theirs');
	expect(await adapter.read(onlyFile)).toBe('mine');
});

it.each(['file', 'vault'])('does not reuse a copy of an earlier Drive revision on %s retry', async scope => {
	const onlyFile = 'a.md';
	const { run, drive, cloud, adapter } = setup({ [onlyFile]: 'mine' }, { [onlyFile]: 'theirs' });
	let version = '1';
	drive.listSubtree.mockImplementation(async () => Object.fromEntries(Object.entries(cloud).map(([id, content]) =>
		[id, { ...node(id, content), version: id === onlyFile ? version : '1' }])));
	const update = drive.updateFile.getMockImplementation()!;
	drive.updateFile.mockImplementation(async (id, data) => ({
		...await update(id, data),
		version: String(Number(version) + 1),
	}));
	drive.updateFile.mockRejectedValueOnce(new Error('offline'));
	const initial = await run();
	expect(initial.status).toBe('partial');
	version = '2';
	const store = new SyncStore(adapter as never, '.obsidian', 'test');
	const result = await run({ store, ...(scope === 'file' ? { onlyFile } : { forceFullScan: true }) });
	expect(result).toMatchObject({ status: 'ok', uploads: 2, downloads: 1 });
	expect(result.conflicts[0]).not.toBe(initial.conflicts[0]);
	expect(cloud[initial.conflicts[0]!]).toBe('theirs');
	expect(cloud[result.conflicts[0]!]).toBe('theirs');
});

it.each(['before', 'after'])('reuses a received conflict copy after unload %s its move', async stage => {
	const { run, app, adapter, cloud } = setup({ 'a.md': 'mine' }, { 'a.md': 'theirs' });
	const received = await run({ review: async () => 'receive' });
	const stop = new AbortController();
	const rename = app.vault.rename.getMockImplementation()!;
	app.vault.rename.mockImplementationOnce(async (...args) => {
		if (stage === 'after') await rename(...args);
		stop.abort(new Error('unload'));
		throw new Error('interrupted');
	});
	await expect(run({ signal: stop.signal })).rejects.toThrow('unload');
	const store = new SyncStore(adapter as never, '.obsidian', 'test');
	expect(await run({ store, preview: true })).toMatchObject({ status: 'ok', downloads: 0, uploads: 2 });
	expect(await adapter.exists(received.conflicts[0]!)).toBe(false);
	expect(Object.values(cloud).sort()).toEqual(['mine', 'theirs']);
});

it.each(['merge', 'preview', 'disabled', 'overlap', 'edit during backup', 'cold start'])(
	'preserves both originals on a Markdown conflict · %s', async mode => {
		const base = 'top\nunchanged\nbottom';
		const mine = 'local\nunchanged\nbottom';
		const theirs = mode === 'overlap' ? 'other\nunchanged\nbottom' : 'top\nunchanged\nremote';
		const { run, drive, adapter, cloud, files, app, store } = setup({ 'a.md': base });
		const settings = { ...DEFAULT_SETTINGS, autoMergeMarkdown: mode !== 'disabled' };
		await run({ settings });
		await adapter.write('a.md', mine);
		cloud['a.md'] = theirs;
		drive.listChanges.mockResolvedValue({ changes: [{
			fileId: 'a.md', file: { id: 'a.md', name: 'a.md', parents: ['root'], mimeType: 'text/markdown',
				md5Checksum: md5String(theirs), size: String(theirs.length), modifiedTime: node('a.md', theirs).modifiedTime },
		}] as never[], newStartPageToken: 'new' });
		if (mode === 'edit during backup') {
			const create = app.vault.createBinary.getMockImplementation()!;
			app.vault.createBinary.mockImplementation(async (...args) => {
				if (args[0].startsWith(RECOVERY_DIR + '/')) await adapter.write('a.md', 'late');
				return create(...args);
			});
		}
		if (mode === 'cold start') store.markdown.clear();
		const result = await run({ settings, preview: mode === 'preview' });
		const copy = result.conflicts[0]!;
		expect(await adapter.read(copy)).toBe(theirs);
		expect(cloud[copy]).toBe(theirs);
		const backup = [...files.keys()].find(name => name.startsWith(RECOVERY_DIR + '/'));
		if (mode === 'merge' || mode === 'edit during backup') expect(await adapter.read(backup!)).toBe(mine);
		else expect(backup).toBeUndefined();
		if (mode === 'edit during backup') {
			expect(result.status).toBe('partial');
			expect(await adapter.read('a.md')).toBe('late');
			expect(cloud['a.md']).toBe(theirs);
			return;
		}
		const expected = mode === 'merge' ? 'local\nunchanged\nremote' : mine;
		expect(result.merged).toEqual(mode === 'merge' ? ['a.md'] : undefined);
		expect(await adapter.read('a.md')).toBe(expected);
		expect(cloud['a.md']).toBe(expected);
		expect((await store.load()).base['a.md']?.md5).toBe(md5String(expected));
	},
);
