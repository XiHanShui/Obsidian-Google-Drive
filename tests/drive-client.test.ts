import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
	requestUrl: vi.fn(),
}));

vi.mock('obsidian', () => ({
	Platform: { isDesktopApp: true },
	requestUrl: mocks.requestUrl,
}));

import { GoogleAuthManager } from '../src/drive/auth';
import { buildMultipartRelatedBody, DRIVE_FOLDER_MIME, GoogleDriveClient } from '../src/drive/client';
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
