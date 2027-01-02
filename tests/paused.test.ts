import { expect, it, vi } from 'vitest';
import type { DriveChangeItem } from '../src/drive/tree';
import { SyncStore } from '../src/state/sync-store';
import { runSync, type SyncExecutorOptions } from '../src/sync/executor';
import { DEFAULT_SETTINGS, type PluginSettings, type RemoteNode } from '../src/types';
import { md5 } from '../src/utils/md5';
import { createInMemoryEnv } from './vault';

vi.mock('obsidian', () => ({ TFile: class {}, TFolder: class {}, Platform: {}, requestUrl: vi.fn() }));

const path = 'a.md';
const pause = { pausedPaths: [path] };

async function pair() {
	const nodes: Record<string, RemoteNode> = {};
	const cloud: Record<string, string> = {};
	const changes: DriveChangeItem[] = [];
	function write(id: string, name: string, content: ArrayBuffer) {
		const modifiedTime = new Date(10000 + changes.length).toISOString();
		const size = content.byteLength;
		const hash = md5(content);
		cloud[name] = new TextDecoder().decode(content);
		changes.push({ fileId: id, file: {
			id, name, modifiedTime, parents: ['root'], mimeType: 'text/markdown', size: String(size), md5Checksum: hash,
		} });
		return nodes[id] = { id, name, parentId: 'root', type: 'file', md5: hash, modifiedTime, size, trashed: false };
	}
	const trashed: Record<string, RemoteNode> = {};
	const drive = {
		trashFile: async (id: string) => {
			const node = nodes[id]!;
			trashed[id] = { ...node, trashed: true };
			changes.push({ fileId: id, file: { id, name: node.name, mimeType: 'text/markdown', trashed: true } });
			delete nodes[id];
			delete cloud[node.name];
		},
		getNode: vi.fn(async (id: string) => nodes[id] ?? trashed[id]!),
		findRootFolder: async () => 'root',
		verifyFolderExists: async () => true,
		getStartPageToken: async () => String(changes.length),
		listChanges: async (token: string) => ({
			changes: changes.slice(Number(token)), newStartPageToken: String(changes.length),
		}),
		listSubtree: async () => ({ ...nodes }),
		listChildren: async () => Object.values(nodes),
		requireUnchanged: async (n: RemoteNode) => expect(nodes[n.id]).toEqual(n),
		uploadFile: async (name: string, _parent: string, content: ArrayBuffer) =>
			write(String(changes.length), name, content),
		copyFile: async (id: string, name: string, _parent: string) =>
			write(String(changes.length), name, new TextEncoder().encode(cloud[nodes[id]!.name]).buffer),
		updateFile: async (id: string, content: ArrayBuffer) => write(id, nodes[id]!.name, content),
		downloadFile: async (id: string) => new TextEncoder().encode(cloud[nodes[id]!.name]).buffer,
	};
	function device(local: Record<string, string>) {
		const { app, adapter, files } = createInMemoryEnv(local, []);
		async function sync(settings: Partial<PluginSettings> = {}, opts: Partial<SyncExecutorOptions> = {}) {
			const result = await runSync({
				app: app as never, auth: { getAccountId: async () => 'account' }, pluginId: 'test', drive: drive as never,
				store: new SyncStore(adapter as never, '.obsidian', 'test'),
				settings: { ...DEFAULT_SETTINGS, ...settings }, allowInitial: true, review: async () => 'sync', ...opts,
			});
			expect(result.errors).toEqual([]);
			return result;
		}
		return { adapter, sync, files };
	}
	const a = device({ [path]: 'shared' });
	const b = device({});
	await a.sync();
	await b.sync();
	return { a, b, cloud, drive, changes };
}

const exclusionScans = [
	[pause, false], [pause, true], [{ ignorePatterns: path }, false], [{ ignorePatterns: path }, true],
] as const;

it.each(exclusionScans)('applies a Drive-only edit after excluding %j and reloading, full scan = %s', async (settings, full) => {
	const { a, b, cloud } = await pair();
	await b.adapter.write(path, 'edited on B');
	await b.sync();
	await a.sync(settings);
	if (full) await a.sync(settings, { forceFullScan: true });
	await a.sync(settings);
	expect(await a.adapter.read(path)).toBe('shared');
	expect(await a.sync()).toMatchObject({ uploads: 0, downloads: 1, conflicts: [] });
	expect(await a.adapter.read(path)).toBe('edited on B');
	expect(cloud).toEqual({ [path]: 'edited on B' });
});

