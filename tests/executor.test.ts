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
import { DRIVE_FOLDER_MIME, type DriveRevision, type GoogleDriveClient } from '../src/drive/client';
import { SyncStore } from '../src/state/sync-store';
import { runSync } from '../src/sync/executor';
import { DEFAULT_SETTINGS, type RemoteNode, type SyncState } from '../src/types';
import { failureSummary } from '../src/ui/receipt';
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
		const order: string[] = [];
		let releaseDownload!: () => void;
		const downloadGate = new Promise<void>((resolve) => {
			releaseDownload = resolve;
		});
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
							version: '2',
						},
					},
				],
			})),
			downloadFile: vi.fn(async () => {
				order.push('download-start');
				await downloadGate;
				return remoteBuf;
			}),
			listChildren: vi.fn(async () => []),
			copyFile: vi.fn(async (_id: string, name: string, parentId: string) => {
				order.push('copy-start');
				releaseDownload();
				return {
					id: 'conflict-id',
					name,
					parentId,
					type: 'file' as const,
					md5: md5String('remote-edit'),
					modifiedTime: '2026-01-02T00:00:01Z',
					size: 11,
					trashed: false,
					version: '1',
				};
			}),
			uploadFile: vi.fn(async () => {
				throw new Error('uploadFile should not be called for conflict copy');
			}),
			updateFile: vi.fn(async () => ({
				id: 'file-1',
				name: 'note.md',
				parentId: 'root-id',
				type: 'file' as const,
				md5: md5String('local-edit'),
				modifiedTime: '2026-01-02T00:00:02Z',
				size: 10,
				trashed: false,
				version: '3',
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
		expect(order).toEqual(['download-start', 'copy-start']);
		expect(drive.copyFile).toHaveBeenCalledExactlyOnceWith('file-1', conflictPath, 'root-id');
		expect(drive.uploadFile).not.toHaveBeenCalled();
		expect(drive.listChildren).not.toHaveBeenCalled();
		expect(drive.requireUnchanged).not.toHaveBeenCalled();
		expect(drive.verifyFolderExists).not.toHaveBeenCalled();
		expect(
			new TextDecoder().decode(env.files.get('note.md')?.content),
		).toBe('local-edit');
		expect(
			new TextDecoder().decode(env.files.get(conflictPath)?.content),
		).toBe('remote-edit');
	});

	it('uses optimistic PATCH without pre-write GET or requireRoot for single and batch existing-note edits', async () => {
		const env = createInMemoryEnv(
			{ 'a.md': 'local-a', 'b.md': 'local-b', 'c.md': 'local-c' },
			[],
		);
		const store = new SyncStore(env.adapter as never, '.obsidian', 'gdrive-vault-sync-xhs');
		const baseHash = md5String('base');
		const makeBase = (id: string, path: string) => ({
			id,
			parentId: 'root-id',
			type: 'file' as const,
			path,
			localMtime: 900,
			localSize: 4,
			md5: baseHash,
			remoteModifiedTime: '2026-01-01T00:00:00Z',
		});
		const makeNode = (id: string, name: string): RemoteNode => ({
			id,
			name,
			parentId: 'root-id',
			type: 'file',
			md5: baseHash,
			modifiedTime: '2026-01-01T00:00:00Z',
			size: 4,
			trashed: false,
			version: '1',
			headRevisionId: `rev-${id}-1`,
		});
		await store.save({
			version: 1,
			target: { accountId: 'account', clientId: '', scope: 'drive.file', vaultName: 'TestVault', folderName: 'TestVault' },
			rootFolderId: 'root-id',
			changesPageToken: 'tok-1',
			lastSyncAt: 1000,
			base: {
				'a.md': makeBase('f-a', 'a.md'),
				'b.md': makeBase('f-b', 'b.md'),
				'c.md': makeBase('f-c', 'c.md'),
			},
			remoteNodes: {
				'f-a': makeNode('f-a', 'a.md'),
				'f-b': makeNode('f-b', 'b.md'),
				'f-c': makeNode('f-c', 'c.md'),
			},
		});

		const drive = {
			requireUnchanged: vi.fn(async () => undefined),
			verifyFolderExists: vi.fn(async () => ({ name: 'TestVault' })),
			listChanges: vi.fn(async () => ({ newStartPageToken: 'tok-2', changes: [] })),
			listRevisions: vi.fn(async () => ({ revisions: [] })),
			updateFile: vi.fn(async (id: string, content: ArrayBuffer) => {
				const text = new TextDecoder().decode(content);
				return {
					id,
					name: id === 'f-a' ? 'a.md' : id === 'f-b' ? 'b.md' : 'c.md',
					parentId: 'root-id',
					type: 'file' as const,
					md5: md5String(text),
					modifiedTime: '2026-01-02T00:00:00Z',
					size: content.byteLength,
					trashed: false,
					version: '2',
					headRevisionId: `rev-${id}-2`,
				};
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

		expect(result.status).toBe('ok');
		expect(result.uploads).toBe(3);
		expect(result.conflicts).toEqual([]);
		expect(drive.listChanges).toHaveBeenCalledTimes(1);
		expect(drive.updateFile).toHaveBeenCalledTimes(3);
		expect(drive.requireUnchanged).not.toHaveBeenCalled();
		expect(drive.verifyFolderExists).not.toHaveBeenCalled();
		expect(drive.listRevisions).not.toHaveBeenCalled();
		const saved = await store.load();
		expect(saved.changesPageToken).toBe('tok-2');
		expect(saved.remoteNodes['f-a']?.headRevisionId).toBe('rev-f-a-2');
	});

	it('retains explicit pre-write Drive checks for configuration file updates', async () => {
		const env = createInMemoryEnv({ '.obsidian/bookmarks.json': '{"v":2}' }, ['.obsidian']);
		const store = new SyncStore(env.adapter as never, '.obsidian', 'gdrive-vault-sync-xhs');
		const baseHash = md5String('{"v":1}');
		await store.save({
			version: 1,
			target: { accountId: 'account', clientId: '', scope: 'drive.file', vaultName: 'TestVault', folderName: 'TestVault' },
			rootFolderId: 'root-id',
			changesPageToken: 'tok-1',
			lastSyncAt: 1000,
			base: {
				'.obsidian': {
					id: 'cfg-dir',
					parentId: 'root-id',
					type: 'folder',
					path: '.obsidian',
					localMtime: 0,
					localSize: 0,
					md5: '',
					remoteModifiedTime: '2026-01-01T00:00:00Z',
				},
				'.obsidian/bookmarks.json': {
					id: 'cfg-file',
					parentId: 'cfg-dir',
					type: 'file',
					path: '.obsidian/bookmarks.json',
					localMtime: 900,
					localSize: 7,
					md5: baseHash,
					remoteModifiedTime: '2026-01-01T00:00:00Z',
				},
			},
			remoteNodes: {
				'cfg-dir': {
					id: 'cfg-dir',
					name: '.obsidian',
					parentId: 'root-id',
					type: 'folder',
					md5: '',
					modifiedTime: '2026-01-01T00:00:00Z',
					size: 0,
					trashed: false,
				},
				'cfg-file': {
					id: 'cfg-file',
					name: 'bookmarks.json',
					parentId: 'cfg-dir',
					type: 'file',
					md5: baseHash,
					modifiedTime: '2026-01-01T00:00:00Z',
					size: 7,
					trashed: false,
					version: '1',
					headRevisionId: 'rev-cfg-1',
				},
			},
		});

		const drive = {
			requireUnchanged: vi.fn(async () => undefined),
			verifyFolderExists: vi.fn(async () => ({ name: 'TestVault' })),
			listChanges: vi.fn(async () => ({ newStartPageToken: 'tok-2', changes: [] })),
			updateFile: vi.fn(async () => ({
				id: 'cfg-file',
				name: 'bookmarks.json',
				parentId: 'cfg-dir',
				type: 'file' as const,
				md5: md5String('{"v":2}'),
				modifiedTime: '2026-01-02T00:00:00Z',
				size: 7,
				trashed: false,
				version: '2',
				headRevisionId: 'rev-cfg-2',
			})),
		} as unknown as GoogleDriveClient;

		const result = await runSync({
			app: env.app as never,
			auth: { getAccountId: async () => 'account' },
			pluginId: 'gdrive-vault-sync-xhs',
			drive,
			store,
			settings: { ...DEFAULT_SETTINGS, syncConfigDir: true },
		});

		expect(result.status).toBe('ok');
		expect(result.uploads).toBe(1);
		expect(drive.verifyFolderExists).toHaveBeenCalledTimes(1);
		expect(drive.requireUnchanged).toHaveBeenCalledTimes(1);
	});

	it('treats async Drive version drift without an unseen revision as benign even when our upload has a backdated mtime', async () => {
		const env = createInMemoryEnv({ 'note.md': 'local-edit' }, []);
		const store = new SyncStore(env.adapter as never, '.obsidian', 'gdrive-vault-sync-xhs');
		const baseHash = md5String('base');
		const localHash = md5String('local-edit');
		await store.save({
			version: 1,
			target: { accountId: 'account', clientId: '', scope: 'drive.file', vaultName: 'TestVault', folderName: 'TestVault' },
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
					md5: baseHash,
					remoteModifiedTime: '2026-01-01T10:00:00Z',
				},
			},
			remoteNodes: {
				'file-1': {
					id: 'file-1',
					name: 'note.md',
					parentId: 'root-id',
					type: 'file',
					md5: baseHash,
					modifiedTime: '2026-01-01T10:00:00Z',
					size: 4,
					trashed: false,
					version: '2',
					headRevisionId: 'rev-1',
				},
			},
		});

		const downloadRevision = vi.fn();
		const uploadFile = vi.fn();
		const drive = {
			requireUnchanged: vi.fn(async () => undefined),
			verifyFolderExists: vi.fn(async () => ({ name: 'TestVault' })),
			listChanges: vi.fn(async () => ({ newStartPageToken: 'tok-2', changes: [] })),
			updateFile: vi.fn(async () => ({
				id: 'file-1',
				name: 'note.md',
				parentId: 'root-id',
				type: 'file' as const,
				md5: localHash,
				// Backdated mtime so Drive sorts our upload BEFORE rev-1 in revisions.list
				modifiedTime: '2026-01-01T09:50:00Z',
				size: 10,
				trashed: false,
				version: '4',
				headRevisionId: 'rev-2',
			})),
			listRevisions: vi.fn(async () => ({
				revisions: [
					{ id: 'rev-0', modifiedTime: '2025-12-31T08:00:00Z', md5Checksum: md5String('ancient'), size: '7' },
					{ id: 'rev-2', modifiedTime: '2026-01-01T09:50:00Z', md5Checksum: localHash, size: '10' },
					{ id: 'rev-1', modifiedTime: '2026-01-01T10:00:00Z', md5Checksum: baseHash, size: '4' },
				] satisfies DriveRevision[],
			})),
			downloadRevision,
			uploadFile,
		} as unknown as GoogleDriveClient;

		const result = await runSync({
			app: env.app as never,
			auth: { getAccountId: async () => 'account' },
			pluginId: 'gdrive-vault-sync-xhs',
			drive,
			store,
			settings: { ...DEFAULT_SETTINGS },
		});

		expect(result.status).toBe('ok');
		expect(result.uploads).toBe(1);
		expect(result.conflicts).toEqual([]);
		expect(result.errors).toEqual([]);
		expect(drive.listRevisions).toHaveBeenCalledWith('file-1', undefined, 1000);
		expect(downloadRevision).not.toHaveBeenCalled();
		expect(uploadFile).not.toHaveBeenCalled();
		expect([...env.files.keys()].filter((p) => !p.startsWith('.obsidian/'))).toEqual(['note.md']);
		const saved = await store.load();
		expect(saved.changesPageToken).toBe('tok-2');
		expect(saved.remoteNodes['file-1']?.version).toBe('4');
		expect(saved.remoteNodes['file-1']?.headRevisionId).toBe('rev-2');
	});

	it('passes monotonic modifiedTime to updateFile and rescues a backdated concurrent edit on v1 files', async () => {
		const env = createInMemoryEnv({ 'note.md': 'local-edit' }, []);
		// Force local mtime earlier than remote modifiedTime to simulate clock skew
		env.files.get('note.md')!.mtime = Date.parse('2026-01-01T09:00:00Z');
		const store = new SyncStore(env.adapter as never, '.obsidian', 'gdrive-vault-sync-xhs');
		const baseHash = md5String('base');
		const concurrentText = 'device-b-backdated-edit';
		const concurrentHash = md5String(concurrentText);
		const localHash = md5String('local-edit');
		const expectedRemoteMs = Date.parse('2026-01-01T10:00:00.000Z');
		await store.save({
			version: 1,
			target: { accountId: 'account', clientId: '', scope: 'drive.file', vaultName: 'TestVault', folderName: 'TestVault' },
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
					md5: baseHash,
					remoteModifiedTime: '2026-01-01T10:00:00.000Z',
				},
			},
			remoteNodes: {
				'file-1': {
					id: 'file-1',
					name: 'note.md',
					parentId: 'root-id',
					type: 'file',
					md5: baseHash,
					modifiedTime: '2026-01-01T10:00:00.000Z',
					size: 4,
					trashed: false,
					version: '1',
					headRevisionId: 'rev-1',
				},
			},
		});

		const drive = {
			requireUnchanged: vi.fn(async () => undefined),
			verifyFolderExists: vi.fn(async () => ({ name: 'TestVault' })),
			listChanges: vi.fn(async () => ({ newStartPageToken: 'tok-2', changes: [] })),
			listChildren: vi.fn(async () => []),
			updateFile: vi.fn(async (_id: string, _content: ArrayBuffer, _mime: string, modifiedTimeMs?: number) => ({
				id: 'file-1',
				name: 'note.md',
				parentId: 'root-id',
				type: 'file' as const,
				md5: localHash,
				modifiedTime: new Date(modifiedTimeMs ?? expectedRemoteMs + 1).toISOString(),
				size: 10,
				trashed: false,
				version: '3',
				headRevisionId: 'rev-3',
			})),
			// Device B's concurrent edit (rev-2) had an earlier modifiedTime than rev-1, so Drive sorts it BEFORE rev-1
			listRevisions: vi.fn(async () => ({
				revisions: [
					{ id: 'rev-2', modifiedTime: '2026-01-01T09:55:00.000Z', md5Checksum: concurrentHash, size: String(concurrentText.length) },
					{ id: 'rev-1', modifiedTime: '2026-01-01T10:00:00.000Z', md5Checksum: baseHash, size: '4' },
					{ id: 'rev-3', modifiedTime: '2026-01-01T10:00:00.001Z', md5Checksum: localHash, size: '10' },
				] satisfies DriveRevision[],
			})),
			downloadRevision: vi.fn(async (_id: string, revId: string) => {
				expect(revId).toBe('rev-2');
				return new TextEncoder().encode(concurrentText).buffer;
			}),
			uploadFile: vi.fn(async (name: string, parentId: string, content: ArrayBuffer) => ({
				id: 'copy-backdated',
				name,
				parentId,
				type: 'file' as const,
				md5: md5String(new TextDecoder().decode(content)),
				modifiedTime: '2026-01-01T10:05:00.000Z',
				size: content.byteLength,
				trashed: false,
				version: '1',
				headRevisionId: 'rev-copy-1',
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
		expect(drive.updateFile).toHaveBeenCalledWith(
			'file-1',
			expect.any(ArrayBuffer),
			'text/markdown',
			expectedRemoteMs + 1,
		);
		expect(result.conflicts).toHaveLength(1);
		expect(drive.downloadRevision).toHaveBeenCalledExactlyOnceWith('file-1', 'rev-2');
		expect(new TextDecoder().decode(env.files.get(result.conflicts[0]!)?.content)).toBe(concurrentText);
	});

	it('falls back to requireUnchanged when expected remote node lacks a numeric version', async () => {
		const env = createInMemoryEnv({ 'note.md': 'local-edit' }, []);
		const store = new SyncStore(env.adapter as never, '.obsidian', 'gdrive-vault-sync-xhs');
		const baseHash = md5String('base');
		await store.save({
			version: 1,
			target: { accountId: 'account', clientId: '', scope: 'drive.file', vaultName: 'TestVault', folderName: 'TestVault' },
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
					md5: baseHash,
					remoteModifiedTime: '2026-01-01T10:00:00.000Z',
				},
			},
			remoteNodes: {
				'file-1': {
					id: 'file-1',
					name: 'note.md',
					parentId: 'root-id',
					type: 'file',
					md5: baseHash,
					modifiedTime: '2026-01-01T10:00:00.000Z',
					size: 4,
					trashed: false,
					// Legacy v1/v2 node without version
				},
			},
		});

		const drive = {
			requireUnchanged: vi.fn(async () => undefined),
			verifyFolderExists: vi.fn(async () => ({ name: 'TestVault' })),
			listChanges: vi.fn(async () => ({ newStartPageToken: 'tok-2', changes: [] })),
			updateFile: vi.fn(async () => ({
				id: 'file-1',
				name: 'note.md',
				parentId: 'root-id',
				type: 'file' as const,
				md5: md5String('local-edit'),
				modifiedTime: '2026-01-01T10:01:00.000Z',
				size: 10,
				trashed: false,
				version: '2',
				headRevisionId: 'rev-2',
			})),
		} as unknown as GoogleDriveClient;

		const result = await runSync({
			app: env.app as never,
			auth: { getAccountId: async () => 'account' },
			pluginId: 'gdrive-vault-sync-xhs',
			drive,
			store,
			settings: { ...DEFAULT_SETTINGS },
		});

		expect(result.status).toBe('ok');
		expect(result.uploads).toBe(1);
		expect(drive.requireUnchanged).toHaveBeenCalledTimes(1);
	});

	it('rescues a concurrent edit on version jump > 1 across paginated revisions even when our upload sorts earlier', async () => {
		const env = createInMemoryEnv({ 'note.md': 'local-edit' }, []);
		const store = new SyncStore(env.adapter as never, '.obsidian', 'gdrive-vault-sync-xhs');
		const baseHash = md5String('base');
		const concurrentText = 'other-device-edit';
		const concurrentHash = md5String(concurrentText);
		const localHash = md5String('local-edit');
		await store.save({
			version: 1,
			target: { accountId: 'account', clientId: '', scope: 'drive.file', vaultName: 'TestVault', folderName: 'TestVault' },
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
					md5: baseHash,
					remoteModifiedTime: '2026-01-01T10:00:00Z',
				},
			},
			remoteNodes: {
				'file-1': {
					id: 'file-1',
					name: 'note.md',
					parentId: 'root-id',
					type: 'file',
					md5: baseHash,
					modifiedTime: '2026-01-01T10:00:00Z',
					size: 4,
					trashed: false,
					version: '1',
					headRevisionId: 'rev-1',
				},
			},
		});

		const uploadedCopies: { name: string; content: string }[] = [];
		const drive = {
			requireUnchanged: vi.fn(async () => undefined),
			verifyFolderExists: vi.fn(async () => ({ name: 'TestVault' })),
			listChanges: vi.fn(async () => ({ newStartPageToken: 'tok-2', changes: [] })),
			listChildren: vi.fn(async () => []),
			updateFile: vi.fn(async () => ({
				id: 'file-1',
				name: 'note.md',
				parentId: 'root-id',
				type: 'file' as const,
				md5: localHash,
				modifiedTime: '2026-01-01T09:50:00Z',
				size: 10,
				trashed: false,
				version: '3',
				headRevisionId: 'rev-3',
			})),
			listRevisions: vi.fn(async (_id: string, pageToken?: string) => (
				pageToken === 'page-2'
					? {
						revisions: [
							{
								id: 'rev-2',
								modifiedTime: '2026-01-01T10:02:00Z',
								md5Checksum: concurrentHash,
								size: String(concurrentText.length),
								keepForever: false,
							},
						],
					}
					: {
						nextPageToken: 'page-2',
						revisions: [
							{ id: 'rev-3', modifiedTime: '2026-01-01T09:50:00Z', md5Checksum: localHash, size: '10' },
							{ id: 'rev-1', modifiedTime: '2026-01-01T10:00:00Z', md5Checksum: baseHash, size: '4' },
						],
					}
			)),
			downloadRevision: vi.fn(async (_id: string, revId: string) => {
				expect(revId).toBe('rev-2');
				return new TextEncoder().encode(concurrentText).buffer;
			}),
			uploadFile: vi.fn(async (name: string, parentId: string, content: ArrayBuffer) => {
				const text = new TextDecoder().decode(content);
				uploadedCopies.push({ name, content: text });
				return {
					id: 'copy-id',
					name,
					parentId,
					type: 'file' as const,
					md5: md5String(text),
					modifiedTime: '2026-01-01T10:05:00Z',
					size: content.byteLength,
					trashed: false,
					version: '1',
					headRevisionId: 'rev-copy-1',
				};
			}),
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
		expect(result.errors).toEqual([]);
		expect(result.conflicts).toHaveLength(1);
		const copyPath = result.conflicts[0]!;
		expect(copyPath).toContain('note (conflict mac ');
		expect(new TextDecoder().decode(env.files.get('note.md')?.content)).toBe('local-edit');
		expect(new TextDecoder().decode(env.files.get(copyPath)?.content)).toBe(concurrentText);
		expect(uploadedCopies).toEqual([{ name: copyPath, content: concurrentText }]);
		expect(drive.downloadRevision).toHaveBeenCalledExactlyOnceWith('file-1', 'rev-2');
		const saved = await store.load();
		expect(saved.changesPageToken).toBe('tok-2');
		expect(saved.base[copyPath]?.id).toBe('copy-id');
		expect(saved.remoteNodes['copy-id']?.md5).toBe(concurrentHash);
		expect(saved.remoteNodes['file-1']?.headRevisionId).toBe('rev-3');
	});

	it.each([
		'list-error',
		'missing-head',
		'download-error',
		'checksum-mismatch',
		'upload-copy-error',
	] as const)('halts cursor advancement and records warning/log when version-jump rescue fails (%s)', async mode => {
		const env = createInMemoryEnv({ 'note.md': 'local-edit' }, []);
		const store = new SyncStore(env.adapter as never, '.obsidian', 'gdrive-vault-sync-xhs');
		const baseHash = md5String('base');
		const concurrentText = 'other-device-edit';
		const concurrentHash = md5String(concurrentText);
		const localHash = md5String('local-edit');
		await store.save({
			version: 1,
			target: { accountId: 'account', clientId: '', scope: 'drive.file', vaultName: 'TestVault', folderName: 'TestVault' },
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
					md5: baseHash,
					remoteModifiedTime: '2026-01-01T10:00:00Z',
				},
			},
			remoteNodes: {
				'file-1': {
					id: 'file-1',
					name: 'note.md',
					parentId: 'root-id',
					type: 'file',
					md5: baseHash,
					modifiedTime: '2026-01-01T10:00:00Z',
					size: 4,
					trashed: false,
					version: '1',
					headRevisionId: 'rev-1',
				},
			},
		});

		const drive = {
			requireUnchanged: vi.fn(async () => undefined),
			verifyFolderExists: vi.fn(async () => ({ name: 'TestVault' })),
			listChanges: vi.fn(async () => ({ newStartPageToken: 'tok-2', changes: [] })),
			listChildren: vi.fn(async () => []),
			updateFile: vi.fn(async () => ({
				id: 'file-1',
				name: 'note.md',
				parentId: 'root-id',
				type: 'file' as const,
				md5: localHash,
				modifiedTime: '2026-01-01T10:05:00Z',
				size: 10,
				trashed: false,
				version: '3',
				headRevisionId: 'rev-3',
			})),
			listRevisions: vi.fn(async () => {
				if (mode === 'list-error') throw new Error('503 backendError');
				if (mode === 'missing-head') {
					return {
						revisions: [{ id: 'rev-1', modifiedTime: '2026-01-01T10:00:00Z', md5Checksum: baseHash, size: '4' }],
					};
				}
				return {
					revisions: [
						{ id: 'rev-1', modifiedTime: '2026-01-01T10:00:00Z', md5Checksum: baseHash, size: '4' },
						{ id: 'rev-2', modifiedTime: '2026-01-01T10:02:00Z', md5Checksum: concurrentHash, size: String(concurrentText.length) },
						{ id: 'rev-3', modifiedTime: '2026-01-01T10:05:00Z', md5Checksum: localHash, size: '10' },
					],
				};
			}),
			downloadRevision: vi.fn(async () => {
				if (mode === 'download-error') throw new Error('403 forbidden');
				if (mode === 'checksum-mismatch') return new TextEncoder().encode('corrupted-payload').buffer;
				return new TextEncoder().encode(concurrentText).buffer;
			}),
			uploadFile: vi.fn(async () => {
				if (mode === 'upload-copy-error') throw new Error('upload failed');
				throw new Error('unexpected');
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
		expect(result.errors).toEqual(['note.md']);
		expect(result.revisionRescueFailures).toEqual(['note.md']);
		expect((await store.load()).changesPageToken).toBe('tok-1');
		expect(store.getLogs().some((entry) => entry.action === 'revisionRescue' && entry.path === 'note.md' && entry.level === 'error')).toBe(true);
		const summary = failureSummary(result, DEFAULT_SETTINGS);
		expect(summary).toContain('note.md');
		expect(summary).toMatch(/version history|concurrent/i);
	});

	it.each(['copy-error', 'missing-md5', 'mismatched-md5', 'wrong-parent', 'same-id'] as const)(
		'aborts conflict safely without updating original Drive file when server-side copy fails (%s)',
		async (mode) => {
			const env = createInMemoryEnv({ 'note.md': 'local-edit' }, []);
			const store = new SyncStore(env.adapter as never, '.obsidian', 'gdrive-vault-sync-xhs');
			await store.save({
				version: 1,
				target: { accountId: 'account', clientId: '', scope: 'drive.file', vaultName: 'TestVault', folderName: 'TestVault' },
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
						version: '1',
					},
				},
			});

			const remoteBuf = new TextEncoder().encode('remote-edit').buffer;
			const updateFile = vi.fn();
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
								version: '2',
							},
						},
					],
				})),
				downloadFile: vi.fn(async () => remoteBuf),
				copyFile: vi.fn(async (_id: string, name: string, parentId: string): Promise<RemoteNode> => {
					if (mode === 'copy-error') throw new Error('403 forbidden');
					return {
						id: mode === 'same-id' ? 'file-1' : 'conflict-id',
						name,
						parentId: mode === 'wrong-parent' ? 'other-folder' : parentId,
						type: 'file',
						md5: mode === 'missing-md5' ? '' : mode === 'mismatched-md5' ? md5String('other') : md5String('remote-edit'),
						modifiedTime: '2026-01-02T00:00:01Z',
						size: 11,
						trashed: false,
						version: '1',
					};
				}),
				updateFile,
			} as unknown as GoogleDriveClient;

			const result = await runSync({
				app: env.app as never,
				auth: { getAccountId: async () => 'account' },
				pluginId: 'gdrive-vault-sync-xhs',
				drive,
				store,
				settings: { ...DEFAULT_SETTINGS, deviceName: 'mac' },
			});

			expect(result.status).toBe('partial');
			expect(result.errors).toEqual(['note.md']);
			expect(drive.copyFile).toHaveBeenCalledTimes(1);
			expect(updateFile).not.toHaveBeenCalled();
			expect((await store.load()).changesPageToken).toBe('tok-1');
			expect(new TextDecoder().decode(env.files.get('note.md')?.content)).toBe('local-edit');
		},
	);

	it('recovers without duplicating when server-side copy succeeds but concurrent download fails', async () => {
		const env = createInMemoryEnv({ 'note.md': 'local-edit' }, []);
		const store = new SyncStore(env.adapter as never, '.obsidian', 'gdrive-vault-sync-xhs');
		await store.save({
			version: 1,
			target: { accountId: 'account', clientId: '', scope: 'drive.file', vaultName: 'TestVault', folderName: 'TestVault' },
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
					version: '1',
				},
			},
		});

		const remoteBuf = new TextEncoder().encode('remote-edit').buffer;
		let createdCopy: RemoteNode | undefined;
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
							version: '2',
						},
					},
					...(createdCopy
						? [{
							fileId: createdCopy.id,
							file: {
								id: createdCopy.id,
								name: createdCopy.name,
								parents: [createdCopy.parentId],
								mimeType: 'text/markdown',
								md5Checksum: createdCopy.md5,
								size: String(createdCopy.size),
								modifiedTime: createdCopy.modifiedTime,
								trashed: false,
								version: '1',
							},
						}]
						: []),
				],
			})),
			downloadFile: vi.fn()
				.mockRejectedValueOnce(new Error('network drop'))
				.mockResolvedValueOnce(remoteBuf),
			copyFile: vi.fn(async (_id: string, name: string, parentId: string) => {
				createdCopy = {
					id: 'conflict-id',
					name,
					parentId,
					type: 'file',
					md5: md5String('remote-edit'),
					modifiedTime: '2026-01-02T00:00:01Z',
					size: 11,
					trashed: false,
					version: '1',
				};
				return createdCopy;
			}),
			updateFile: vi.fn(async () => ({
				id: 'file-1',
				name: 'note.md',
				parentId: 'root-id',
				type: 'file',
				md5: md5String('local-edit'),
				modifiedTime: '2026-01-02T00:00:02Z',
				size: 10,
				trashed: false,
				version: '3',
			})),
		} as unknown as GoogleDriveClient;

		const first = await runSync({
			app: env.app as never,
			auth: { getAccountId: async () => 'account' },
			pluginId: 'gdrive-vault-sync-xhs',
			drive,
			store,
			settings: { ...DEFAULT_SETTINGS, deviceName: 'mac' },
		});
		expect(first.status).toBe('partial');
		expect(drive.updateFile).not.toHaveBeenCalled();
		expect(createdCopy).toBeDefined();

		const retry = await runSync({
			app: env.app as never,
			auth: { getAccountId: async () => 'account' },
			pluginId: 'gdrive-vault-sync-xhs',
			drive,
			store,
			settings: { ...DEFAULT_SETTINGS, deviceName: 'mac' },
		});
		expect(retry.status).toBe('ok');
		expect(drive.copyFile).toHaveBeenCalledTimes(1);
		expect(drive.updateFile).toHaveBeenCalledTimes(1);
		expect(new TextDecoder().decode(env.files.get(createdCopy!.name)?.content)).toBe('remote-edit');
		expect(new TextDecoder().decode(env.files.get('note.md')?.content)).toBe('local-edit');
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

	it('signals routine bootstrap snapshot refresh without blocking runSync and skips 0-change idle polls when unset', async () => {
		const env = createInMemoryEnv({ 'a.md': 'updated-note' }, []);
		const store = new SyncStore(env.adapter as never, '.obsidian', 'gdrive-vault-sync-xhs');
		const baseHash = md5String('base');
		await store.save({
			version: 1,
			target: { accountId: 'account', clientId: '', scope: 'drive.file', vaultName: 'TestVault', folderName: 'TestVault' },
			rootFolderId: 'root-id',
			changesPageToken: 'tok-1',
			lastSyncAt: 1000,
			base: {
				'a.md': {
					id: 'f-a',
					parentId: 'root-id',
					type: 'file',
					path: 'a.md',
					localMtime: 900,
					localSize: 4,
					md5: baseHash,
					remoteModifiedTime: '2026-01-01T00:00:00Z',
				},
			},
			remoteNodes: {
				'f-a': {
					id: 'f-a',
					name: 'a.md',
					parentId: 'root-id',
					type: 'file',
					md5: baseHash,
					modifiedTime: '2026-01-01T00:00:00Z',
					size: 4,
					trashed: false,
					version: '1',
					headRevisionId: 'rev-1',
				},
			},
		});

		const uploadFile = vi.fn();
		const drive = {
			requireUnchanged: vi.fn(async () => undefined),
			verifyFolderExists: vi.fn(async () => ({ name: 'TestVault' })),
			listChanges: vi.fn(async () => ({ newStartPageToken: 'tok-2', changes: [] })),
			updateFile: vi.fn(async (_id: string, content: ArrayBuffer) => ({
				id: 'f-a',
				name: 'a.md',
				parentId: 'root-id',
				type: 'file' as const,
				md5: md5String(new TextDecoder().decode(content)),
				modifiedTime: '2026-01-02T00:00:00Z',
				size: content.byteLength,
				trashed: false,
				version: '2',
				headRevisionId: 'rev-2',
			})),
			uploadFile,
		} as unknown as GoogleDriveClient;

		const dueCalls: boolean[] = [];
		const result = await runSync({
			app: env.app as never,
			auth: { getAccountId: async () => 'account' },
			pluginId: 'gdrive-vault-sync-xhs',
			drive,
			store,
			settings: { ...DEFAULT_SETTINGS, enableBootstrapSnapshot: true },
			onBootstrapSnapshotDue: (hadVaultChanges) => dueCalls.push(hadVaultChanges),
		});

		expect(result.status).toBe('ok');
		expect(result.uploads).toBe(1);
		// Must NOT upload snapshot synchronously inside runSync
		expect(uploadFile).not.toHaveBeenCalled();
		expect(dueCalls).toEqual([true]);

		// Follow-up 0-change idle poll without bootstrapSnapshot metadata must NOT signal due
		dueCalls.length = 0;
		const idleResult = await runSync({
			app: env.app as never,
			auth: { getAccountId: async () => 'account' },
			pluginId: 'gdrive-vault-sync-xhs',
			drive,
			store,
			settings: { ...DEFAULT_SETTINGS, enableBootstrapSnapshot: true },
			onBootstrapSnapshotDue: (hadVaultChanges) => dueCalls.push(hadVaultChanges),
		});
		expect(idleResult.status).toBe('ok');
		expect(uploadFile).not.toHaveBeenCalled();
		expect(dueCalls).toEqual([]);
	});
});
