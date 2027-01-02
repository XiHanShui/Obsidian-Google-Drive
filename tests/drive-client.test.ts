import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
	requestUrl: vi.fn(),
}));

vi.mock('obsidian', () => ({
	Platform: { isDesktopApp: true },
	requestUrl: mocks.requestUrl,
}));

import { GoogleAuthManager } from '../src/drive/auth';
import {
	buildMultipartRelatedBody,
	DRIVE_FOLDER_MIME,
	DriveIdPool,
	GoogleDriveClient,
} from '../src/drive/client';
import { DEFAULT_SETTINGS } from '../src/types';

const makeResponse = (
	status: number,
	json: unknown = {},
	text = '',
	headers: Record<string, string> = {},
) => ({
	status,
	headers,
	json,
	text,
	arrayBuffer: new ArrayBuffer(0),
});

describe('GoogleAuthManager & GoogleDriveClient', () => {
	beforeEach(() => {
		mocks.requestUrl.mockReset();
	});

	it('deduplicates concurrent token refresh requests (single-flight lock)', async () => {
		mocks.requestUrl.mockResolvedValueOnce(
			makeResponse(200, { access_token: 'tok-1', expires_in: 3600 }),
		);

		const auth = new GoogleAuthManager(
			() => ({
				...DEFAULT_SETTINGS,
				clientId: 'cid',
				clientSecret: 'csec',
				refreshToken: 'rtok',
			}),
			async () => undefined,
		);

		const [t1, t2, t3] = await Promise.all([
			auth.getAccessToken(),
			auth.getAccessToken(),
			auth.getAccessToken(),
		]);

		expect(t1).toBe('tok-1');
		expect(t2).toBe('tok-1');
		expect(t3).toBe('tok-1');
		expect(mocks.requestUrl).toHaveBeenCalledTimes(1);
	});

	it('retries once with forced token refresh on HTTP 401', async () => {
		mocks.requestUrl
			.mockResolvedValueOnce(makeResponse(200, { access_token: 'tok-stale', expires_in: 3600 }))
			.mockResolvedValueOnce(makeResponse(401, {}, 'Unauthorized'))
			.mockResolvedValueOnce(makeResponse(200, { access_token: 'tok-fresh', expires_in: 3600 }))
			.mockResolvedValueOnce(makeResponse(200, { startPageToken: '42' }));

		const auth = new GoogleAuthManager(
			() => ({
				...DEFAULT_SETTINGS,
				clientId: 'cid',
				clientSecret: 'csec',
				refreshToken: 'rtok',
			}),
			async () => undefined,
		);
		const client = new GoogleDriveClient(auth);

		const token = await client.getStartPageToken();
		expect(token).toBe('42');
		expect(mocks.requestUrl).toHaveBeenCalledTimes(4);
	});

	it('builds valid multipart/related upload payloads', () => {
		const content = new TextEncoder().encode('# Hello').buffer;
		const body = buildMultipartRelatedBody(
			{ name: 'hello.md', parents: ['root'] },
			content,
			'text/markdown',
			'bnd_test',
		);
		const decoded = new TextDecoder().decode(body);

		expect(decoded).toContain('--bnd_test\r\nContent-Type: application/json');
		expect(decoded).toContain('"name":"hello.md"');
		expect(decoded).toContain('Content-Type: text/markdown\r\n\r\n# Hello');
		expect(decoded).toContain('--bnd_test--\r\n');
	});

	it('lists only subtree under rootFolderId via BFS parent batching', async () => {
		mocks.requestUrl
			.mockResolvedValueOnce(makeResponse(200, { access_token: 'tok-1', expires_in: 3600 }))
			.mockResolvedValueOnce(
				makeResponse(200, {
					files: [
						{
							id: 'sub-1',
							name: 'Notes',
							parents: ['root-vault'],
							mimeType: DRIVE_FOLDER_MIME,
							modifiedTime: '2026-01-01T00:00:00Z',
						},
					],
				}),
			)
			.mockResolvedValueOnce(
				makeResponse(200, {
					files: [
						{
							id: 'file-1',
							name: 'a.md',
							parents: ['sub-1'],
							mimeType: 'text/markdown',
							md5Checksum: 'abc',
							size: '5',
							modifiedTime: '2026-01-01T00:00:00Z',
						},
					],
				}),
			);

		const auth = new GoogleAuthManager(
			() => ({
				...DEFAULT_SETTINGS,
				clientId: 'cid',
				clientSecret: 'csec',
				refreshToken: 'rtok',
			}),
			async () => undefined,
		);
		const client = new GoogleDriveClient(auth);

		const nodes = await client.listSubtree('root-vault');
		expect(Object.keys(nodes).sort()).toEqual(['file-1', 'sub-1']);
		expect(nodes['file-1']?.parentId).toBe('sub-1');
	});
});

