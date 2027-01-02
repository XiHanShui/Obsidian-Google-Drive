import { expect, it } from 'vitest';
import { changedFiles } from '../src/sync/incremental';
import { buildSyncPlan } from '../src/sync/planner';
import { buildRemoteSnapshot } from '../src/drive/tree';
import { createEmptySyncState, type LocalSnapshot } from '../src/types';

function fixture() {
	const state = createEmptySyncState();
	state.rootFolderId = 'root';
	const local: LocalSnapshot = { files: {}, folders: {} };
	for (let i = 0; i < 307; i++) {
		const id = 'id' + i;
		const path = i + '.md';
		const md5 = 'original' + i;
		state.base[path] = {
			path,
			id,
			type: 'file',
			md5,
			localSize: 10,
			localMtime: 1000,
			parentId: 'root',
			remoteModifiedTime: 'time',
		};
		state.remoteNodes[id] = {
			id,
			type: 'file',
			md5,
			size: 10,
			name: path,
			parentId: 'root',
			modifiedTime: 'time',
			trashed: false,
		};
		local.files[path] = { path, type: 'file', size: 10, mtime: 1000, md5, isConfig: false };
	}
	return { state, local };
}

it('projects only modified notes with the same plan as the full three-way diff', () => {
	const { state, local } = fixture();
	expect(Object.keys(changedFiles(state, local)!.base)).toHaveLength(0);
	local.files['25.md']!.md5 = 'updated';
	local.files['88.md']!.mtime++;
	const subset = changedFiles(state, local)!;
	expect(Object.keys(subset.base)).toEqual(['25.md', '88.md']);
	const opts = { configDir: '.obsidian' };
	const remote = buildRemoteSnapshot('root', state.remoteNodes, () => true).snapshot;
	const full = buildSyncPlan(local, state.base, remote, opts);
	expect(buildSyncPlan(subset.local, subset.base, subset.remote, opts)).toEqual(full);
	expect(full.summary.uploads).toBe(1);
});

it('falls back to the full tree for a replacement, remote divergence, or reparenting', () => {
	const { state, local } = fixture();
	const f = state.remoteNodes.id1!;
	f.parentId = 'new';
	expect(changedFiles(state, local)).toBeUndefined();
	f.parentId = 'root';
	f.md5 = 'changed';
	expect(changedFiles(state, local)).toBeUndefined();
	f.md5 = 'original1';
	local.files['new.md'] = { ...local.files['1.md']!, path: 'new.md' };
	delete local.files['1.md'];
	expect(changedFiles(state, local)).toBeUndefined();
});

it('keeps the changedFiles fast path active when a root bootstrap snapshot node is present in remoteNodes', () => {
	const { state, local } = fixture();
	state.remoteNodes['snap-id'] = {
		id: 'snap-id',
		type: 'file',
		md5: 'snap-md5',
		size: 512,
		name: '.gdrive-sync-bootstrap.v1.gz',
		parentId: 'root',
		modifiedTime: 'time',
		trashed: false,
	};
	local.files['25.md']!.md5 = 'updated';
	const subset = changedFiles(state, local);
	expect(subset).toBeDefined();
	expect(Object.keys(subset!.base)).toEqual(['25.md']);
});
