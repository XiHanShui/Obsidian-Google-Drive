import { describe, expect, it, vi } from 'vitest';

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
		TFile,
		TFolder,
		Platform: { isDesktopApp: true },
		requestUrl: vi.fn(),
	};
});

import { createInMemoryEnv } from './vault';
import { DRIVE_FOLDER_MIME, type GoogleDriveClient } from '../src/drive/client';
import { SyncStore } from '../src/state/sync-store';
import { runSync } from '../src/sync/executor';
import { DEFAULT_SETTINGS, type RemoteNode, type SyncState } from '../src/types';
import { md5String } from '../src/utils/md5';

describe('runSync executor', () => {
	it('deletes both files and emptied folders locally when remote trashes a folder', async () => {
		const env = createInMemoryEnv(
			{ 'folder/sub/note.md': 'hello' },
			['folder', 'folder/sub'],
		);
		const store = new SyncStore(
			env.adapter as never,
			'.obsidian',
			'gdrive-vault-sync-xhs',
		);

		const initialState: SyncState = {
			version: 1,
			target: {accountId:'account',clientId:'',scope:'drive.file',vaultName:'TestVault',folderName:'TestVault'},
			rootFolderId: 'root-id',
			changesPageToken: 'tok-1',
			lastSyncAt: 1000,
			base: {
				folder: {
					id: 'dir-1',
					parentId: 'root-id',
					type: 'folder',
					path: 'folder',
					localMtime: 0,
					localSize: 0,
					md5: '',
					remoteModifiedTime: '2026-01-01T00:00:00Z',
				},
				'folder/sub': {
					id: 'dir-2',
					parentId: 'dir-1',
					type: 'folder',
					path: 'folder/sub',
					localMtime: 0,
					localSize: 0,
					md5: '',
					remoteModifiedTime: '2026-01-01T00:00:00Z',
				},
				'folder/sub/note.md': {
					id: 'file-1',
					parentId: 'dir-2',
					type: 'file',
					path: 'folder/sub/note.md',
					localMtime: 1000,
					localSize: 5,
					md5: md5String('hello'),
					remoteModifiedTime: '2026-01-01T00:00:00Z',
				},
			},
			remoteNodes: {
				'dir-1': {
					id: 'dir-1',
					name: 'folder',
					parentId: 'root-id',
					type: 'folder',
					md5: '',
					modifiedTime: '2026-01-01T00:00:00Z',
					size: 0,
					trashed: false,
				},
				'dir-2': {
					id: 'dir-2',
					name: 'sub',
					parentId: 'dir-1',
					type: 'folder',
					md5: '',
					modifiedTime: '2026-01-01T00:00:00Z',
					size: 0,
					trashed: false,
				},
				'file-1': {
					id: 'file-1',
					name: 'note.md',
					parentId: 'dir-2',
					type: 'file',
					md5: md5String('hello'),
					modifiedTime: '2026-01-01T00:00:00Z',
					size: 5,
					trashed: false,
				},
			},
		};
		await store.save(initialState);

		const drive = {
			getNode: async (id: string) => ({ ...initialState.remoteNodes[id], trashed: true }),
			requireUnchanged: vi.fn(async () => undefined),
			verifyFolderExists: vi.fn(async () => true),
			listChanges: vi.fn(async () => ({
				newStartPageToken: 'tok-2',
				changes: [
					{
						fileId: 'dir-1',
						file: {
							id: 'dir-1',
							name: 'folder',
							parents: ['root-id'],
							mimeType: DRIVE_FOLDER_MIME,
							trashed: true,
						},
					},
				],
			})),
		} as unknown as GoogleDriveClient;

		const result = await runSync({
			review: async () => 'sync',
			app: env.app as never,
			auth: { getAccountId: async () => 'account' },
			pluginId: 'gdrive-vault-sync-xhs',
			drive,
			store,
			settings: { ...DEFAULT_SETTINGS },
		});

		expect(result.status).toBe('ok');
		expect(env.files.has('folder/sub/note.md')).toBe(false);
		expect(env.folders.has('folder/sub')).toBe(false);
		expect(env.folders.has('folder')).toBe(false);

		const saved = await store.load();
		expect(saved.changesPageToken).toBe('tok-2');
		expect(saved.base).toEqual({});
	});

	it('cancels sync when bulk deletion guard rejects', async () => {
		const env = createInMemoryEnv(
			{ 'a.md': '1', 'b.md': '2' },
			[],
		);
		const store = new SyncStore(
			env.adapter as never,
			'.obsidian',
			'gdrive-vault-sync-xhs',
		);
		await store.save({
			version: 1,
			target: {accountId:'account',clientId:'',scope:'drive.file',vaultName:'TestVault',folderName:'TestVault'},
			rootFolderId: 'root-id',
			changesPageToken: 'tok-1',
			lastSyncAt: 1000,
			base: {
				'a.md': {
					id: 'f1',
					parentId: 'root-id',
					type: 'file',
					path: 'a.md',
					localMtime: 1000,
					localSize: 1,
					md5: md5String('1'),
					remoteModifiedTime: '2026-01-01T00:00:00Z',
				},
				'b.md': {
					id: 'f2',
					parentId: 'root-id',
					type: 'file',
					path: 'b.md',
					localMtime: 1000,
					localSize: 1,
					md5: md5String('2'),
					remoteModifiedTime: '2026-01-01T00:00:00Z',
				},
			},
			remoteNodes: {},
		});

		const drive = {
			requireUnchanged: vi.fn(async () => undefined),
			verifyFolderExists: vi.fn(async () => true),
			listChanges: vi.fn(async () => ({
				newStartPageToken: 'tok-2',
				changes: ['f1', 'f2'].map(id => ({ fileId: id, file: { id, name: id, mimeType: 'text/plain', trashed: true } })),
			})),
		} as unknown as GoogleDriveClient;

		const confirmMassDelete = vi.fn(async () => false as const);
		const result = await runSync({
			app: env.app as never,
			auth: { getAccountId: async () => 'account' },
			pluginId: 'gdrive-vault-sync-xhs',
			drive,
			store,
			settings: { ...DEFAULT_SETTINGS, massDeleteThreshold: 2 },
			review: confirmMassDelete,
		});

		expect(result.status).toBe('cancelled');
		expect(confirmMassDelete).toHaveBeenCalledOnce();
		expect(env.files.has('a.md')).toBe(true);
		expect(env.files.has('b.md')).toBe(true);
		expect((await store.load()).changesPageToken).toBe('tok-1');
	});

	it('keeps previous changesPageToken when a download fails (safe retry)', async () => {
		const env = createInMemoryEnv({}, []);
		const store = new SyncStore(
			env.adapter as never,
			'.obsidian',
			'gdrive-vault-sync-xhs',
		);
		await store.save({
			version: 1,
			target: {accountId:'account',clientId:'',scope:'drive.file',vaultName:'TestVault',folderName:'TestVault'},
			rootFolderId: 'root-id',
			changesPageToken: 'tok-1',
			lastSyncAt: 1000,
			base: {},
			remoteNodes: {},
		});

		const drive = {
			requireUnchanged: vi.fn(async () => undefined),
			verifyFolderExists: vi.fn(async () => true),
			listChanges: vi.fn(async () => ({
				newStartPageToken: 'tok-2',
				changes: [
					{
						fileId: 'f-new',
						file: {
							id: 'f-new',
							name: 'new.md',
							parents: ['root-id'],
							mimeType: 'text/markdown',
							md5Checksum: md5String('remote'),
							size: '6',
							modifiedTime: '2026-01-02T00:00:00Z',
							trashed: false,
						},
					},
				],
			})),
			downloadFile: vi.fn(async () => {
				throw new Error('temporary network drop');
			}),
		} as unknown as GoogleDriveClient;

		const result = await runSync({
			app: env.app as never,
			auth: { getAccountId: async () => 'account' },
			pluginId: 'gdrive-vault-sync-xhs',
			drive,
			store,
			settings: { ...DEFAULT_SETTINGS },
		});

		expect(result.status).toBe('partial');
		expect(result.errors).toHaveLength(1);
		expect((await store.load()).changesPageToken).toBe('tok-1');
	});

	it('collapses local folder deletion into a single Drive trashFile call and cleans state', async () => {
		const env = createInMemoryEnv({}, []);
		const store = new SyncStore(
			env.adapter as never,
			'.obsidian',
			'gdrive-vault-sync-xhs',
		);
		await store.save({
			version: 1,
			target: {accountId:'account',clientId:'',scope:'drive.file',vaultName:'TestVault',folderName:'TestVault'},
			rootFolderId: 'root-id',
			changesPageToken: 'tok-1',
			lastSyncAt: 1000,
			base: {
				folder: {
					id: 'dir-1',
					parentId: 'root-id',
					type: 'folder',
					path: 'folder',
					localMtime: 0,
					localSize: 0,
					md5: '',
					remoteModifiedTime: '2026-01-01T00:00:00Z',
				},
				'folder/a.md': {
					id: 'f-1',
					parentId: 'dir-1',
					type: 'file',
					path: 'folder/a.md',
					localMtime: 1000,
					localSize: 3,
					md5: md5String('aaa'),
					remoteModifiedTime: '2026-01-01T00:00:00Z',
				},
				'folder/b.md': {
					id: 'f-2',
					parentId: 'dir-1',
					type: 'file',
					path: 'folder/b.md',
					localMtime: 1000,
					localSize: 3,
					md5: md5String('bbb'),
					remoteModifiedTime: '2026-01-01T00:00:00Z',
				},
			},
			remoteNodes: {
				'dir-1': {
					id: 'dir-1',
					name: 'folder',
					parentId: 'root-id',
					type: 'folder',
					md5: '',
					modifiedTime: '2026-01-01T00:00:00Z',
					size: 0,
					trashed: false,
				},
				'f-1': {
					id: 'f-1',
					name: 'a.md',
					parentId: 'dir-1',
					type: 'file',
					md5: md5String('aaa'),
					modifiedTime: '2026-01-01T00:00:00Z',
					size: 3,
					trashed: false,
				},
				'f-2': {
					id: 'f-2',
					name: 'b.md',
					parentId: 'dir-1',
					type: 'file',
					md5: md5String('bbb'),
					modifiedTime: '2026-01-01T00:00:00Z',
					size: 3,
					trashed: false,
				},
			},
		});

		const trashFile = vi.fn(async () => undefined);
		const drive = {
			requireUnchanged: vi.fn(async () => undefined),
			verifyFolderExists: vi.fn(async () => true),
			listChanges: vi.fn(async () => ({
				newStartPageToken: 'tok-2',
				changes: [],
			})),
			listSubtree: vi.fn(async () => {
				const nodes = (await store.load()).remoteNodes;
				delete nodes['dir-1'];
				return nodes;
			}),
			trashFile,
		} as unknown as GoogleDriveClient;

		const result = await runSync({
			review: async () => 'sync',
			app: env.app as never,
			auth: { getAccountId: async () => 'account' },
			pluginId: 'gdrive-vault-sync-xhs',
			drive,
			store,
			settings: { ...DEFAULT_SETTINGS },
		});

		expect(result.status).toBe('ok');
		expect(trashFile).toHaveBeenCalledTimes(1);
		expect(trashFile).toHaveBeenCalledWith('dir-1');
		const saved = await store.load();
		expect(saved.base).toEqual({});
		expect(saved.remoteNodes).toEqual({});
		expect(saved.changesPageToken).toBe('tok-2');
	});

	it('preserves both versions on true conflict by writing a conflict copy and updating origin', async () => {
		const env = createInMemoryEnv({ 'note.md': 'local-edit' }, []);
		const store = new SyncStore(
			env.adapter as never,
			'.obsidian',
			'gdrive-vault-sync-xhs',
		);
		await store.save({
			version: 1,
			target: {accountId:'account',clientId:'',scope:'drive.file',vaultName:'TestVault',folderName:'TestVault'},
			rootFolderId: 'root-id',
			changesPageToken: 'tok-1',
			lastSyncAt: 1000,
			base: {
				'note.md': {
					id: 'file-1',
					parentId: 'root-id',
					type: 'file',
					path: 'note.md',
					localMtime: 900,
					localSize: 4,
					md5: md5String('base'),
					remoteModifiedTime: '2026-01-01T00:00:00Z',
				},
			},
			remoteNodes: {
				'file-1': {
					id: 'file-1',
					name: 'note.md',
					parentId: 'root-id',
					type: 'file',
					md5: md5String('base'),
					modifiedTime: '2026-01-01T00:00:00Z',
					size: 4,
					trashed: false,
				},
			},
		});

		const remoteBuf = new TextEncoder().encode('remote-edit').buffer;
		let copy: RemoteNode | undefined;
		const drive = {
			requireUnchanged: vi.fn(async () => undefined),
			verifyFolderExists: vi.fn(async () => true),
			listChanges: vi.fn(async () => ({
				newStartPageToken: 'tok-2',
				changes: [
					{
						fileId: 'file-1',
						file: {
							id: 'file-1',
							name: 'note.md',
							parents: ['root-id'],
							mimeType: 'text/markdown',
							md5Checksum: md5String('remote-edit'),
							size: '11',
							modifiedTime: '2026-01-02T00:00:00Z',
							trashed: false,
						},
					},
				],
			})),
			downloadFile: vi.fn(async () => remoteBuf),
			listChildren: vi.fn(async () => copy ? [copy] : []),
			uploadFile: vi.fn(async (name: string) => (copy = {
				id: 'conflict-id',
				name,
				parentId: 'root-id',
				type: 'file' as const,
				md5: md5String('remote-edit'),
				modifiedTime: '2026-01-02T00:00:01Z',
				size: 11,
				trashed: false,
			})),
			updateFile: vi.fn(async () => ({
				id: 'file-1',
				name: 'note.md',
				parentId: 'root-id',
				type: 'file' as const,
				md5: md5String('local-edit'),
				modifiedTime: '2026-01-02T00:00:02Z',
				size: 10,
				trashed: false,
			})),
		} as unknown as GoogleDriveClient;

		const result = await runSync({
			app: env.app as never,
			auth: { getAccountId: async () => 'account' },
			pluginId: 'gdrive-vault-sync-xhs',
			drive,
			store,
			settings: { ...DEFAULT_SETTINGS, deviceName: 'mac' },
		});

		expect(result.status).toBe('ok');
		expect(result.conflicts).toHaveLength(1);
		const conflictPath = result.conflicts[0] as string;
		expect(conflictPath).toContain('note (conflict mac ');
		expect(
			new TextDecoder().decode(env.files.get('note.md')?.content),
		).toBe('local-edit');
		expect(
			new TextDecoder().decode(env.files.get(conflictPath)?.content),
		).toBe('remote-edit');
	});

	it('batches level-grouped remoteCreateFolder and skips orphaned children on partial failure (#43)', async () => {
		const folders = [
			...Array.from({ length: 30 }, (_, i) => `top-${String(i).padStart(2, '0')}`),
			'top-00/child-a',
			'top-01/child-b',
			'top-02/child-c',
		];
		const env = createInMemoryEnv({}, folders);
		const store = new SyncStore(env.adapter as never, '.obsidian', 'gdrive-vault-sync-xhs');
		await store.save({
			version: 1,
			target: { accountId: 'account', clientId: '', scope: 'drive.file', vaultName: 'TestVault', folderName: 'TestVault' },
			rootFolderId: 'root-id',
			changesPageToken: 'tok-1',
			lastSyncAt: 1000,
			base: {},
			remoteNodes: {},
		});

		const batchSizes: number[] = [];
		let seq = 0;
		const batchCreateFolders = vi.fn(async (items: readonly { name: string; parentId: string }[]) => {
			batchSizes.push(items.length);
			return items.map((item) => {
				if (item.name === 'top-01') {
					return { ok: false, status: 403, error: new Error('Forbidden') };
				}
				const id = `dir-${++seq}`;
				return {
					ok: true,
					status: 200,
					node: {
						id,
						name: item.name,
						parentId: item.parentId,
						type: 'folder' as const,
						md5: '',
						modifiedTime: '2026-01-01T00:00:00Z',
						size: 0,
						trashed: false,
					},
				};
			});
		});

		const drive = {
			requireUnchanged: vi.fn(async () => undefined),
			verifyFolderExists: vi.fn(async () => true),
			listChanges: vi.fn(async () => ({ newStartPageToken: 'tok-2', changes: [] })),
			createFolder: vi.fn(),
			batchCreateFolders,
		} as unknown as GoogleDriveClient;

		const result = await runSync({
			app: env.app as never,
			auth: { getAccountId: async () => 'account' },
			pluginId: 'gdrive-vault-sync-xhs',
			drive,
			store,
			settings: { ...DEFAULT_SETTINGS },
		});

		// Depth 1: 30 folders in 1 batch; Depth 2: 2 folders (top-01/child-b skipped because parent failed) in 1 batch
		expect(batchSizes).toEqual([30, 2]);
		expect(drive.createFolder).not.toHaveBeenCalled();
		expect(result.status).toBe('partial');
		expect(result.folderCreates).toBe(31);
		expect(result.errors.sort()).toEqual(['top-01', 'top-01/child-b']);
	});

	it('batches 20 remoteMove operations via batchGetNodes + batchMoveOrRename while aborting changed items (#43)', async () => {
		const initialFiles: Record<string, string> = {};
		const base: SyncState['base'] = {};
		const remoteNodes: SyncState['remoteNodes'] = {};
		for (let i = 0; i < 20; i++) {
			const oldPath = `old-${i}.md`;
			const newPath = `new-${i}.md`;
			const content = `unique-content-${i}`;
			const md5 = md5String(content);
			initialFiles[newPath] = content;
			base[oldPath] = {
				id: `file-${i}`,
				parentId: 'root-id',
				type: 'file',
				path: oldPath,
				localMtime: 1000,
				localSize: content.length,
				md5,
				remoteModifiedTime: '2026-01-01T00:00:00Z',
			};
			remoteNodes[`file-${i}`] = {
				id: `file-${i}`,
				name: oldPath,
				parentId: 'root-id',
				type: 'file',
				md5,
				modifiedTime: '2026-01-01T00:00:00Z',
				size: content.length,
				trashed: false,
			};
		}

		const env = createInMemoryEnv(initialFiles, []);
		const store = new SyncStore(env.adapter as never, '.obsidian', 'gdrive-vault-sync-xhs');
		await store.save({
			version: 1,
			target: { accountId: 'account', clientId: '', scope: 'drive.file', vaultName: 'TestVault', folderName: 'TestVault' },
			rootFolderId: 'root-id',
			changesPageToken: 'tok-1',
			lastSyncAt: 1000,
			base,
			remoteNodes,
		});

		const batchGetNodes = vi.fn(async (ids: readonly string[]) =>
			ids.map((id) => ({
				ok: true,
				status: 200,
				// Simulate file-5 changing concurrently on Drive before move
				node:
					id === 'file-5'
						? { ...remoteNodes[id]!, md5: md5String('changed-remotely') }
						: { ...remoteNodes[id]! },
			})),
		);
		const batchMoveOrRename = vi.fn(
			async (items: readonly { fileId: string; name?: string; addParentId?: string }[]) =>
				items.map((item) => ({
					ok: true,
					status: 200,
					node: {
						...remoteNodes[item.fileId]!,
						name: item.name ?? remoteNodes[item.fileId]!.name,
						parentId: item.addParentId ?? remoteNodes[item.fileId]!.parentId,
					},
				})),
		);

		const drive = {
			requireUnchanged: vi.fn(async () => undefined),
			verifyFolderExists: vi.fn(async () => true),
			listChanges: vi.fn(async () => ({ newStartPageToken: 'tok-2', changes: [] })),
			moveOrRename: vi.fn(),
			batchGetNodes,
			batchMoveOrRename,
		} as unknown as GoogleDriveClient;

		const result = await runSync({
			app: env.app as never,
			auth: { getAccountId: async () => 'account' },
			pluginId: 'gdrive-vault-sync-xhs',
			drive,
			store,
			settings: { ...DEFAULT_SETTINGS },
		});

		expect(batchGetNodes).toHaveBeenCalledTimes(1);
		expect(batchGetNodes.mock.calls[0]?.[0]).toHaveLength(20);
		expect(batchMoveOrRename).toHaveBeenCalledTimes(1);
		expect(batchMoveOrRename.mock.calls[0]?.[0]).toHaveLength(19);
		expect(drive.moveOrRename).not.toHaveBeenCalled();
		expect(result.moves).toBe(19);
		expect(result.errors).toEqual(['new-5.md']);
	});

	it('batches multiple remoteTrash file deletions while preserving requireUnchanged and partial error reporting (#43)', async () => {
		const base: SyncState['base'] = {};
		const remoteNodes: SyncState['remoteNodes'] = {};
		for (let i = 0; i < 4; i++) {
			const path = `del-${i}.md`;
			const md5 = md5String(`body-${i}`);
			base[path] = {
				id: `d-${i}`,
				parentId: 'root-id',
				type: 'file',
				path,
				localMtime: 1000,
				localSize: 6,
				md5,
				remoteModifiedTime: '2026-01-01T00:00:00Z',
			};
			remoteNodes[`d-${i}`] = {
				id: `d-${i}`,
				name: path,
				parentId: 'root-id',
				type: 'file',
				md5,
				modifiedTime: '2026-01-01T00:00:00Z',
				size: 6,
				trashed: false,
			};
		}

		const env = createInMemoryEnv({}, []);
		const store = new SyncStore(env.adapter as never, '.obsidian', 'gdrive-vault-sync-xhs');
		await store.save({
			version: 1,
			target: { accountId: 'account', clientId: '', scope: 'drive.file', vaultName: 'TestVault', folderName: 'TestVault' },
			rootFolderId: 'root-id',
			changesPageToken: 'tok-1',
			lastSyncAt: 1000,
			base,
			remoteNodes,
		});

		const batchGetNodes = vi.fn(async (ids: readonly string[]) =>
			ids.map((id) => ({ ok: true, status: 200, node: { ...remoteNodes[id]! } })),
		);
		const batchTrashFiles = vi.fn(async (ids: readonly string[]) =>
			ids.map((id) =>
				id === 'd-2'
					? { ok: false, status: 404, error: new Error('Not found') }
					: { ok: true, status: 200 },
			),
		);

		const drive = {
			requireUnchanged: vi.fn(async () => undefined),
			verifyFolderExists: vi.fn(async () => true),
			listChanges: vi.fn(async () => ({ newStartPageToken: 'tok-2', changes: [] })),
			trashFile: vi.fn(),
			batchGetNodes,
			batchTrashFiles,
		} as unknown as GoogleDriveClient;

		const result = await runSync({
			review: async () => 'sync',
			app: env.app as never,
			auth: { getAccountId: async () => 'account' },
			pluginId: 'gdrive-vault-sync-xhs',
			drive,
			store,
			settings: { ...DEFAULT_SETTINGS, massDeleteThreshold: 0 },
		});

		expect(batchGetNodes).toHaveBeenCalledTimes(1);
		expect(batchTrashFiles).toHaveBeenCalledTimes(1);
		expect(drive.trashFile).not.toHaveBeenCalled();
		expect(result.deletes).toBe(3);
		expect(result.errors).toEqual(['del-2.md']);
		const saved = await store.load();
		expect(Object.keys(saved.base)).toEqual(['del-2.md']);
	});
});
