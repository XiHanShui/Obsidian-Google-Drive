import { describe, expect, it } from 'vitest';
import {
	applyChangesToNodes,
	buildRemoteSnapshot,
	DRIVE_FOLDER_MIME,
} from '../src/drive/tree';
import type { RemoteNode } from '../src/types';

const allowAll = () => true;

describe('remote Drive tree reconstruction', () => {
	it('rebuilds nested paths when a parent folder is renamed via a single change', () => {
		const initial: Record<string, RemoteNode> = {
			f1: {
				id: 'f1',
				name: 'OldFolder',
				parentId: 'root',
				type: 'folder',
				md5: '',
				modifiedTime: '2026-01-01T00:00:00Z',
				size: 0,
				trashed: false,
			},
			n1: {
				id: 'n1',
				name: 'note.md',
				parentId: 'f1',
				type: 'file',
				md5: 'abc',
				modifiedTime: '2026-01-01T00:00:00Z',
				size: 10,
				trashed: false,
			},
			unrelated: {
				id: 'unrelated',
				name: 'outside.md',
				parentId: 'someone-else',
				type: 'file',
				md5: 'xyz',
				modifiedTime: '2026-01-01T00:00:00Z',
				size: 5,
				trashed: false,
			},
		};

		const updated = applyChangesToNodes(initial, [
			{
				fileId: 'f1',
				file: {
					id: 'f1',
					name: 'RenamedFolder',
					parents: ['root'],
					mimeType: DRIVE_FOLDER_MIME,
					modifiedTime: '2026-01-02T00:00:00Z',
					trashed: false,
				},
			},
		]);

		const { snapshot } = buildRemoteSnapshot('root', updated, allowAll);

		expect(Object.keys(snapshot.folders)).toEqual(['RenamedFolder']);
		expect(Object.keys(snapshot.files)).toEqual(['RenamedFolder/note.md']);
		expect(snapshot.files['RenamedFolder/note.md']?.id).toBe('n1');
	});

	it('drops an entire subtree when a folder is trashed', () => {
		const initial: Record<string, RemoteNode> = {
			f1: {
				id: 'f1',
				name: 'Docs',
				parentId: 'root',
				type: 'folder',
				md5: '',
				modifiedTime: '2026-01-01T00:00:00Z',
				size: 0,
				trashed: false,
			},
			n1: {
				id: 'n1',
				name: 'a.md',
				parentId: 'f1',
				type: 'file',
				md5: 'abc',
				modifiedTime: '2026-01-01T00:00:00Z',
				size: 10,
				trashed: false,
			},
		};

		const afterTrash = applyChangesToNodes(initial, [
			{
				fileId: 'f1',
				file: {
					id: 'f1',
					name: 'Docs',
					parents: ['root'],
					mimeType: DRIVE_FOLDER_MIME,
					trashed: true,
				},
			},
		]);

		const { snapshot } = buildRemoteSnapshot('root', afterTrash, allowAll);
		expect(snapshot.folders).toEqual({});
		expect(snapshot.files).toEqual({});
	});
});