it('queries the upload position after a timeout and resumes at the acknowledged byte', async () => {
	const client = new GoogleDriveClient({
		getAccessToken: async () => 'token',
	} as unknown as GoogleAuthManager);
	mocks.requestUrl
		.mockReset()
		.mockResolvedValueOnce(
			makeResponse(200, {}, '', { location: 'https://www.googleapis.com/upload/test' }),
		)
		.mockRejectedValueOnce(new Error('timeout'))
		.mockResolvedValueOnce(makeResponse(308, {}, '', { range: 'bytes=0-2097151' }))
		.mockResolvedValueOnce(makeResponse(308, {}, '', { range: 'bytes=0-4194303' }))
		.mockResolvedValueOnce(makeResponse(200, { id: 'file', name: 'note.pdf' }));
	await client.updateFile('file', new ArrayBuffer(6 * 1024 * 1024), 'application/pdf');
	expect(mocks.requestUrl.mock.calls[2]?.[0]).toMatchObject({
		headers: { 'Content-Range': 'bytes */6291456' },
	});
	expect(mocks.requestUrl.mock.calls[3]?.[0]).toMatchObject({
		headers: { 'Content-Range': 'bytes 2097152-4194303/6291456' },
	});
});

it('recovers the same generated ID when creation succeeded but its reply was lost', async () => {
	vi.useFakeTimers();
	vi.stubGlobal('window', globalThis);
	try {
		const client = new GoogleDriveClient({
			getAccessToken: async () => 'token',
		} as unknown as GoogleAuthManager);
		mocks.requestUrl
			.mockReset()
			.mockResolvedValueOnce(makeResponse(200, { ids: ['reserved'] }))
			.mockRejectedValueOnce(new Error('lost response'))
			.mockResolvedValueOnce(makeResponse(409))
			.mockResolvedValueOnce(
				makeResponse(200, {
					id: 'reserved',
					name: 'box',
					parents: ['root'],
					mimeType: DRIVE_FOLDER_MIME,
				}),
			);
		const created = client.createFolder('box', 'root');
		await vi.runAllTimersAsync();
		expect((await created).id).toBe('reserved');
		expect(mocks.requestUrl.mock.calls[1]?.[0]).toEqual(mocks.requestUrl.mock.calls[2]?.[0]);
		expect(mocks.requestUrl.mock.calls[3]?.[0]).toMatchObject({ method: 'GET' });
		expect((mocks.requestUrl.mock.calls[3]?.[0] as { url: string }).url).toContain('/files/reserved?');
	} finally {
		vi.unstubAllGlobals();
		vi.useRealTimers();
	}
});

it('does not persist a late token after the plugin has unloaded', async () => {
	const save = vi.fn(async () => undefined);
	const auth = new GoogleAuthManager(
		() => ({ ...DEFAULT_SETTINGS, clientId: 'id', clientSecret: 'secret', refreshToken: 'old' }),
		save,
	);
	mocks.requestUrl
		.mockReset()
		.mockResolvedValueOnce(makeResponse(200, { access_token: 'token', refresh_token: 'late' }));
	const refresh = auth.getAccessToken();
	auth.dispose();
	await expect(refresh).rejects.toThrow(/cancelled/);
	expect(save).not.toHaveBeenCalled();
});

it('stops a full sync when Drive reports an incomplete search', async () => {
	const client = new GoogleDriveClient({
		getAccessToken: async () => 'token',
	} as unknown as GoogleAuthManager);
	mocks.requestUrl
		.mockReset()
		.mockResolvedValueOnce(makeResponse(200, { incompleteSearch: true, files: [] }));
	await expect(client.listSubtree('root')).rejects.toThrow(/Incomplete Drive/);
});

