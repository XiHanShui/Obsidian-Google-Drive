import { describe, expect, it } from 'vitest';
import { buildSyncPlan } from '../src/sync/planner';
import type { BaseEntry, LocalSnapshot, RemoteSnapshot } from '../src/types';

const opts = { configDir: '.obsidian' };

const emptyLocal = (): LocalSnapshot => ({ files: {}, folders: {} });
const emptyRemote = (): RemoteSnapshot => ({ files: {}, folders: {} });

describe('buildSyncPlan (three-way diff)', () => {
	it('converges identical files with zero transfers', () => {
		const local: LocalSnapshot = {
			files: {
				'a.md': {
					path: 'a.md',
					type: 'file',
					mtime: 1000,
					size: 12,
					md5: 'hash-a',
					isConfig: false,
				},
			},
			folders: {},
		};
		const remote: RemoteSnapshot = {
			files: {
				'a.md': {
					id: 'id-a',
					parentId: 'root',
					path: 'a.md',
					type: 'file',
					md5: 'hash-a',
					modifiedTime: '2026-01-01T00:00:00Z',
					size: 12,
				},
			},
			folders: {},
		};

		const plan = buildSyncPlan(local, {}, remote, opts);

		expect(plan.summary.uploads).toBe(0);
		expect(plan.summary.downloads).toBe(0);
		expect(plan.actions).toHaveLength(1);
		expect(plan.actions[0]?.kind).toBe('converge');
	});

	it('removes nested local empty folders cleanly when remote deletes an entire folder', () => {
		const local: LocalSnapshot = {
			folders: {
				projects: { path: 'projects', type: 'folder', isConfig: false },
				'projects/sub': {
					path: 'projects/sub',
					type: 'folder',
					isConfig: false,
				},
			},
			files: {
				'projects/a.md': {
					path: 'projects/a.md',
					type: 'file',
					mtime: 100,
					size: 10,
					md5: 'h1',
					isConfig: false,
				},
				'projects/sub/b.md': {
					path: 'projects/sub/b.md',
					type: 'file',
					mtime: 100,
					size: 10,
					md5: 'h2',
					isConfig: false,
				},
			},
		};
		const base: Record<string, BaseEntry> = {
			projects: {
				id: 'dir-1',
				parentId: 'root',
				type: 'folder',
				path: 'projects',
				localMtime: 0,
				localSize: 0,
				md5: '',
				remoteModifiedTime: '2026-01-01T00:00:00Z',
			},
			'projects/sub': {
				id: 'dir-2',
				parentId: 'dir-1',
				type: 'folder',
				path: 'projects/sub',
				localMtime: 0,
				localSize: 0,
				md5: '',
				remoteModifiedTime: '2026-01-01T00:00:00Z',
			},
			'projects/a.md': {
				id: 'f-1',
				parentId: 'dir-1',
				type: 'file',
				path: 'projects/a.md',
				localMtime: 100,
				localSize: 10,
				md5: 'h1',
				remoteModifiedTime: '2026-01-01T00:00:00Z',
			},
			'projects/sub/b.md': {
				id: 'f-2',
				parentId: 'dir-2',
				type: 'file',
				path: 'projects/sub/b.md',
				localMtime: 100,
				localSize: 10,
				md5: 'h2',
				remoteModifiedTime: '2026-01-01T00:00:00Z',
			},
		};

		const plan = buildSyncPlan(local, base, emptyRemote(), opts);

		const trashedFiles = plan.actions
			.filter((a) => a.kind === 'localTrash')
			.map((a) => a.path)
			.sort();
		const removedDirs = plan.actions
			.filter((a) => a.kind === 'localRemoveEmptyDir')
			.map((a) => a.path);

		expect(trashedFiles).toEqual(['projects/a.md', 'projects/sub/b.md']);
		// 严格从深到浅删除子目录再删父目录
		expect(removedDirs).toEqual(['projects/sub', 'projects']);
	});

	it('preserves folder when remote deleted it but local added a new file inside', () => {
		const local: LocalSnapshot = {
			folders: {
				docs: { path: 'docs', type: 'folder', isConfig: false },
			},
			files: {
				'docs/old.md': {
					path: 'docs/old.md',
					type: 'file',
					mtime: 100,
					size: 10,
					md5: 'h1',
					isConfig: false,
				},
				'docs/new-local.md': {
					path: 'docs/new-local.md',
					type: 'file',
					mtime: 200,
					size: 15,
					md5: 'h-new',
					isConfig: false,
				},
			},
		};
		const base: Record<string, BaseEntry> = {
			docs: {
				id: 'dir-1',
				parentId: 'root',
				type: 'folder',
				path: 'docs',
				localMtime: 0,
				localSize: 0,
				md5: '',
				remoteModifiedTime: '2026-01-01T00:00:00Z',
			},
			'docs/old.md': {
				id: 'f-1',
				parentId: 'dir-1',
				type: 'file',
				path: 'docs/old.md',
				localMtime: 100,
				localSize: 10,
				md5: 'h1',
				remoteModifiedTime: '2026-01-01T00:00:00Z',
			},
		};

		const plan = buildSyncPlan(local, base, emptyRemote(), opts);

		expect(
			plan.actions.some((a) => a.kind === 'localRemoveEmptyDir'),
		).toBe(false);
		expect(
			plan.actions.some(
				(a) => a.kind === 'uploadCreate' && a.path === 'docs/new-local.md',
			),
		).toBe(true);
		expect(
			plan.actions.some(
				(a) => a.kind === 'localTrash' && a.path === 'docs/old.md',
			),
		).toBe(true);
	});

	it('collapses local folder deletion into a single top-level remoteTrash(folder)', () => {
		const remote: RemoteSnapshot = {
			folders: {
				archive: {
					id: 'dir-arch',
					parentId: 'root',
					path: 'archive',
					type: 'folder',
					modifiedTime: '2026-01-01T00:00:00Z',
				},
				'archive/2025': {
					id: 'dir-2025',
					parentId: 'dir-arch',
					path: 'archive/2025',
					type: 'folder',
					modifiedTime: '2026-01-01T00:00:00Z',
				},
			},
			files: {
				'archive/2025/a.md': {
					id: 'f-1',
					parentId: 'dir-2025',
					path: 'archive/2025/a.md',
					type: 'file',
					md5: 'h1',
					modifiedTime: '2026-01-01T00:00:00Z',
					size: 10,
				},
				'archive/b.md': {
					id: 'f-2',
					parentId: 'dir-arch',
					path: 'archive/b.md',
					type: 'file',
					md5: 'h2',
					modifiedTime: '2026-01-01T00:00:00Z',
					size: 10,
				},
			},
		};
		const base: Record<string, BaseEntry> = {
			archive: {
				id: 'dir-arch',
				parentId: 'root',
				type: 'folder',
				path: 'archive',
				localMtime: 0,
				localSize: 0,
				md5: '',
				remoteModifiedTime: '2026-01-01T00:00:00Z',
			},
			'archive/2025': {
				id: 'dir-2025',
				parentId: 'dir-arch',
				type: 'folder',
				path: 'archive/2025',
				localMtime: 0,
				localSize: 0,
				md5: '',
				remoteModifiedTime: '2026-01-01T00:00:00Z',
			},
			'archive/2025/a.md': {
				id: 'f-1',
				parentId: 'dir-2025',
				type: 'file',
				path: 'archive/2025/a.md',
				localMtime: 100,
				localSize: 10,
				md5: 'h1',
				remoteModifiedTime: '2026-01-01T00:00:00Z',
			},
			'archive/b.md': {
				id: 'f-2',
				parentId: 'dir-arch',
				type: 'file',
				path: 'archive/b.md',
				localMtime: 100,
				localSize: 10,
				md5: 'h2',
				remoteModifiedTime: '2026-01-01T00:00:00Z',
			},
		};

		const plan = buildSyncPlan(emptyLocal(), base, remote, opts);

		const remoteTrashes = plan.actions.filter((a) => a.kind === 'remoteTrash');
		expect(remoteTrashes).toEqual([
			{
				kind: 'remoteTrash',
				path: 'archive',
				fileId: 'dir-arch',
				itemType: 'folder',
			},
		]);
	});

	it('detects local file rename via unique MD5 as remoteMove (zero upload/delete)', () => {
		const local: LocalSnapshot = {
			folders: {},
			files: {
				'renamed.md': {
					path: 'renamed.md',
					type: 'file',
					mtime: 200,
					size: 50,
					md5: 'unique-hash',
					isConfig: false,
				},
			},
		};
		const base: Record<string, BaseEntry> = {
			'original.md': {
				id: 'file-1',
				parentId: 'root',
				type: 'file',
				path: 'original.md',
				localMtime: 100,
				localSize: 50,
				md5: 'unique-hash',
				remoteModifiedTime: '2026-01-01T00:00:00Z',
			},
		};
		const remote: RemoteSnapshot = {
			folders: {},
			files: {
				'original.md': {
					id: 'file-1',
					parentId: 'root',
					path: 'original.md',
					type: 'file',
					md5: 'unique-hash',
					modifiedTime: '2026-01-01T00:00:00Z',
					size: 50,
				},
			},
		};

		const plan = buildSyncPlan(local, base, remote, opts);

		expect(plan.summary.moves).toBe(1);
		expect(plan.summary.uploads).toBe(0);
		expect(plan.summary.remoteDeletes).toBe(0);
		expect(plan.actions).toContainEqual(
			expect.objectContaining({
				kind: 'remoteMove',
				fileId: 'file-1',
				fromPath: 'original.md',
				toPath: 'renamed.md',
			}),
		);
	});

	it('detects remote file rename via same fileId as localMove (zero download)', () => {
		const local: LocalSnapshot = {
			folders: {},
			files: {
				'old.md': {
					path: 'old.md',
					type: 'file',
					mtime: 100,
					size: 50,
					md5: 'h1',
					isConfig: false,
				},
			},
		};
		const base: Record<string, BaseEntry> = {
			'old.md': {
				id: 'file-1',
				parentId: 'root',
				type: 'file',
				path: 'old.md',
				localMtime: 100,
				localSize: 50,
				md5: 'h1',
				remoteModifiedTime: '2026-01-01T00:00:00Z',
			},
		};
		const remote: RemoteSnapshot = {
			folders: {},
			files: {
				'new.md': {
					id: 'file-1',
					parentId: 'root',
					path: 'new.md',
					type: 'file',
					md5: 'h1',
					modifiedTime: '2026-01-02T00:00:00Z',
					size: 50,
				},
			},
		};

		const plan = buildSyncPlan(local, base, remote, opts);

		expect(plan.summary.moves).toBe(1);
		expect(plan.summary.downloads).toBe(0);
		expect(plan.summary.localDeletes).toBe(0);
		expect(plan.actions).toContainEqual(
			expect.objectContaining({
				kind: 'localMove',
				fromPath: 'old.md',
				toPath: 'new.md',
			}),
		);
	});

	it('flags true concurrent edits with different MD5 as conflict', () => {
		const local: LocalSnapshot = {
			folders: {},
			files: {
				'note.md': {
					path: 'note.md',
					type: 'file',
					mtime: 300,
					size: 20,
					md5: 'local-new',
					isConfig: false,
				},
			},
		};
		const base: Record<string, BaseEntry> = {
			'note.md': {
				id: 'file-1',
				parentId: 'root',
				type: 'file',
				path: 'note.md',
				localMtime: 100,
				localSize: 10,
				md5: 'base-hash',
				remoteModifiedTime: '2026-01-01T00:00:00Z',
			},
		};
		const remote: RemoteSnapshot = {
			folders: {},
			files: {
				'note.md': {
					id: 'file-1',
					parentId: 'root',
					path: 'note.md',
					type: 'file',
					md5: 'remote-new',
					modifiedTime: '2026-01-02T00:00:00Z',
					size: 25,
				},
			},
		};

		const plan = buildSyncPlan(local, base, remote, opts);

		expect(plan.summary.conflicts).toBe(1);
		expect(plan.actions[0]?.kind).toBe('conflict');
	});
});
