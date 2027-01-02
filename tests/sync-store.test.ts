import { describe, expect, it, vi } from 'vitest';
import { SyncStore } from '../src/state/sync-store';
import { createEmptySyncState, type SyncState } from '../src/types';
import { md5String } from '../src/utils/md5';
import { createInMemoryEnv } from './vault';

vi.mock('obsidian', () => ({ TFile: class {}, TFolder: class {} }));

const PLUGIN_ID = 'gdrive-vault-sync-xhs';

function sampleState(fileCount = 1): SyncState {
	const state = createEmptySyncState();
	state.rootFolderId = 'root-folder-id';
	state.changesPageToken = 'token-1';
	state.lastSyncAt = 1_700_000_000_000;
	state.target = {
		accountId: 'acc-1',
		clientId: 'cli-1',
		scope: 'drive.file',
		vaultName: 'TestVault',
		folderName: 'Demo',
	};
	state.selection = {
		syncNotes: true,
		syncAttachments: true,
		syncConfigDir: false,
		configGroups: ['bookmarks'],
		ignorePatterns: 'private.md',
		pausedPaths: [],
	};
	const hash = md5String('abc');
	for (let i = 0; i < fileCount; i++) {
		const id = `id-${i}`;
		const name = `${i}.md`;
		state.remoteNodes[id] = {
			id,
			name,
			parentId: state.rootFolderId,
			type: 'file',
			md5: hash,
			modifiedTime: '2026-01-01T00:00:00Z',
			size: 3,
			trashed: false,
			version: '1',
		};
		state.base[name] = {
			id,
			parentId: state.rootFolderId,
			type: 'file',
			path: name,
			localMtime: 1000 + i,
			localSize: 3,
			md5: hash,
			remoteModifiedTime: '2026-01-01T00:00:00Z',
		};
	}
	return state;
}

describe('SyncStore in-memory cache', () => {
	it('caches decoded SyncState in memory without re-reading disk and isolates caller mutations', async () => {
		const { adapter } = createInMemoryEnv({}, []);
		const store = new SyncStore(adapter as never, '.obsidian', PLUGIN_ID);
		const initial = sampleState(3);
		await store.save(initial);

		adapter.read.mockClear();
		const first = await store.load();
		expect(adapter.read).not.toHaveBeenCalled();
		expect(first.base['0.md']?.id).toBe('id-0');

		// Mutate returned state as if a sync failed or was cancelled
		first.changesPageToken = 'corrupted-token';
		first.base['0.md']!.md5 = 'deadbeef';
		delete first.base['1.md'];
		first.remoteNodes['id-0']!.name = 'mutated.md';
		first.selection!.pausedPaths.push('0.md');

		const second = await store.load();
		expect(adapter.read).not.toHaveBeenCalled();
		expect(second.changesPageToken).toBe('token-1');
		expect(second.base['0.md']?.md5).toBe(md5String('abc'));
		expect(second.base['1.md']?.id).toBe('id-1');
		expect(second.remoteNodes['id-0']?.name).toBe('0.md');
		expect(second.selection?.pausedPaths).toEqual([]);
	});

	it('invalidates cache on clearCache(), reset(), or external disk removal/modification', async () => {
		const { adapter } = createInMemoryEnv({}, []);
		const store = new SyncStore(adapter as never, '.obsidian', PLUGIN_ID);
		await store.save(sampleState(1));

		adapter.read.mockClear();
		await store.load();
		expect(adapter.read).not.toHaveBeenCalled();

		// clearCache() forces next load() to read from disk
		store.clearCache();
		await store.load();
		expect(adapter.read).toHaveBeenCalledTimes(1);

		// Subsequent load() hits cache again
		adapter.read.mockClear();
		await store.load();
		expect(adapter.read).not.toHaveBeenCalled();

		// External removal of local-state.json is detected
		await adapter.remove(store.getStateFilePath());
		const empty = await store.load();
		expect(empty.rootFolderId).toBe('');
		expect(empty.base).toEqual({});

		// External write of invalid JSON is detected
		await adapter.write(store.getStateFilePath(), '{');
		await expect(store.load()).rejects.toThrow();

		// reset() clears state and updates cache cleanly
		const afterReset = await store.reset();
		expect(afterReset.rootFolderId).toBe('');
		adapter.read.mockClear();
		expect((await store.load()).rootFolderId).toBe('');
		expect(adapter.read).not.toHaveBeenCalled();
	});
});