describe('Account identity caching & Drive ID pool (#36)', () => {
	beforeEach(() => {
		mocks.requestUrl.mockReset();
	});

	it('caches accountId for unchanged clientId + refreshToken and invalidates on clientId or refreshToken change', async () => {
		const settings = {
			...DEFAULT_SETTINGS,
			clientId: 'cid-1',
			clientSecret: 'csec-1',
			refreshToken: 'rtok-1',
		};
		const invalidated = vi.fn();
		const auth = new GoogleAuthManager(
			() => settings,
			async (refreshToken) => {
				settings.refreshToken = refreshToken;
			},
			invalidated,
		);

		mocks.requestUrl
			.mockResolvedValueOnce(makeResponse(200, { access_token: 'tok-1', expires_in: 3600 }))
			.mockResolvedValueOnce(makeResponse(200, { user: { permissionId: 'acct-1' } }))
			.mockResolvedValueOnce(makeResponse(200, { access_token: 'tok-2', expires_in: 3600 }))
			.mockResolvedValueOnce(makeResponse(200, { user: { permissionId: 'acct-2' } }))
			.mockResolvedValueOnce(makeResponse(200, { access_token: 'tok-3', expires_in: 3600 }))
			.mockResolvedValueOnce(makeResponse(200, { user: { permissionId: 'acct-3' } }));

		// Initial lookup fetches token + /about
		expect(await auth.getAccountId()).toBe('acct-1');
		// Second lookup with same credentials makes zero network calls
		expect(await auth.getAccountId()).toBe('acct-1');
		expect(mocks.requestUrl).toHaveBeenCalledTimes(2);
		expect(invalidated).not.toHaveBeenCalled();

		// Changing refreshToken invalidates both accessToken and accountId immediately
		settings.refreshToken = 'rtok-2';
		expect(await auth.getAccountId()).toBe('acct-2');
		expect(mocks.requestUrl).toHaveBeenCalledTimes(4);
		expect(invalidated).toHaveBeenCalledTimes(1);

		// Changing clientId invalidates both accessToken and accountId immediately
		settings.clientId = 'cid-2';
		expect(await auth.getAccountId()).toBe('acct-3');
		expect(mocks.requestUrl).toHaveBeenCalledTimes(6);
		expect(invalidated).toHaveBeenCalledTimes(2);
	});

	it('hashes credential fingerprint so raw refreshToken is never exposed to DriveIdPool', () => {
		const settings = {
			...DEFAULT_SETTINGS,
			clientId: 'cid-secret-client',
			clientSecret: 'csec-1',
			refreshToken: '1//0g-super-secret-refresh-token',
		};
		const auth = new GoogleAuthManager(
			() => settings,
			async () => undefined,
		);
		const fp1 = auth.getCredentialFingerprint();
		expect(fp1).not.toContain('super-secret-refresh-token');
		expect(fp1).not.toContain('cid-secret-client');
		expect(fp1).toMatch(/^[a-f0-9]{32}$/);

		settings.refreshToken = '1//0g-rotated-refresh-token';
		const fp2 = auth.getCredentialFingerprint();
		expect(fp2).not.toBe(fp1);
		expect(fp2).not.toContain('rotated-refresh-token');
	});

	it('invalidates cached accountId when OAuth token refresh rotates refresh_token', async () => {
		const settings = {
			...DEFAULT_SETTINGS,
			clientId: 'cid-1',
			clientSecret: 'csec-1',
			refreshToken: 'rtok-1',
		};
		const invalidated = vi.fn();
		const auth = new GoogleAuthManager(
			() => settings,
			async (refreshToken) => {
				settings.refreshToken = refreshToken;
			},
			invalidated,
		);

		mocks.requestUrl
			.mockResolvedValueOnce(makeResponse(200, { access_token: 'tok-1', expires_in: 3600 }))
			.mockResolvedValueOnce(makeResponse(200, { user: { permissionId: 'acct-1' } }))
			.mockResolvedValueOnce(
				makeResponse(200, { access_token: 'tok-2', expires_in: 3600, refresh_token: 'rtok-rotated' }),
			)
			.mockResolvedValueOnce(makeResponse(200, { user: { permissionId: 'acct-rotated' } }));

		expect(await auth.getAccountId()).toBe('acct-1');
		expect(await auth.getAccessToken(true)).toBe('tok-2');
		expect(settings.refreshToken).toBe('rtok-rotated');
		expect(invalidated).toHaveBeenCalledTimes(1);

		// Next getAccountId() must re-verify /about because refreshToken rotated (reusing tok-2)
		expect(await auth.getAccountId()).toBe('acct-rotated');
		expect(mocks.requestUrl).toHaveBeenCalledTimes(4);
		// Subsequent call with the rotated token hits cache (0 network calls)
		expect(await auth.getAccountId()).toBe('acct-rotated');
		expect(mocks.requestUrl).toHaveBeenCalledTimes(4);
	});

	it('clears cached accountId and triggers invalidation callback on clearCachedAccessToken()', async () => {
		const settings = {
			...DEFAULT_SETTINGS,
			clientId: 'cid-1',
			clientSecret: 'csec-1',
			refreshToken: 'rtok-1',
		};
		const invalidated = vi.fn();
		const auth = new GoogleAuthManager(() => settings, async () => undefined, invalidated);

		mocks.requestUrl
			.mockResolvedValueOnce(makeResponse(200, { access_token: 'tok-1', expires_in: 3600 }))
			.mockResolvedValueOnce(makeResponse(200, { user: { permissionId: 'acct-1' } }))
			.mockResolvedValueOnce(makeResponse(200, { access_token: 'tok-2', expires_in: 3600 }))
			.mockResolvedValueOnce(makeResponse(200, { user: { permissionId: 'acct-1' } }));

		expect(await auth.getAccountId()).toBe('acct-1');
		auth.clearCachedAccessToken();
		expect(invalidated).toHaveBeenCalledTimes(1);
		expect(await auth.getAccountId()).toBe('acct-1');
		expect(mocks.requestUrl).toHaveBeenCalledTimes(4);
	});

	it('reuses a shared DriveIdPool across clients with count=1000 and clears it on credential change or reset', async () => {
		const settings = {
			...DEFAULT_SETTINGS,
			clientId: 'cid-1',
			clientSecret: 'csec-1',
			refreshToken: 'rtok-1',
		};
		const pool = new DriveIdPool();
		const auth = new GoogleAuthManager(
			() => settings,
			async (refreshToken) => {
				settings.refreshToken = refreshToken;
			},
			() => pool.clear(),
		);

		mocks.requestUrl
			.mockResolvedValueOnce(makeResponse(200, { access_token: 'tok-1', expires_in: 3600 }))
			.mockResolvedValueOnce(makeResponse(200, { ids: ['a-1', 'a-2', 'a-3', 'a-4'] }))
			.mockResolvedValueOnce(
				makeResponse(200, { id: 'a-4', name: 'f1', parents: ['root'], mimeType: DRIVE_FOLDER_MIME }),
			)
			.mockResolvedValueOnce(
				makeResponse(200, { id: 'a-3', name: 'f2', parents: ['root'], mimeType: DRIVE_FOLDER_MIME }),
			)
			.mockResolvedValueOnce(
				makeResponse(200, { id: 'a-2', name: 'f3', parents: ['root'], mimeType: DRIVE_FOLDER_MIME }),
			)
			.mockResolvedValueOnce(makeResponse(200, { access_token: 'tok-2', expires_in: 3600 }))
			.mockResolvedValueOnce(makeResponse(200, { ids: ['b-1', 'b-2'] }))
			.mockResolvedValueOnce(
				makeResponse(200, { id: 'b-2', name: 'f4', parents: ['root'], mimeType: DRIVE_FOLDER_MIME }),
			)
			.mockResolvedValueOnce(makeResponse(200, { access_token: 'tok-3', expires_in: 3600 }))
			.mockResolvedValueOnce(makeResponse(200, { ids: ['c-1'] }))
			.mockResolvedValueOnce(
				makeResponse(200, { id: 'c-1', name: 'f5', parents: ['root'], mimeType: DRIVE_FOLDER_MIME }),
			);

		// 3 separate transient clients sharing the plugin-scoped pool
		expect((await new GoogleDriveClient(auth, undefined, pool).createFolder('f1', 'root')).id).toBe('a-4');
		expect((await new GoogleDriveClient(auth, undefined, pool).createFolder('f2', 'root')).id).toBe('a-3');
		expect((await new GoogleDriveClient(auth, undefined, pool).createFolder('f3', 'root')).id).toBe('a-2');

		const genUrls = () =>
			mocks.requestUrl.mock.calls
				.map(([req]) => (req as { url: string }).url)
				.filter((url) => url.includes('generateIds'));

		expect(genUrls()).toEqual(['https://www.googleapis.com/drive/v3/files/generateIds?count=1000&space=drive']);

		// Switching refreshToken discards remaining 'a-1' without reusing it across accounts
		settings.refreshToken = 'rtok-2';
		expect((await new GoogleDriveClient(auth, undefined, pool).createFolder('f4', 'root')).id).toBe('b-2');
		expect(genUrls()).toHaveLength(2);

		// Explicit clearCachedAccessToken() discards remaining 'b-1' immediately
		auth.clearCachedAccessToken();
		expect((await new GoogleDriveClient(auth, undefined, pool).createFolder('f5', 'root')).id).toBe('c-1');
		expect(genUrls()).toHaveLength(3);
	});
});

