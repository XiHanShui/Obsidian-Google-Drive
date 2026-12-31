import { expect, it, vi } from 'vitest';
import { createInMemoryEnv } from './vault';
import { SyncStore } from '../src/state/sync-store';
import { runSync, type SyncExecutorOptions } from '../src/sync/executor';
import { DEFAULT_SETTINGS, type RemoteNode } from '../src/types';
import { md5String } from '../src/utils/md5';

vi.mock('obsidian', () => ({ TFile: class {}, TFolder: class {}, Platform: {} }));

const path = '.obsidian/bookmarks.json';
const encode = (text: string) => new TextEncoder().encode(text).buffer;
const config: RemoteNode = {
	id: 'config', name: '.obsidian', parentId: 'root', type: 'folder', modifiedTime: '', md5: '', size: 0, trashed: false,
};

async function twoDevices() {
	const cloud = new Map([['bookmarks.json', 'shared']]);
	const node = (name: string): RemoteNode => {
		const text = cloud.get(name)!;
		return {
			...config, type: 'file', name, id: name, parentId: name === 'bookmarks.json' ? 'config' : 'root',
			md5: md5String(text), size: text.length,
		};
	};
	const write = (name: string, data: ArrayBuffer) => {
		cloud.set(name, new TextDecoder().decode(data));
		return node(name);
	};
	const drive = {
		findRootFolder: async () => 'root',
		verifyFolderExists: async () => ({ name: 'TestVault' }),
		getStartPageToken: async () => 'start',
		listSubtree: async () => ({ config, ...Object.fromEntries([...cloud.keys()].map(name => [name, node(name)])) }),
		listChanges: async () => ({
			changes: [...cloud.keys()].map(name => ({
				fileId: name, file: { id: name, name, parents: [node(name).parentId], mimeType: 'text/plain',
					md5Checksum: node(name).md5, size: String(node(name).size) },
			})),
			newStartPageToken: 'next',
		}),
		requireUnchanged: async (file: RemoteNode) => {
			if (node(file.name).md5 !== file.md5) throw new Error('Changed');
		},
		downloadFile: vi.fn(async (id: string) => encode(cloud.get(id)!)),
		updateFile: vi.fn(write),
		uploadFile: vi.fn(async (name: string, _parent: string, data: ArrayBuffer) => write(name, data)),
	};
	const device = () => {
		const { app, adapter } = createInMemoryEnv({ [path]: 'shared' }, ['.obsidian']);
		const run = (options: Partial<SyncExecutorOptions> = {}) => runSync({
			app: app as never, store: new SyncStore(adapter as never, '.obsidian', 'test'),
			pluginId: 'test', drive: drive as never, auth: { getAccountId: async () => 'account' }, settings: { ...DEFAULT_SETTINGS, syncConfigDir: true },
			...options,
		});
		return { run, adapter };
	};
	const a = device(), b = device();
	for (const d of [a, b]) await d.run({ allowInitial: true, review: async () => 'sync' });
	await a.adapter.write(path, 'first device');
	await b.adapter.write(path, 'second device');
	await a.run();
	return { a, b, drive, cloud };
}

it('keeps unrelated completed work and bookmarks available after a failed choice and retries only the chosen file', async () => {
	const { a, b, drive, cloud } = await twoDevices();
	await b.adapter.write('draft.md', 'ready');
	const background = await b.run();
	expect(background).toMatchObject({ status: 'partial', uploads: 1, errors: [], configConflicts: [path] });
	expect(cloud.get('draft.md')).toBe('ready');
	const choose = () => b.run({ preview: true, review: async data => {
		expect(await data.compareConfig(path)).toEqual({ local: 'second device', drive: 'first device' });
		return { config: new Map([[path, 'local']]) };
	} });
	drive.updateFile.mockImplementationOnce(() => { throw new Error('token=private-token'); });
	const failed = await choose();
	expect(failed).toMatchObject({ status: 'partial', uploads: 0, configConflicts: [path] });
	expect(JSON.stringify(failed)).not.toContain('private-token');
	expect(cloud.get('bookmarks.json')).toBe('first device');
	expect(await b.run()).toMatchObject({ status: 'partial', uploads: 0, downloads: 0 });
	expect(await choose()).toMatchObject({ status: 'ok', uploads: 1 });
	expect(cloud.get('bookmarks.json')).toBe('second device');
	expect(drive.uploadFile).toHaveBeenCalledTimes(1);
	await a.run();
	expect(await a.adapter.read(path)).toBe('second device');
});