function encodeLegacyV2(state: SyncState): string {
	const base: Record<string, SyncState['base'][string] | [string, number]> = {};
	for (const path in state.base) {
		const b = state.base[path]!;
		const n = state.remoteNodes[b.id];
		base[path] =
			n &&
			!n.trashed &&
			b.path === path &&
			n.id === b.id &&
			n.parentId === b.parentId &&
			n.type === b.type &&
			n.size === b.localSize &&
			n.md5 === b.md5 &&
			n.modifiedTime === b.remoteModifiedTime
				? [b.id, b.localMtime]
				: b;
	}
	return JSON.stringify({ ...state, version: 2, base });
}

describe('SyncStore compact v3 snapshot', () => {
	it('encodes a 337-entry vault under 50% of legacy v2 size and round-trips identically', async () => {
		const { adapter } = createInMemoryEnv({}, []);
		const store = new SyncStore(adapter as never, '.obsidian', PLUGIN_ID);
		const state = sampleState(0);
		state.rootFolderId = '1RootFolderId0123456789abcdefghij';
		const folders = Array.from({ length: 10 }, (_, idx) => `1FolderId${String(idx).padStart(2, '0')}0123456789abcdef`);
		for (let f = 0; f < folders.length; f++) {
			const fid = folders[f]!;
			const fname = `dir-${f}`;
			state.remoteNodes[fid] = {
				id: fid,
				name: fname,
				parentId: state.rootFolderId,
				type: 'folder',
				md5: '',
				modifiedTime: '2026-01-01T00:00:00Z',
				size: 0,
				trashed: false,
				version: '1',
			};
			state.base[fname] = {
				id: fid,
				parentId: state.rootFolderId,
				type: 'folder',
				path: fname,
				localMtime: 0,
				localSize: 0,
				md5: '',
				remoteModifiedTime: '2026-01-01T00:00:00Z',
			};
		}
		const hash = md5String('note-body');
		for (let i = 0; i < 327; i++) {
			const folderIdx = i % folders.length;
			const parentId = folders[folderIdx]!;
			const id = `1FileId${String(i).padStart(4, '0')}0123456789abcdef`;
			const name = `note-${i}.md`;
			const path = `dir-${folderIdx}/${name}`;
			state.remoteNodes[id] = {
				id,
				name,
				parentId,
				type: 'file',
				md5: hash,
				modifiedTime: '2026-01-01T00:00:00Z',
				size: 9,
				trashed: false,
				version: '2',
			};
			state.base[path] = {
				id,
				parentId,
				type: 'file',
				path,
				localMtime: 1_700_000_000_000 + i,
				localSize: 9,
				md5: hash,
				remoteModifiedTime: '2026-01-01T00:00:00Z',
			};
		}

		await store.save(state);
		const v3Raw = await adapter.read(store.getStateFilePath());
		const v2Raw = encodeLegacyV2(state);
		const parsed = JSON.parse(v3Raw) as { version: number; p: string[]; n: unknown[] };
		expect(parsed.version).toBe(3);
		expect(parsed.p[0]).toBe(state.rootFolderId);
		expect(v3Raw.length).toBeLessThan(v2Raw.length * 0.5);

		// Cold reload in a fresh SyncStore must round-trip losslessly
		const fresh = new SyncStore(adapter as never, '.obsidian', PLUGIN_ID);
		expect(await fresh.load()).toEqual(state);
	});

	it('preserves diverged baselines, verifiedTrash, NFD names, duplicates, folders, recoveryCopies, receipts, and configConflicts', async () => {
		const { adapter } = createInMemoryEnv({}, []);
		const store = new SyncStore(adapter as never, '.obsidian', PLUGIN_ID);
		const state = sampleState(1);
		// Diverged base vs remoteNode
		state.remoteNodes['div'] = {
			id: 'div',
			name: 'div.md',
			parentId: state.rootFolderId,
			type: 'file',
			md5: md5String('remote'),
			modifiedTime: '2026-01-02T00:00:00Z',
			size: 6,
			trashed: false,
			version: '5',
		};
		state.base['div.md'] = {
			id: 'div',
			parentId: state.rootFolderId,
			type: 'file',
			path: 'div.md',
			localMtime: 2222,
			localSize: 5,
			md5: md5String('local'),
			remoteModifiedTime: '2026-01-01T00:00:00Z',
		};
		// Missing remoteNode with verifiedTrash
		state.base['gone.md'] = {
			id: 'gone',
			parentId: state.rootFolderId,
			type: 'file',
			path: 'gone.md',
			localMtime: 3333,
			localSize: 4,
			md5: md5String('gone'),
			remoteModifiedTime: '2026-01-01T00:00:00Z',
			verifiedTrash: true,
		};
		// NFD remote name matching NFC base path
		const nfdName = 'cafe\u0301.md';
		const nfcPath = 'caf\u00e9.md';
		state.remoteNodes['nfd'] = {
			id: 'nfd',
			name: nfdName,
			parentId: state.rootFolderId,
			type: 'file',
			md5: md5String('coffee'),
			modifiedTime: '2026-01-01T00:00:00Z',
			size: 6,
			trashed: false,
		};
		state.base[nfcPath] = {
			id: 'nfd',
			parentId: state.rootFolderId,
			type: 'file',
			path: nfcPath,
			localMtime: 4444,
			localSize: 6,
			md5: md5String('coffee'),
			remoteModifiedTime: '2026-01-01T00:00:00Z',
		};
		// Folder with non-zero localMtime + trashed node + duplicate remote names
		state.remoteNodes['fld'] = {
			id: 'fld',
			name: 'Sub',
			parentId: state.rootFolderId,
			type: 'folder',
			md5: '',
			modifiedTime: '2026-01-01T00:00:00Z',
			size: 0,
			trashed: false,
		};
		state.base['Sub'] = {
			id: 'fld',
			parentId: state.rootFolderId,
			type: 'folder',
			path: 'Sub',
			localMtime: 1000,
			localSize: 0,
			md5: '',
			remoteModifiedTime: '2026-01-01T00:00:00Z',
		};
		state.remoteNodes['tr'] = {
			id: 'tr',
			name: 'old.md',
			parentId: state.rootFolderId,
			type: 'file',
			md5: md5String('old'),
			modifiedTime: '2026-01-01T00:00:00Z',
			size: 3,
			trashed: true,
		};
		state.remoteNodes['dup1'] = {
			id: 'dup1',
			name: 'dup.md',
			parentId: state.rootFolderId,
			type: 'file',
			md5: md5String('1'),
			modifiedTime: '2026-01-01T00:00:00Z',
			size: 1,
			trashed: false,
		};
		state.remoteNodes['dup2'] = {
			id: 'dup2',
			name: 'dup.md',
			parentId: state.rootFolderId,
			type: 'file',
			md5: md5String('2'),
			modifiedTime: '2026-01-01T00:00:00Z',
			size: 1,
			trashed: false,
		};
		state.base['dup.md'] = {
			id: 'dup1',
			parentId: state.rootFolderId,
			type: 'file',
			path: 'dup.md',
			localMtime: 5555,
			localSize: 1,
			md5: md5String('1'),
			remoteModifiedTime: '2026-01-01T00:00:00Z',
		};
		state.pendingMerge = true;
		state.receiptPaths = ['draft.md'];
		state.configConflicts = ['.obsidian/bookmarks.json'];
		state.recoveryCopies = {
			div: { path: 'GDrive recovery/div.md', md5: md5String('remote'), modifiedTime: '2026-01-02T00:00:00Z', copyId: 'cp1' },
		};

		await store.save(state);
		const fresh = new SyncStore(adapter as never, '.obsidian', PLUGIN_ID);
		const loaded = await fresh.load();
		expect(loaded).toEqual(state);
		expect(loaded.remoteNodes['nfd']?.name).toBe(nfdName);
	});

	it('loads legacy v1 and v2 snapshots with legacy cursor files transparently', async () => {
		const { adapter } = createInMemoryEnv({}, []);
		const store = new SyncStore(adapter as never, '.obsidian', PLUGIN_ID);
		const state = sampleState(2);
		state.revision = 'legacy-rev';

		// Legacy v1
		await adapter.write(store.getStateFilePath(), JSON.stringify(state));
		expect(await store.load()).toEqual(state);

		// Legacy v2 + local-cursor.json
		const v2 = encodeLegacyV2(state);
		await adapter.write(store.getStateFilePath(), v2);
		const cursorPath = store.getStateFilePath().replace('local-state.json', 'local-cursor.json');
		await adapter.write(cursorPath, JSON.stringify({
			revision: 'legacy-rev',
			changesPageToken: 'cursor-token-2',
			lastSyncAt: 1_700_000_009_000,
		}));
		store.clearCache();
		const loaded = await store.load();
		expect(loaded.changesPageToken).toBe('cursor-token-2');
		expect(loaded.lastSyncAt).toBe(1_700_000_009_000);
		expect(loaded.base['0.md']?.id).toBe('id-0');
	});

	it('rejects corrupted v3 metadata', async () => {
		const { adapter } = createInMemoryEnv({}, []);
		const store = new SyncStore(adapter as never, '.obsidian', PLUGIN_ID);
		await store.save(sampleState(1));
		const raw = JSON.parse(await adapter.read(store.getStateFilePath())) as {
			p: string[];
			n: unknown[][];
		};

		// Out-of-bounds parent index
		raw.n[0]![1] = 99;
		await adapter.write(store.getStateFilePath(), JSON.stringify(raw));
		await expect(store.load()).rejects.toThrow(/metadata/);
	});
});