describe('headRevisionId & listRevisions pagination (#42)', () => {
	beforeEach(() => {
		mocks.requestUrl.mockReset();
	});

	it('requests headRevisionId in FILE_FIELDS and preserves it on RemoteNode for updateFile and listChanges', async () => {
		const client = new GoogleDriveClient({
			getAccessToken: async () => 'token',
		} as unknown as GoogleAuthManager);

		mocks.requestUrl
			.mockResolvedValueOnce(
				makeResponse(200, {
					newStartPageToken: 'tok-2',
					changes: [
						{
							fileId: 'f1',
							file: {
								id: 'f1',
								name: 'note.md',
								parents: ['root'],
								mimeType: 'text/markdown',
								md5Checksum: 'aaa',
								modifiedTime: '2026-01-01T00:00:00Z',
								size: '3',
								version: '1',
								headRevisionId: 'rev-1',
							},
						},
					],
				}),
			)
			.mockResolvedValueOnce(
				makeResponse(200, {
					id: 'f1',
					name: 'note.md',
					parents: ['root'],
					mimeType: 'text/markdown',
					md5Checksum: 'bbb',
					modifiedTime: '2026-01-01T00:01:00Z',
					size: '3',
					version: '2',
					headRevisionId: 'rev-2',
				}),
			)
			.mockResolvedValueOnce(
				makeResponse(200, {
					revisions: [{ id: 'rev-1', modifiedTime: '2026-01-01T00:00:00Z', md5Checksum: 'aaa' }],
					nextPageToken: 'p2',
				}),
			);

		const changes = await client.listChanges('tok-1');
		expect((mocks.requestUrl.mock.calls[0]?.[0] as { url: string }).url).toContain('headRevisionId');
		expect(changes.changes[0]?.file?.headRevisionId).toBe('rev-1');

		const updated = await client.updateFile('f1', new TextEncoder().encode('bbb').buffer, 'text/markdown');
		expect((mocks.requestUrl.mock.calls[1]?.[0] as { url: string }).url).toContain('headRevisionId');
		expect(updated.version).toBe('2');
		expect(updated.headRevisionId).toBe('rev-2');

		const revPage = await client.listRevisions('f1', undefined, 1000);
		expect((mocks.requestUrl.mock.calls[2]?.[0] as { url: string }).url).toContain('pageSize=1000');
		expect(revPage.nextPageToken).toBe('p2');
	});
});