it.each([pause, { syncNotes: false }, { ignorePatterns: '*.md' }])(
	'retains review across a restart and cancellation after excluding %j',
	async settings => {
		const { a, cloud } = await pair();
		await a.sync(settings);
		await a.adapter.write(path, 'edited on A');
		for (let attempts = 0; attempts < 2; attempts++) {
			expect((await a.sync({}, { review: async ({ plan }) => {
				expect(plan.actions).toContainEqual(expect.objectContaining({ kind: 'uploadUpdate', path }));
				return false;
			} })).status).toBe('cancelled');
			expect(cloud).toEqual({ [path]: 'shared' });
		}
		expect(await a.sync()).toMatchObject({ uploads: 1, conflicts: [] });
		expect(cloud).toEqual({ [path]: 'edited on A' });
		expect((await a.sync({}, { review: undefined })).status).toBe('ok');
	},
);

it.each(exclusionScans)(
	'remembers verified Drive trash across cursor advancement after excluding %j, full scan = %s', async (settings, full) => {
		const { a, b, cloud, drive } = await pair();
		await b.adapter.remove(path);
		await b.sync();
		await a.sync(settings);
		if (full) await a.sync(settings, { forceFullScan: true });
		drive.getNode.mockClear();
		await a.sync(settings);
		await a.sync(settings);
		expect(drive.getNode).not.toHaveBeenCalled();
		expect((await a.sync({}, { review: async ({ plan }) => {
			expect(plan.deletePreview.local).toEqual([path]);
			return false;
		} })).status).toBe('cancelled');
		expect(await a.adapter.read(path)).toBe('shared');
		expect(await a.sync()).toMatchObject({ deletes: 1, uploads: 0 });
		expect(await a.adapter.exists(path)).toBe(false);
		expect(cloud).toEqual({});
	},
);

it.each([pause, { syncNotes: false }])(
	'stops on lost access even if an earlier deletion had been verified under %j', async settings => {
		const { a, b, changes, cloud } = await pair();
		await b.adapter.remove(path);
		await b.sync();
		await a.sync(settings);
		changes.push({ fileId: '0', removed: true });
		await expect(a.sync()).rejects.toThrow(/unavailable/);
		expect(await a.adapter.read(path)).toBe('shared');
		expect(cloud).toEqual({});
	},
);

it.each([pause, { ignorePatterns: path }])(
	'handles both devices editing and deleting after %j', async settings => {
		for (const [local, remote, original] of [
			['shared', 'shared', 'shared'], ['', 'shared', ''], ['', '', ''],
			['edited A', '', 'edited A'], ['', 'edited B', 'edited B'],
			['edited A', 'edited B', 'edited A'],
		] as const) {
			const { a, b, cloud } = await pair();
			await a.sync(settings);
			if (local) await a.adapter.write(path, local);
			else await a.adapter.remove(path);
			if (remote) await b.adapter.write(path, remote);
			else await b.adapter.remove(path);
			await b.sync();
			await a.sync(settings);
			await a.sync(settings, { forceFullScan: true });
			const result = await a.sync();
			expect(await a.adapter.exists(path)).toBe(!!original);
			if (original) expect(await a.adapter.read(path)).toBe(original);
			const expected: Record<string, string> = original ? { [path]: original } : {};
			if (local === 'edited A' && remote === 'edited B') {
				expect(result.conflicts).toHaveLength(1);
				const copy = result.conflicts[0]!;
				expect(await a.adapter.read(copy)).toBe(remote);
				expected[copy] = remote;
			} else expect(result.conflicts).toEqual([]);
			expect(cloud).toEqual(expected);
			expect([...a.files.keys()].filter(name => !name.startsWith('.obsidian/')).sort()).toEqual(Object.keys(expected).sort());
		}
	},
);

it('requires approval before uploading a newly included draft with no shared version', async () => {
	const { a, cloud } = await pair();
	await a.adapter.write('private.md', 'private draft');
	await a.sync({ ignorePatterns: 'private.md' });
	const preview = await a.sync({}, { review: async data => {
		expect(data.missingBaseline).toBe(true);
		return false;
	} });
	expect(preview.status).toBe('cancelled');
	expect(cloud).toEqual({ [path]: 'shared' });
});

it('rechecks access to the paused file when the change feed is idle', async () => {
	const { a, drive, cloud } = await pair();
	await a.sync(pause);
	drive.requireUnchanged = async () => { throw new Error('Access denied'); };
	await expect(a.sync({}, { resumePath: path })).rejects.toThrow(/access denied/i);
	expect(await a.adapter.read(path)).toBe('shared');
	expect(cloud).toEqual({ [path]: 'shared' });
});