describe('SyncStore append-only WAL, crash recovery, and auto-compaction', () => {
	it('appends a WAL record under 300 bytes on a 1-file edit instead of rewriting the 337-entry snapshot', async () => {
		const { adapter } = createInMemoryEnv({}, []);
		const store = new SyncStore(adapter as never, '.obsidian', PLUGIN_ID);
		const initial = sampleState(337);
		await store.save(initial);
		const statePath = store.getStateFilePath();
		const walPath = statePath.replace('local-state.json', 'local-state.wal');
		const snapshotBefore = await adapter.read(statePath);

		adapter.write.mockClear();
		adapter.append.mockClear();
		const next = await store.load();
		const newHash = md5String('edited');
		next.remoteNodes['id-0']!.md5 = newHash;
		next.remoteNodes['id-0']!.size = 6;
		next.remoteNodes['id-0']!.version = '2';
		next.base['0.md']!.md5 = newHash;
		next.base['0.md']!.localSize = 6;
		next.base['0.md']!.localMtime = 2_000_000;
		next.changesPageToken = 'token-2';
		next.lastSyncAt = 1_700_000_010_000;

		await store.commit(next);
		// Must not rewrite snapshot
		expect(await adapter.read(statePath)).toBe(snapshotBefore);
		expect(await adapter.exists(walPath)).toBe(true);
		const walText = await adapter.read(walPath);
		expect(new TextEncoder().encode(walText).byteLength).toBeLessThan(300);

		// Cold restart replays snapshot + WAL identically
		const restarted = new SyncStore(adapter as never, '.obsidian', PLUGIN_ID);
		expect(await restarted.load()).toEqual(next);
	});

	it('replays sequential WAL appends covering edits, creates, moves, deletes, NFD names, recoveryCopies, and configConflicts', async () => {
		const { adapter } = createInMemoryEnv({}, []);
		const store = new SyncStore(adapter as never, '.obsidian', PLUGIN_ID);
		await store.save(sampleState(3));
		const walPath = store.getStateFilePath().replace('local-state.json', 'local-state.wal');

		// Commit 1: rename 0.md -> renamed.md, delete 1.md, create NFD file
		const c1 = await store.load();
		delete c1.base['0.md'];
		c1.remoteNodes['id-0']!.name = 'renamed.md';
		c1.base['renamed.md'] = {
			id: 'id-0',
			parentId: c1.rootFolderId,
			type: 'file',
			path: 'renamed.md',
			localMtime: 5000,
			localSize: 3,
			md5: c1.remoteNodes['id-0']!.md5,
			remoteModifiedTime: c1.remoteNodes['id-0']!.modifiedTime,
		};
		delete c1.base['1.md'];
		delete c1.remoteNodes['id-1'];
		c1.remoteNodes['nfd'] = {
			id: 'nfd',
			name: 'cafe\u0301.md',
			parentId: c1.rootFolderId,
			type: 'file',
			md5: md5String('c'),
			modifiedTime: '2026-01-01T00:00:00Z',
			size: 1,
			trashed: false,
		};
		c1.base['caf\u00e9.md'] = {
			id: 'nfd',
			parentId: c1.rootFolderId,
			type: 'file',
			path: 'caf\u00e9.md',
			localMtime: 6000,
			localSize: 1,
			md5: md5String('c'),
			remoteModifiedTime: '2026-01-01T00:00:00Z',
		};
		c1.configConflicts = ['.obsidian/bookmarks.json'];
		c1.recoveryCopies = {
			'id-2': { path: '2 (conflict).md', md5: md5String('abc'), modifiedTime: '2026-01-01T00:00:00Z' },
		};
		c1.changesPageToken = 'token-2';
		c1.lastSyncAt = 1_700_000_010_000;
		await store.commit(c1);

		// Commit 2: clear configConflicts & recoveryCopies, update selection, set verifiedTrash on 2.md
		adapter.append.mockClear();
		const c2 = await store.load();
		delete c2.configConflicts;
		delete c2.recoveryCopies;
		c2.selection!.pausedPaths = ['renamed.md'];
		delete c2.remoteNodes['id-2'];
		c2.base['2.md']!.verifiedTrash = true;
		c2.changesPageToken = 'token-3';
		c2.lastSyncAt = 1_700_000_020_000;
		await store.commit(c2);
		expect(adapter.append).toHaveBeenCalledTimes(1);
		expect((await adapter.read(walPath)).trim().split('\n')).toHaveLength(2);

		const restarted = new SyncStore(adapter as never, '.obsidian', PLUGIN_ID);
		expect(await restarted.load()).toEqual(c2);
	});

	it('recovers cleanly from a truncated trailing WAL line and a corrupted middle WAL record without advancing an unsafe cursor', async () => {
		const { adapter } = createInMemoryEnv({}, []);
		const store = new SyncStore(adapter as never, '.obsidian', PLUGIN_ID);
		await store.save(sampleState(2));
		const statePath = store.getStateFilePath();
		const walPath = statePath.replace('local-state.json', 'local-state.wal');

		// Commit 1
		const c1 = await store.load();
		c1.base['0.md']!.localMtime = 2000;
		c1.changesPageToken = 'token-2';
		c1.lastSyncAt = 1_700_000_010_000;
		await store.commit(c1);

		// Commit 2
		const c2 = await store.load();
		c2.base['1.md']!.localMtime = 3000;
		c2.changesPageToken = 'token-3';
		c2.lastSyncAt = 1_700_000_020_000;
		await store.commit(c2);

		const fullWal = await adapter.read(walPath);
		const lines = fullWal.trimEnd().split('\n');
		expect(lines).toHaveLength(2);

		// Case A: Truncate trailing WAL line mid-write (no trailing newline)
		await adapter.write(walPath, lines[0] + '\n' + lines[1]!.slice(0, 20));
		const afterTruncate = new SyncStore(adapter as never, '.obsidian', PLUGIN_ID);
		const recoveredA = await afterTruncate.load();
		expect(recoveredA).toEqual(c1);
		expect(recoveredA.changesPageToken).toBe('token-2');

		// Next commit after torn tail must auto-compact into clean snapshot and delete WAL
		recoveredA.changesPageToken = 'token-4';
		recoveredA.lastSyncAt = 1_700_000_030_000;
		await afterTruncate.commit(recoveredA);
		expect(await adapter.exists(walPath)).toBe(false);
		expect((await new SyncStore(adapter as never, '.obsidian', PLUGIN_ID).load()).changesPageToken).toBe('token-4');

		// Case B: Corrupt middle WAL record (record 1 bad checksum, record 2 valid) -> must stop before record 1
		await store.save(sampleState(2));
		const b1 = await store.load();
		b1.changesPageToken = 'token-b1';
		b1.lastSyncAt = 1_700_000_040_000;
		await store.commit(b1);
		const b2 = await store.load();
		b2.changesPageToken = 'token-b2';
		b2.lastSyncAt = 1_700_000_050_000;
		await store.commit(b2);

		const walB = (await adapter.read(walPath)).trimEnd().split('\n');
		const tampered = '00000000' + walB[0]!.slice(8) + '\n' + walB[1] + '\n';
		await adapter.write(walPath, tampered);
		const afterCorrupt = new SyncStore(adapter as never, '.obsidian', PLUGIN_ID);
		const recoveredB = await afterCorrupt.load();
		expect(recoveredB.changesPageToken).toBe('token-1');
	});

	it('recovers cleanly from interrupted compaction renames (missing main snapshot or stale WAL)', async () => {
		const { adapter } = createInMemoryEnv({}, []);
		const store = new SyncStore(adapter as never, '.obsidian', PLUGIN_ID);
		await store.save(sampleState(2));
		const statePath = store.getStateFilePath();
		const previousPath = statePath + '.previous';
		const walPath = statePath.replace('local-state.json', 'local-state.wal');

		const c1 = await store.load();
		c1.base['0.md']!.localMtime = 9999;
		c1.changesPageToken = 'token-wal';
		c1.lastSyncAt = 1_700_000_010_000;
		await store.commit(c1);

		// Simulate crash right after renaming local-state.json -> local-state.json.previous (before moving .next in)
		await adapter.rename(statePath, previousPath);
		await adapter.write(statePath + '.next', '{"partial');
		const recovered = new SyncStore(adapter as never, '.obsidian', PLUGIN_ID);
		const loaded = await recovered.load();
		expect(loaded).toEqual(c1);

		// Next commit restores local-state.json cleanly via compaction
		loaded.changesPageToken = 'token-after';
		await recovered.commit(loaded);
		expect(await adapter.exists(statePath)).toBe(true);
		expect(await adapter.exists(walPath)).toBe(false);

		// Simulate crash right after installing new local-state.json (before removing old WAL)
		const staleWalLine = 'deadbeef\t{"r":"old-rev","q":1,"t":"stale"}\n';
		await adapter.write(walPath, staleWalLine);
		const afterNewSnap = new SyncStore(adapter as never, '.obsidian', PLUGIN_ID);
		expect((await afterNewSnap.load()).changesPageToken).toBe('token-after');
	});

	it('auto-compacts WAL at 64 entries, 16 KB, force compact, pendingMerge, reset, and legacy v2 upgrade', async () => {
		const { adapter } = createInMemoryEnv({}, []);
		const store = new SyncStore(adapter as never, '.obsidian', PLUGIN_ID);
		const statePath = store.getStateFilePath();
		const walPath = statePath.replace('local-state.json', 'local-state.wal');
		const cursorPath = statePath.replace('local-state.json', 'local-cursor.json');

		// 1. Auto-compact by entry count (> 64 entries)
		await store.save(sampleState(2));
		for (let i = 1; i <= 64; i++) {
			const s = await store.load();
			s.base['0.md']!.localMtime = 2000 + i;
			s.changesPageToken = `tok-${i}`;
			s.lastSyncAt = 1_700_000_000_000 + i;
			await store.commit(s);
		}
		expect(await adapter.exists(walPath)).toBe(true);
		// 65th commit triggers compaction
		const s65 = await store.load();
		s65.changesPageToken = 'tok-65';
		await store.commit(s65);
		expect(await adapter.exists(walPath)).toBe(false);
		expect((await new SyncStore(adapter as never, '.obsidian', PLUGIN_ID).load()).changesPageToken).toBe('tok-65');

		// 2. Auto-compact by byte threshold (> 16 KB cumulative WAL)
		const big = sampleState(200);
		await store.save(big);
		// First commit: 100 edited files (~9 KB -> stays in WAL)
		const midBig = await store.load();
		for (let i = 0; i < 100; i++) {
			const h = md5String(`body-${i}`);
			midBig.remoteNodes[`id-${i}`]!.md5 = h;
			midBig.base[`${i}.md`]!.md5 = h;
		}
		midBig.changesPageToken = 'tok-mid';
		await store.commit(midBig);
		expect(await adapter.exists(walPath)).toBe(true);
		// Second commit: next 100 edited files (~9 KB -> total > 16 KB -> auto-compacts!)
		const nextBig = await store.load();
		for (let i = 100; i < 200; i++) {
			const h = md5String(`body-${i}`);
			nextBig.remoteNodes[`id-${i}`]!.md5 = h;
			nextBig.base[`${i}.md`]!.md5 = h;
		}
		nextBig.changesPageToken = 'tok-big';
		await store.commit(nextBig);
		expect(await adapter.exists(walPath)).toBe(false);
		expect((await new SyncStore(adapter as never, '.obsidian', PLUGIN_ID).load()).changesPageToken).toBe('tok-big');

		// 3. Compact on { compact: true }, pendingMerge, and reset()
		const s1 = await store.load();
		s1.changesPageToken = 'tok-wal-1';
		await store.commit(s1);
		expect(await adapter.exists(walPath)).toBe(true);
		const s2 = await store.load();
		s2.changesPageToken = 'tok-compact';
		await store.commit(s2, undefined, { compact: true });
		expect(await adapter.exists(walPath)).toBe(false);

		const s3 = await store.load();
		s3.changesPageToken = 'tok-wal-2';
		await store.commit(s3);
		expect(await adapter.exists(walPath)).toBe(true);
		const s4 = await store.load();
		s4.pendingMerge = true;
		await store.commit(s4);
		expect(await adapter.exists(walPath)).toBe(false);

		await store.save(sampleState(1));
		const s5 = await store.load();
		s5.changesPageToken = 'tok-wal-3';
		await store.commit(s5);
		expect(await adapter.exists(walPath)).toBe(true);
		await store.reset();
		expect(await adapter.exists(walPath)).toBe(false);

		// 4. Legacy v2 + cursor upgrades to v3 on first commit
		const legacy = sampleState(2);
		legacy.revision = 'v2-rev';
		await adapter.write(statePath, encodeLegacyV2(legacy));
		await adapter.write(cursorPath, JSON.stringify({
			revision: 'v2-rev',
			changesPageToken: 'v2-cur',
			lastSyncAt: 1_700_000_001_000,
		}));
		store.clearCache();
		const upgraded = await store.load();
		expect(upgraded.changesPageToken).toBe('v2-cur');
		upgraded.base['0.md']!.localMtime = 7777;
		await store.commit(upgraded);
		expect((JSON.parse(await adapter.read(statePath)) as { version: number }).version).toBe(3);
		expect(await adapter.exists(cursorPath)).toBe(false);
		expect(await adapter.exists(walPath)).toBe(false);
	});

	it('performs zero disk writes on unchanged idle polls and persists only when cursor or selection changes', async () => {
		const { adapter } = createInMemoryEnv({}, []);
		const store = new SyncStore(adapter as never, '.obsidian', PLUGIN_ID);
		await store.save(sampleState(2));
		const statePath = store.getStateFilePath();
		const walPath = statePath.replace('local-state.json', 'local-state.wal');
		const cursorPath = statePath.replace('local-state.json', 'local-cursor.json');

		// Unchanged token & selection -> 0 reads, 0 writes
		adapter.read.mockClear();
		adapter.write.mockClear();
		adapter.append.mockClear();
		const s1 = await store.load();
		s1.lastSyncAt = Date.now();
		await store.saveCursor(s1);
		expect(adapter.read).not.toHaveBeenCalled();
		expect(adapter.write).not.toHaveBeenCalled();
		expect(adapter.append).not.toHaveBeenCalled();

		// Changed token (no active WAL) -> writes small local-cursor.json
		s1.changesPageToken = 'token-2';
		await store.saveCursor(s1);
		expect(adapter.write).toHaveBeenCalledTimes(1);
		expect(adapter.write.mock.calls[0]![0]).toBe(cursorPath);

		// Subsequent idle poll with same token-2 -> 0 writes
		adapter.write.mockClear();
		const s2 = await store.load();
		s2.lastSyncAt = Date.now() + 1000;
		await store.saveCursor(s2);
		expect(adapter.write).not.toHaveBeenCalled();

		// After WAL commit, changed token appends cursor to WAL (not stale local-cursor.json)
		s2.base['0.md']!.localMtime = 8888;
		s2.changesPageToken = 'token-3';
		await store.commit(s2);
		expect(await adapter.exists(walPath)).toBe(true);

		adapter.write.mockClear();
		adapter.append.mockClear();
		const s3 = await store.load();
		// Same token-3 -> 0 writes
		await store.saveCursor(s3);
		expect(adapter.write).not.toHaveBeenCalled();
		expect(adapter.append).not.toHaveBeenCalled();

		// Token advances to token-4 -> appends tiny cursor record to WAL
		s3.changesPageToken = 'token-4';
		await store.saveCursor(s3);
		expect(adapter.write).not.toHaveBeenCalled();
		expect(adapter.append).toHaveBeenCalledTimes(1);
		expect(adapter.append.mock.calls[0]![0]).toBe(walPath);

		const restarted = new SyncStore(adapter as never, '.obsidian', PLUGIN_ID);
		expect((await restarted.load()).changesPageToken).toBe('token-4');
	});

	it('preserves headRevisionId across compact v3 snapshots and WAL commits while keeping 1-file WAL under 300 bytes', async () => {
		const { adapter } = createInMemoryEnv({}, []);
		const store = new SyncStore(adapter as never, '.obsidian', PLUGIN_ID);
		const state = sampleState(3);
		state.remoteNodes['id-0']!.headRevisionId = '0BwwA4oUTeiV1TGRPeTVjaWRDY1E';
		delete state.remoteNodes['id-1']!.version;
		state.remoteNodes['id-1']!.headRevisionId = '0BwwA4oUTeiV1OnlyHeadRevId';
		// Unconverged node with headRevisionId
		state.remoteNodes['id-2']!.md5 = md5String('remote-diff');
		state.remoteNodes['id-2']!.headRevisionId = '0BwwA4oUTeiV1DivergedRevId';

		await store.save(state);
		const reloadedSnapshot = await new SyncStore(adapter as never, '.obsidian', PLUGIN_ID).load();
		expect(reloadedSnapshot).toEqual(state);

		// Commit a 1-file WAL update that updates headRevisionId and version
		const walPath = store.getStateFilePath().replace('local-state.json', 'local-state.wal');
		const next = await store.load();
		const newHash = md5String('edited');
		next.remoteNodes['id-0']!.md5 = newHash;
		next.remoteNodes['id-0']!.size = 6;
		next.remoteNodes['id-0']!.version = '2';
		next.remoteNodes['id-0']!.headRevisionId = '0BwwA4oUTeiV1NextRevisionId';
		next.base['0.md']!.md5 = newHash;
		next.base['0.md']!.localSize = 6;
		next.changesPageToken = 'token-2';
		await store.commit(next);

		const walBytes = new TextEncoder().encode(await adapter.read(walPath)).byteLength;
		expect(walBytes).toBeLessThan(300);

		const reloadedWal = await new SyncStore(adapter as never, '.obsidian', PLUGIN_ID).load();
		expect(reloadedWal).toEqual(next);
	});

	it('persists bootstrapSnapshot metadata across v3 snapshots and WAL records', async () => {
		const { adapter } = createInMemoryEnv({}, []);
		const store = new SyncStore(adapter as never, '.obsidian', PLUGIN_ID);
		const state = sampleState(2);
		state.bootstrapSnapshot = {
			fileId: 'snap-1',
			createdAt: 1_700_000_000_000,
			changesCount: 3,
			changesPageToken: 'token-1',
		};

		await store.save(state);
		const loaded = await new SyncStore(adapter as never, '.obsidian', PLUGIN_ID).load();
		expect(loaded.bootstrapSnapshot).toEqual(state.bootstrapSnapshot);

		// Update bootstrapSnapshot via WAL commit
		const walPath = store.getStateFilePath().replace('local-state.json', 'local-state.wal');
		const next = await store.load();
		next.bootstrapSnapshot = {
			fileId: 'snap-1',
			createdAt: 1_700_000_000_000,
			changesCount: 12,
			changesPageToken: 'token-2',
		};
		next.changesPageToken = 'token-2';
		await store.commit(next);
		expect(await adapter.exists(walPath)).toBe(true);

		const replayed = await new SyncStore(adapter as never, '.obsidian', PLUGIN_ID).load();
		expect(replayed.bootstrapSnapshot).toEqual(next.bootstrapSnapshot);

		// Clear bootstrapSnapshot via WAL commit
		const cleared = await store.load();
		delete cleared.bootstrapSnapshot;
		cleared.changesPageToken = 'token-3';
		await store.commit(cleared);
		const replayedClear = await new SyncStore(adapter as never, '.obsidian', PLUGIN_ID).load();
		expect(replayedClear.bootstrapSnapshot).toBeUndefined();
	});

	it('compacts a damaged WAL on saveCursor even when cursor and selection are unchanged', async () => {
		const { adapter } = createInMemoryEnv({}, []);
		const store = new SyncStore(adapter as never, '.obsidian', PLUGIN_ID);
		const walPath = store.getStateFilePath().replace('local-state.json', 'local-state.wal');
		const state = sampleState(3);
		await store.save(state);

		const next = await store.load();
		next.changesPageToken = 'token-2';
		await store.commit(next);
		expect(await adapter.exists(walPath)).toBe(true);

		// Simulate truncated WAL tail after crash
		await adapter.write(walPath, (await adapter.read(walPath)) + 'deadbeef\t{"r":"truncated');
		const reloadedStore = new SyncStore(adapter as never, '.obsidian', PLUGIN_ID);
		const recovered = await reloadedStore.load();
		expect(recovered.changesPageToken).toBe('token-2');

		// Idle poll calls saveCursor with identical cursor & selection -> must still compact damaged WAL
		await reloadedStore.saveCursor(recovered);
		expect(await adapter.exists(walPath)).toBe(false);
		const fresh = await new SyncStore(adapter as never, '.obsidian', PLUGIN_ID).load();
		expect(fresh.changesPageToken).toBe('token-2');
	});

	it('round-trips converged folder WAL records carrying optional headRevisionId symmetrically', async () => {
		const { adapter } = createInMemoryEnv({}, []);
		const store = new SyncStore(adapter as never, '.obsidian', PLUGIN_ID);
		const walPath = store.getStateFilePath().replace('local-state.json', 'local-state.wal');
		const state = sampleState(1);
		await store.save(state);

		const next = await store.load();
		next.remoteNodes['dir-with-rev'] = {
			id: 'dir-with-rev',
			name: 'DirRev',
			parentId: 'root-folder',
			type: 'folder',
			md5: '',
			modifiedTime: '2026-01-02T00:00:00.000Z',
			size: 0,
			trashed: false,
			version: '3',
			headRevisionId: 'folder-rev-1',
		};
		next.base['DirRev'] = {
			id: 'dir-with-rev',
			parentId: 'root-folder',
			type: 'folder',
			path: 'DirRev',
			localMtime: 0,
			localSize: 0,
			md5: '',
			remoteModifiedTime: '2026-01-02T00:00:00.000Z',
		};
		next.remoteNodes['dir-rev-only'] = {
			id: 'dir-rev-only',
			name: 'DirRevOnly',
			parentId: 'root-folder',
			type: 'folder',
			md5: '',
			modifiedTime: '2026-01-02T00:00:00.000Z',
			size: 0,
			trashed: false,
			headRevisionId: 'folder-rev-only',
		};
		next.base['DirRevOnly'] = {
			id: 'dir-rev-only',
			parentId: 'root-folder',
			type: 'folder',
			path: 'DirRevOnly',
			localMtime: 0,
			localSize: 0,
			md5: '',
			remoteModifiedTime: '2026-01-02T00:00:00.000Z',
		};
		next.changesPageToken = 'token-folder-rev';
		await store.commit(next);
		expect(await adapter.exists(walPath)).toBe(true);

		const replayed = await new SyncStore(adapter as never, '.obsidian', PLUGIN_ID).load();
		expect(replayed).toEqual(next);
	});
});