describe('GoogleDriveClient.copyFile (#41)', () => {
	beforeEach(() => {
		mocks.requestUrl.mockReset();
	});

	it('copies a file server-side via POST /drive/v3/files/{id}/copy with FILE_FIELDS and 0 generateIds calls', async () => {
		const client = new GoogleDriveClient({
			getAccessToken: async () => 'token',
		} as unknown as GoogleAuthManager);

		mocks.requestUrl.mockResolvedValueOnce(
			makeResponse(200, {
				id: 'copy-id',
				name: 'note (conflict Mac 2026).md',
				parents: ['parent-1'],
				mimeType: 'text/markdown',
				md5Checksum: '76e28362a05f4ea3a3f158f3c8c4eaa9',
				modifiedTime: '2027-01-02T04:18:52.858Z',
				size: '9',
				trashed: false,
				version: '1',
				headRevisionId: 'rev-copy-1',
			}),
		);

		const copied = await client.copyFile('orig-id', 'note (conflict Mac 2026).md', 'parent-1');

		expect(mocks.requestUrl).toHaveBeenCalledTimes(1);
		const req = mocks.requestUrl.mock.calls[0]?.[0] as {
			url: string;
			method: string;
			contentType: string;
			body: string;
		};
		expect(req.method).toBe('POST');
		expect(req.url).toContain('/drive/v3/files/orig-id/copy?fields=');
		expect(req.url).toContain('md5Checksum');
		expect(req.url).toContain('version');
		expect(req.url).toContain('headRevisionId');
		expect(req.contentType).toBe('application/json');
		expect(JSON.parse(req.body)).toEqual({
			name: 'note (conflict Mac 2026).md',
			parents: ['parent-1'],
		});
		expect(copied).toEqual({
			id: 'copy-id',
			name: 'note (conflict Mac 2026).md',
			parentId: 'parent-1',
			type: 'file',
			md5: '76e28362a05f4ea3a3f158f3c8c4eaa9',
			modifiedTime: '2027-01-02T04:18:52.858Z',
			size: 9,
			trashed: false,
			version: '1',
			headRevisionId: 'rev-copy-1',
		});
	});

	it.each([
		['missing id', { id: '', name: 'copy.md', parents: ['p1'], mimeType: 'text/markdown', md5Checksum: 'aaa' }],
		['same id as source', { id: 'orig-id', name: 'copy.md', parents: ['p1'], mimeType: 'text/markdown', md5Checksum: 'aaa' }],
		['trashed copy', { id: 'copy-id', name: 'copy.md', parents: ['p1'], mimeType: 'text/markdown', md5Checksum: 'aaa', trashed: true }],
	])('rejects invalid copyFile response (%s)', async (_label, payload) => {
		const client = new GoogleDriveClient({
			getAccessToken: async () => 'token',
		} as unknown as GoogleAuthManager);
		mocks.requestUrl.mockResolvedValueOnce(makeResponse(200, payload));
		await expect(client.copyFile('orig-id', 'copy.md', 'p1')).rejects.toThrow(/copy/i);
	});

	it('does not blindly retry copyFile on uncertain network errors or 500 to avoid duplicate copies, while still retrying 429', async () => {
		vi.useFakeTimers();
		vi.stubGlobal('window', globalThis);
		try {
			const client = new GoogleDriveClient({
				getAccessToken: async () => 'token',
			} as unknown as GoogleAuthManager);

			// Uncertain network drop: must NOT retry
			mocks.requestUrl.mockRejectedValueOnce(new Error('socket hang up'));
			await expect(client.copyFile('orig-id', 'copy.md', 'p1')).rejects.toThrow('socket hang up');
			expect(mocks.requestUrl).toHaveBeenCalledTimes(1);

			// 500 server error: must NOT retry
			mocks.requestUrl.mockReset();
			mocks.requestUrl.mockResolvedValueOnce(makeResponse(500, {}, 'Internal error'));
			await expect(client.copyFile('orig-id', 'copy.md', 'p1')).rejects.toThrow(/500/);
			expect(mocks.requestUrl).toHaveBeenCalledTimes(1);

			// 429 rate limit: safe to retry
			mocks.requestUrl.mockReset();
			mocks.requestUrl
				.mockResolvedValueOnce(makeResponse(429, {}, 'Rate limit', { 'retry-after': '1' }))
				.mockResolvedValueOnce(
					makeResponse(200, {
						id: 'copy-id',
						name: 'copy.md',
						parents: ['p1'],
						mimeType: 'text/markdown',
						md5Checksum: 'aaa',
						size: '3',
						trashed: false,
					}),
				);
			const pending = client.copyFile('orig-id', 'copy.md', 'p1');
			await vi.runAllTimersAsync();
			expect((await pending).id).toBe('copy-id');
			expect(mocks.requestUrl).toHaveBeenCalledTimes(2);
		} finally {
			vi.unstubAllGlobals();
			vi.useRealTimers();
		}
	});
});