it.each(['local', 'drive'])('discards stale approval if %s changes and preserves the unresolved pair on restart', async side => {
	const { b, cloud } = await twoDevices();
	await b.run();
	const prompts: boolean[] = [];
	const result = await b.run({ preview: true, review: async data => {
		prompts.push(data.changed);
		if (data.changed) return false;
		await data.compareConfig(path);
		if (side === 'local') await b.adapter.write(path, 'shared');
		else cloud.set('bookmarks.json', 'shared');
		return { config: new Map([[path, side === 'local' ? 'drive' : 'local']]) };
	} });
	expect(result.status).toBe('cancelled');
	expect(prompts).toEqual([false, true]);
	expect(await b.run()).toMatchObject({ status: 'partial', configConflicts: [path], uploads: 0, downloads: 0 });
	expect(await b.adapter.read(path)).toBe(side === 'local' ? 'shared' : 'second device');
	expect(cloud.get('bookmarks.json')).toBe(side === 'drive' ? 'shared' : 'first device');
});

it('prevents a stale download replacing bookmarks when Drive changes during the final transfer', async () => {
	const { b, drive, cloud } = await twoDevices();
	const result = await b.run({ preview: true, review: async data => {
		await data.compareConfig(path);
		drive.downloadFile.mockImplementationOnce(async id => {
			const content = encode(cloud.get(id)!);
			cloud.set(id, 'later revision');
			return content;
		});
		return { config: new Map([[path, 'drive']]) };
	} });
	expect(result).toMatchObject({ status: 'partial', downloads: 0, configConflicts: [path] });
	expect(await b.adapter.read(path)).toBe('second device');
	expect(cloud.get('bookmarks.json')).toBe('later revision');
});

it('checks bookmarks again after waiting for Drive before overwriting the remote original', async () => {
	const { b, drive, cloud } = await twoDevices();
	const result = await b.run({ preview: true, review: async data => {
		await data.compareConfig(path);
		drive.requireUnchanged = async () => { await b.adapter.write(path, 'later edit'); };
		return { config: new Map([[path, 'local']]) };
	} });
	expect(result).toMatchObject({ status: 'partial', uploads: 0, configConflicts: [path] });
	expect(await b.adapter.read(path)).toBe('later edit');
	expect(cloud.get('bookmarks.json')).toBe('first device');
});

it('requires an explicit configuration choice after temporary exclusion and a local revert', async () => {
	const { b, cloud } = await twoDevices();
	expect((await b.run()).configConflicts).toEqual([path]);
	await b.run({ settings: { ...DEFAULT_SETTINGS, syncConfigDir: false } });
	await b.adapter.write(path, 'shared');
	const result = await b.run({ preview: true, review: async () => 'sync' });
	expect(result).toMatchObject({ status: 'partial', configConflicts: [path], downloads: 0 });
	expect(await b.adapter.read(path)).toBe('shared');
	expect(cloud.get('bookmarks.json')).toBe('first device');
});

it('cannot reuse a prior comparison after the current comparison failed', async () => {
	const { b, drive, cloud } = await twoDevices();
	await b.run({ preview: true, review: async data => {
		await data.compareConfig(path);
		return false;
	} });
	drive.downloadFile.mockRejectedValueOnce(new Error('offline'));
	const result = await b.run({ preview: true, review: async data => {
		await expect(data.compareConfig(path)).rejects.toThrow('offline');
		return { config: new Map([[path, 'local']]) };
	} });
	expect(result).toMatchObject({ status: 'partial', uploads: 0, downloads: 0, configConflicts: [path] });
	expect(cloud.get('bookmarks.json')).toBe('first device');
	expect(await b.adapter.read(path)).toBe('second device');
});

it('does not retire an unresolved comparison on a cached match with the same timestamp and size', async () => {
	const { b, cloud } = await twoDevices();
	expect((await b.run()).configConflicts).toEqual([path]);
	cloud.set('bookmarks.json', 'shared');
	await b.adapter.writeBinary(path, encode('edited'), { mtime: 1000 });
	expect(await b.run()).toMatchObject({ status: 'partial', configConflicts: [path], uploads: 0, downloads: 0 });
	expect(await b.adapter.read(path)).toBe('edited');
	expect(cloud.get('bookmarks.json')).toBe('shared');
	await b.adapter.writeBinary(path, encode('shared'), { mtime: 1000 });
	expect(await b.run()).toMatchObject({ status: 'ok', uploads: 0, downloads: 0 });
});