describe('drive.file single-query listSubtree with automatic BFS fallback (#43)', () => {
	beforeEach(() => {
		mocks.requestUrl.mockReset();
	});

	const makeClient = () =>
		new GoogleDriveClient({
			getAccessToken: async () => 'token',
		} as unknown as GoogleAuthManager);

	it('lists a 337-item depth-3 vault in 1 files.list call under flatScope and excludes items outside root', async () => {
		// Build 30 folders across depth 1..3 and 307 files (337 items total) plus root itself + 20 foreign items
		const files: Array<Record<string, unknown>> = [
			{ id: 'root-vault', name: 'Vault', parents: ['my-drive'], mimeType: DRIVE_FOLDER_MIME },
			{ id: 'foreign-root', name: 'OtherVault', parents: ['my-drive'], mimeType: DRIVE_FOLDER_MIME },
		];
		for (let i = 0; i < 19; i++) {
			files.push({
				id: `foreign-${i}`,
				name: `other-${i}.md`,
				parents: ['foreign-root'],
				mimeType: 'text/markdown',
				md5Checksum: 'fff',
				size: '3',
				modifiedTime: '2026-01-01T00:00:00Z',
			});
		}
		// 10 depth-1 folders, 10 depth-2 folders, 10 depth-3 folders = 30 folders
		for (let i = 0; i < 10; i++) {
			files.push({
				id: `d1-${i}`,
				name: `dir1-${i}`,
				parents: ['root-vault'],
				mimeType: DRIVE_FOLDER_MIME,
				modifiedTime: '2026-01-01T00:00:00Z',
			});
			files.push({
				id: `d2-${i}`,
				name: `dir2-${i}`,
				parents: [`d1-${i}`],
				mimeType: DRIVE_FOLDER_MIME,
				modifiedTime: '2026-01-01T00:00:00Z',
			});
			files.push({
				id: `d3-${i}`,
				name: `dir3-${i}`,
				parents: [`d2-${i}`],
				mimeType: DRIVE_FOLDER_MIME,
				modifiedTime: '2026-01-01T00:00:00Z',
			});
		}
		// 307 files distributed across depth 1..3 (reverse parent order too to prove order-independence)
		for (let i = 0; i < 307; i++) {
			const bucket = i % 10;
			const parent = i % 3 === 0 ? `d3-${bucket}` : i % 3 === 1 ? `d2-${bucket}` : `d1-${bucket}`;
			files.push({
				id: `file-${i}`,
				name: `note-${i}.md`,
				parents: [parent],
				mimeType: 'text/markdown',
				md5Checksum: 'abc',
				size: '10',
				modifiedTime: '2026-01-01T00:00:00Z',
			});
		}

		mocks.requestUrl.mockResolvedValueOnce(makeResponse(200, { files }));

		const client = makeClient();
		const nodes = await client.listSubtree('root-vault', { flatScope: true });

		expect(mocks.requestUrl).toHaveBeenCalledTimes(1);
		const url = new URL((mocks.requestUrl.mock.calls[0]?.[0] as { url: string }).url);
		expect(url.pathname).toBe('/drive/v3/files');
		expect(url.searchParams.get('q')).toBe('trashed=false');
		expect(url.searchParams.get('pageSize')).toBe('1000');
		expect(url.searchParams.get('spaces')).toBe('drive');

		expect(Object.keys(nodes)).toHaveLength(337);
		expect(nodes['root-vault']).toBeUndefined();
		expect(nodes['foreign-root']).toBeUndefined();
		expect(nodes['foreign-0']).toBeUndefined();
		expect(nodes['d3-9']?.parentId).toBe('d2-9');
		expect(nodes['file-0']?.parentId).toBe('d3-0');
	});

	it('continues flat pagination when <=50% of page 1 lies outside root and links cross-page parents', async () => {
		mocks.requestUrl
			.mockResolvedValueOnce(
				makeResponse(200, {
					nextPageToken: 'page-2',
					files: [
						{ id: 'd1', name: 'A', parents: ['root-vault'], mimeType: DRIVE_FOLDER_MIME },
						{ id: 'f1', name: 'a.md', parents: ['d1'], mimeType: 'text/markdown', md5Checksum: '1', size: '1' },
						{ id: 'f2', name: 'b.md', parents: ['d1'], mimeType: 'text/markdown', md5Checksum: '2', size: '1' },
						// Parent d2 arrives on page 2
						{ id: 'f3', name: 'c.md', parents: ['d2'], mimeType: 'text/markdown', md5Checksum: '3', size: '1' },
						// 1 unrelated item (2/5 = 40% outside <= 50%)
						{ id: 'other', name: 'x.md', parents: ['foreign'], mimeType: 'text/markdown', md5Checksum: '9', size: '1' },
					],
				}),
			)
			.mockResolvedValueOnce(
				makeResponse(200, {
					files: [
						{ id: 'd2', name: 'B', parents: ['root-vault'], mimeType: DRIVE_FOLDER_MIME },
					],
				}),
			);

		const client = makeClient();
		const nodes = await client.listSubtree('root-vault', { flatScope: true });

		expect(mocks.requestUrl).toHaveBeenCalledTimes(2);
		const page2Url = new URL((mocks.requestUrl.mock.calls[1]?.[0] as { url: string }).url);
		expect(page2Url.searchParams.get('pageToken')).toBe('page-2');
		expect(Object.keys(nodes).sort()).toEqual(['d1', 'd2', 'f1', 'f2', 'f3']);
	});

	it('aborts flat pagination and falls back to parent-batched BFS when >50% of page 1 lies outside root', async () => {
		// Page 1 has nextPageToken and 7 foreign items (including a foreign subtree) vs 2 vault items (>50% outside)
		mocks.requestUrl
			.mockResolvedValueOnce(
				makeResponse(200, {
					nextPageToken: 'page-2-should-not-be-fetched',
					files: [
						{ id: 'vault-dir', name: 'Notes', parents: ['root-vault'], mimeType: DRIVE_FOLDER_MIME },
						{ id: 'vault-f1', name: 'a.md', parents: ['vault-dir'], mimeType: 'text/markdown', md5Checksum: '1', size: '1' },
						{ id: 'other-root', name: 'OtherVault', parents: ['my-drive'], mimeType: DRIVE_FOLDER_MIME },
						{ id: 'other-1', name: '1.md', parents: ['other-root'], mimeType: 'text/markdown' },
						{ id: 'other-2', name: '2.md', parents: ['other-root'], mimeType: 'text/markdown' },
						{ id: 'other-3', name: '3.md', parents: ['other-root'], mimeType: 'text/markdown' },
						{ id: 'other-4', name: '4.md', parents: ['other-root'], mimeType: 'text/markdown' },
						{ id: 'other-5', name: '5.md', parents: ['other-root'], mimeType: 'text/markdown' },
						{ id: 'other-6', name: '6.md', parents: ['other-root'], mimeType: 'text/markdown' },
					],
				}),
			)
			// BFS round 1: children of root-vault
			.mockResolvedValueOnce(
				makeResponse(200, {
					files: [{ id: 'vault-dir', name: 'Notes', parents: ['root-vault'], mimeType: DRIVE_FOLDER_MIME }],
				}),
			)
			// BFS round 2: children of vault-dir
			.mockResolvedValueOnce(
				makeResponse(200, {
					files: [{ id: 'vault-f1', name: 'a.md', parents: ['vault-dir'], mimeType: 'text/markdown', md5Checksum: '1', size: '1' }],
				}),
			);

		const client = makeClient();
		const nodes = await client.listSubtree('root-vault', { flatScope: true });

		expect(mocks.requestUrl).toHaveBeenCalledTimes(3);
		const bfs1Url = new URL((mocks.requestUrl.mock.calls[1]?.[0] as { url: string }).url);
		expect(bfs1Url.searchParams.get('q')).toContain("'root-vault' in parents");
		expect(bfs1Url.searchParams.get('pageToken')).toBeNull();
		expect(Object.keys(nodes).sort()).toEqual(['vault-dir', 'vault-f1']);
	});

	it('throws on incompleteSearch during flatScope listing', async () => {
		mocks.requestUrl.mockResolvedValueOnce(makeResponse(200, { incompleteSearch: true, files: [] }));
		const client = makeClient();
		await expect(client.listSubtree('root-vault', { flatScope: true })).rejects.toThrow(/Incomplete Drive/);
	});

	it('notifies rate-limit handler on HTTP 429 and retryable 403 while honoring Retry-After', async () => {
		vi.useFakeTimers();
		vi.stubGlobal('window', globalThis);
		try {
			const onRateLimit = vi.fn();
			const client = makeClient();
			client.setRateLimitHandler(onRateLimit);

			mocks.requestUrl
				.mockResolvedValueOnce(makeResponse(429, {}, 'Too Many Requests', { 'Retry-After': '1' }))
				.mockResolvedValueOnce(
					makeResponse(403, {}, '{"error":{"errors":[{"reason":"userRateLimitExceeded"}]}}'),
				)
				.mockResolvedValueOnce(makeResponse(200, { startPageToken: '99' }));

			const promise = client.getStartPageToken();
			await vi.runAllTimersAsync();
			expect(await promise).toBe('99');
			expect(onRateLimit).toHaveBeenCalledTimes(2);
			expect(mocks.requestUrl).toHaveBeenCalledTimes(3);
		} finally {
			vi.unstubAllGlobals();
			vi.useRealTimers();
		}
	});
});
