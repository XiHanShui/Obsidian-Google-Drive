import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
	requestUrl: vi.fn(),
}));

vi.mock('obsidian', () => ({
	Platform: { isDesktopApp: true },
	requestUrl: mocks.requestUrl,
}));

import type { GoogleAuthManager } from '../src/drive/auth';
import {
	buildBatchRequestBody,
	extractMultipartBoundary,
	parseBatchResponse,
} from '../src/drive/batch';
import { DRIVE_FOLDER_MIME, DriveApiError, DriveIdPool, GoogleDriveClient } from '../src/drive/client';

function buildMockBatchResponse(
	boundary: string,
	parts: Array<{
		contentId: string;
		status: number;
		statusText?: string;
		headers?: Record<string, string>;
		body?: unknown;
	}>,
	eol = '\r\n',
): string {
	const chunks = parts.map((part) => {
		const extraHeaders = Object.entries(part.headers ?? {})
			.map(([k, v]) => `${k}: ${v}`)
			.join(eol);
		const jsonText = part.body === undefined ? '' : typeof part.body === 'string' ? part.body : JSON.stringify(part.body);
		const innerHead = [
			`HTTP/1.1 ${part.status} ${part.statusText ?? (part.status === 200 ? 'OK' : 'Error')}`,
			'Content-Type: application/json; charset=UTF-8',
			...(extraHeaders ? [extraHeaders] : []),
		].join(eol);
		return [
			`--${boundary}`,
			'Content-Type: application/http',
			`Content-ID: <response-${part.contentId}>`,
			'',
			innerHead,
			'',
			jsonText,
		].join(eol);
	});
	return `${chunks.join(eol)}${eol}--${boundary}--${eol}`;
}

describe('Drive Batch API framing & parser (#43)', () => {
	it('builds exact CRLF multipart/mixed request matching live API contract', () => {
		const body = buildBatchRequestBody(
			[
				{
					contentId: 'item-0',
					method: 'POST',
					path: '/drive/v3/files?fields=id%2Cname',
					body: { id: 'f-1', name: 'Dir 1', mimeType: DRIVE_FOLDER_MIME, parents: ['root'] },
				},
				{
					contentId: 'item-1',
					method: 'GET',
					path: '/drive/v3/files/f-2?fields=id',
				},
			],
			'batch_req_123',
		);

		expect(body).toContain(
			'--batch_req_123\r\nContent-Type: application/http\r\nContent-ID: <item-0>\r\n\r\nPOST /drive/v3/files?fields=id%2Cname HTTP/1.1\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n{"id":"f-1","name":"Dir 1","mimeType":"application/vnd.google-apps.folder","parents":["root"]}\r\n',
		);
		expect(body).toContain(
			'--batch_req_123\r\nContent-Type: application/http\r\nContent-ID: <item-1>\r\n\r\nGET /drive/v3/files/f-2?fields=id HTTP/1.1\r\n\r\n',
		);
		expect(body.endsWith('--batch_req_123--\r\n')).toBe(true);
	});

	it('rejects media upload and alt=media download paths in batch requests', () => {
		expect(() =>
			buildBatchRequestBody(
				[{ contentId: 'item-0', method: 'POST', path: '/upload/drive/v3/files?uploadType=multipart' }],
				'b',
			),
		).toThrow(/media/i);
		expect(() =>
			buildBatchRequestBody(
				[{ contentId: 'item-0', method: 'GET', path: '/drive/v3/files/abc?alt=media' }],
				'b',
			),
		).toThrow(/media/i);
	});

	it('parses unquoted and quoted boundaries, out-of-order Content-IDs, Title-Case headers, and mixed statuses', () => {
		expect(extractMultipartBoundary({ 'Content-Type': 'multipart/mixed; boundary=batch_CfwzpxaNCANFOak' })).toBe(
			'batch_CfwzpxaNCANFOak',
		);
		expect(extractMultipartBoundary({ 'content-type': 'multipart/mixed; boundary="batch_quoted_1"' })).toBe(
			'batch_quoted_1',
		);

		const raw = buildMockBatchResponse(
			'batch_51kwXgmlkrXTuRrAyTN99c9_nTx6h_Yq',
			[
				{
					contentId: 'item-2',
					status: 404,
					statusText: 'Not Found',
					body: { error: { code: 404, message: 'File not found: bad-id.' } },
				},
				{
					contentId: 'item-0',
					status: 200,
					headers: { 'Cache-Control': 'no-cache' },
					body: { id: 'dir-1', name: 'batch-dir-1', mimeType: DRIVE_FOLDER_MIME, parents: ['root'], trashed: false },
				},
				{
					contentId: 'item-1',
					status: 429,
					statusText: 'Too Many Requests',
					headers: { 'Retry-After': '2' },
					body: { error: { code: 429, message: 'Rate Limit Exceeded' } },
				},
			],
		);

		const parsed = parseBatchResponse(
			{ 'Content-Type': 'multipart/mixed; boundary=batch_51kwXgmlkrXTuRrAyTN99c9_nTx6h_Yq' },
			raw,
		);

		expect(parsed.size).toBe(3);
		expect(parsed.get('item-0')).toMatchObject({
			status: 200,
			json: { id: 'dir-1', name: 'batch-dir-1' },
		});
		expect(parsed.get('item-1')).toMatchObject({
			status: 429,
			headers: { 'retry-after': '2' },
		});
		expect(parsed.get('item-2')).toMatchObject({
			status: 404,
			json: { error: { code: 404 } },
		});
	});
});

describe('GoogleDriveClient Drive Batch operations (#43)', () => {
	beforeEach(() => {
		mocks.requestUrl.mockReset();
	});

	const makeClient = (ids: string[] = Array.from({ length: 100 }, (_, i) => `gen-${i}`)) => {
		const pool = new DriveIdPool();
		const auth = {
			getAccessToken: async () => 'tok',
			getCredentialFingerprint: () => 'fp',
		} as unknown as GoogleAuthManager;
		// Pre-seed pool cleanly via next() only when needed, or mock generateIds
		const client = new GoogleDriveClient(auth, undefined, pool);
		return { client, ids };
	};

	it('batches creating 30 folders into 1 POST /batch/drive/v3 request and chunks >50 at 50', async () => {
		const { client } = makeClient();
		const allIds = Array.from({ length: 60 }, (_, i) => `id-${i}`);

		mocks.requestUrl
			// 1 generateIds call refills 60 IDs
			.mockResolvedValueOnce({ status: 200, headers: {}, json: { ids: allIds }, text: '' })
			// 1 batch request for 30 folders
			.mockImplementationOnce(async (req: { url: string; method: string; body: string; contentType: string }) => {
				expect(req.method).toBe('POST');
				expect(new URL(req.url).pathname).toBe('/batch/drive/v3');
				expect(req.contentType).toMatch(/^multipart\/mixed; boundary=/);
				const reqBoundary = extractMultipartBoundary({ 'content-type': req.contentType });
				const reqParts = req.body.split(`--${reqBoundary}`).slice(1, -1);
				expect(reqParts).toHaveLength(30);

				const respParts = reqParts.map((part, idx) => {
					const jsonStr = part.split('\r\n\r\n')[2]!.trim();
					const payload = JSON.parse(jsonStr) as { id: string; name: string; parents: string[] };
					return {
						contentId: `item-${idx}`,
						status: 200,
						body: {
							id: payload.id,
							name: payload.name,
							mimeType: DRIVE_FOLDER_MIME,
							parents: payload.parents,
							trashed: false,
							modifiedTime: '2026-01-01T00:00:00Z',
						},
					};
				});
				return {
					status: 200,
					headers: { 'Content-Type': 'multipart/mixed; boundary=batch_resp_1' },
					text: buildMockBatchResponse('batch_resp_1', respParts),
					json: {},
				};
			});

		const folders = Array.from({ length: 30 }, (_, i) => ({ name: `dir-${i}`, parentId: 'root' }));
		const results = await client.batchCreateFolders(folders);

		expect(results).toHaveLength(30);
		expect(results.every((r) => r.ok && r.node?.type === 'folder')).toBe(true);
		const batchCalls = mocks.requestUrl.mock.calls.filter(([r]) =>
			(r as { url: string }).url.includes('/batch/drive/v3'),
		);
		expect(batchCalls).toHaveLength(1);

		// Chunking >50 folders splits into 50 + 5 = 2 batch requests
		mocks.requestUrl.mockReset();
		const chunkSizes: number[] = [];
		mocks.requestUrl
			.mockResolvedValueOnce({
				status: 200,
				headers: {},
				json: { ids: Array.from({ length: 100 }, (_, i) => `c-id-${i}`) },
				text: '',
			})
			.mockImplementation(async (req: { body: string; contentType: string }) => {
				const reqBoundary = extractMultipartBoundary({ 'content-type': req.contentType });
				const reqParts = req.body.split(`--${reqBoundary}`).slice(1, -1);
				chunkSizes.push(reqParts.length);
				const respParts = reqParts.map((part, idx) => {
					const payload = JSON.parse(part.split('\r\n\r\n')[2]!.trim()) as {
						id: string;
						name: string;
						parents: string[];
					};
					return {
						contentId: `item-${idx}`,
						status: 200,
						body: {
							id: payload.id,
							name: payload.name,
							mimeType: DRIVE_FOLDER_MIME,
							parents: payload.parents,
							trashed: false,
						},
					};
				});
				return {
					status: 200,
					headers: { 'Content-Type': 'multipart/mixed; boundary=batch_chunk' },
					text: buildMockBatchResponse('batch_chunk', respParts),
					json: {},
				};
			});

		const chunked = await client.batchCreateFolders(
			Array.from({ length: 55 }, (_, i) => ({ name: `chunk-${i}`, parentId: 'root' })),
		);
		expect(chunked).toHaveLength(55);
		expect(chunked.every((r) => r.ok)).toBe(true);
		expect(chunkSizes).toEqual([50, 5]);
	});

	it('batches moving 20 files into 1 POST /batch/drive/v3 request', async () => {
		const { client } = makeClient();
		mocks.requestUrl.mockImplementationOnce(async (req: { url: string; body: string; contentType: string }) => {
			expect(new URL(req.url).pathname).toBe('/batch/drive/v3');
			const reqBoundary = extractMultipartBoundary({ 'content-type': req.contentType });
			const reqParts = req.body.split(`--${reqBoundary}`).slice(1, -1);
			expect(reqParts).toHaveLength(20);
			const respParts = reqParts.map((_, idx) => ({
				contentId: `item-${idx}`,
				status: 200,
				body: {
					id: `file-${idx}`,
					name: `renamed-${idx}.md`,
					mimeType: 'text/markdown',
					parents: ['dest-dir'],
					md5Checksum: 'abc',
					size: '10',
					trashed: false,
					modifiedTime: '2026-01-01T00:00:00Z',
				},
			}));
			return {
				status: 200,
				headers: { 'Content-Type': 'multipart/mixed; boundary=batch_move_1' },
				text: buildMockBatchResponse('batch_move_1', respParts),
				json: {},
			};
		});

		const moves = Array.from({ length: 20 }, (_, i) => ({
			fileId: `file-${i}`,
			name: `renamed-${i}.md`,
			addParentId: 'dest-dir',
			removeParentId: 'src-dir',
		}));
		const results = await client.batchMoveOrRename(moves);
		expect(results).toHaveLength(20);
		expect(results.every((r) => r.ok && r.node?.parentId === 'dest-dir')).toBe(true);
		expect(mocks.requestUrl).toHaveBeenCalledTimes(1);
	});

	it('retries only the 429 part in a mixed 200 + 429 + 404 batch without duplicating succeeded items', async () => {
		vi.useFakeTimers();
		vi.stubGlobal('window', globalThis);
		try {
			const { client } = makeClient();
			const onRateLimit = vi.fn();
			client.setRateLimitHandler(onRateLimit);

			const seenBatchPartIds: string[][] = [];
			mocks.requestUrl
				// Round 1: item-0 -> 200, item-1 -> 429, item-2 -> 404
				.mockImplementationOnce(async (req: { body: string; contentType: string }) => {
					const ids = [...req.body.matchAll(/Content-ID: <([^>]+)>/g)].map((m) => m[1]!);
					seenBatchPartIds.push(ids);
					return {
						status: 200,
						headers: { 'Content-Type': 'multipart/mixed; boundary=batch_r1' },
						text: buildMockBatchResponse('batch_r1', [
							{ contentId: 'item-0', status: 200, body: { id: 'f0', trashed: true } },
							{
								contentId: 'item-1',
								status: 429,
								headers: { 'Retry-After': '1' },
								body: { error: { code: 429, message: 'Rate limit' } },
							},
							{
								contentId: 'item-2',
								status: 404,
								body: { error: { code: 404, message: 'Not found' } },
							},
						]),
						json: {},
					};
				})
				// Round 2: ONLY item-1 is retried -> 200
				.mockImplementationOnce(async (req: { body: string; contentType: string }) => {
					const ids = [...req.body.matchAll(/Content-ID: <([^>]+)>/g)].map((m) => m[1]!);
					seenBatchPartIds.push(ids);
					return {
						status: 200,
						headers: { 'Content-Type': 'multipart/mixed; boundary=batch_r2' },
						text: buildMockBatchResponse('batch_r2', [
							{ contentId: 'item-1', status: 200, body: { id: 'f1', trashed: true } },
						]),
						json: {},
					};
				});

			const promise = client.batchTrashFiles(['f0', 'f1', 'f2']);
			await vi.runAllTimersAsync();
			const results = await promise;

			expect(seenBatchPartIds).toEqual([['item-0', 'item-1', 'item-2'], ['item-1']]);
			expect(onRateLimit).toHaveBeenCalledTimes(1);
			expect(results[0]).toMatchObject({ ok: true });
			expect(results[1]).toMatchObject({ ok: true });
			expect(results[2]).toMatchObject({ ok: false, status: 404 });
			expect(results[2]?.error).toBeInstanceOf(DriveApiError);
			expect((results[2]?.error as DriveApiError).status).toBe(404);
		} finally {
			vi.unstubAllGlobals();
			vi.useRealTimers();
		}
	});

	it('recovers idempotently via createId GET when a retried folder creation returns 409', async () => {
		vi.useFakeTimers();
		vi.stubGlobal('window', globalThis);
		try {
			const { client } = makeClient();
			mocks.requestUrl
				.mockResolvedValueOnce({ status: 200, headers: {}, json: { ids: ['pre-2', 'pre-1'] }, text: '' })
				// Round 1: item-0 succeeds, item-1 gets 503
				.mockResolvedValueOnce({
					status: 200,
					headers: { 'Content-Type': 'multipart/mixed; boundary=batch_c1' },
					text: buildMockBatchResponse('batch_c1', [
						{
							contentId: 'item-0',
							status: 200,
							body: { id: 'pre-1', name: 'A', mimeType: DRIVE_FOLDER_MIME, parents: ['root'], trashed: false },
						},
						{ contentId: 'item-1', status: 503, body: { error: { code: 503 } } },
					]),
					json: {},
				})
				// Round 2: item-1 returns 409 because it actually succeeded on round 1!
				.mockResolvedValueOnce({
					status: 200,
					headers: { 'Content-Type': 'multipart/mixed; boundary=batch_c2' },
					text: buildMockBatchResponse('batch_c2', [
						{ contentId: 'item-1', status: 409, body: { error: { code: 409 } } },
					]),
					json: {},
				})
				// Recovery GET for pre-2
				.mockResolvedValueOnce({
					status: 200,
					headers: {},
					json: { id: 'pre-2', name: 'B', mimeType: DRIVE_FOLDER_MIME, parents: ['root'], trashed: false },
					text: '',
				});

			const promise = client.batchCreateFolders([
				{ name: 'A', parentId: 'root' },
				{ name: 'B', parentId: 'root' },
			]);
			await vi.runAllTimersAsync();
			const results = await promise;

			expect(results[0]?.ok).toBe(true);
			expect(results[0]?.node?.id).toBe('pre-1');
			expect(results[1]?.ok).toBe(true);
			expect(results[1]?.node?.id).toBe('pre-2');
		} finally {
			vi.unstubAllGlobals();
			vi.useRealTimers();
		}
	});

	it('retries outer transient batch errors inside executeBatchChunk so 409 createId recovery works', async () => {
		vi.useFakeTimers();
		vi.stubGlobal('window', globalThis);
		try {
			const { client } = makeClient();
			mocks.requestUrl
				.mockResolvedValueOnce({ status: 200, headers: {}, json: { ids: ['pre-2', 'pre-1'] }, text: '' })
				// Outer POST fails with transient network error after Drive already processed item-0
				.mockRejectedValueOnce(new Error('socket hang up'))
				// Retry outer POST returns 409 for item-0 and 200 for item-1
				.mockResolvedValueOnce({
					status: 200,
					headers: { 'Content-Type': 'multipart/mixed; boundary=batch_outer_retry' },
					text: buildMockBatchResponse('batch_outer_retry', [
						{ contentId: 'item-0', status: 409, body: { error: { code: 409 } } },
						{
							contentId: 'item-1',
							status: 200,
							body: { id: 'pre-2', name: 'B', mimeType: DRIVE_FOLDER_MIME, parents: ['root'], trashed: false },
						},
					]),
					json: {},
				})
				// Recovery GET for pre-1
				.mockResolvedValueOnce({
					status: 200,
					headers: {},
					json: { id: 'pre-1', name: 'A', mimeType: DRIVE_FOLDER_MIME, parents: ['root'], trashed: false },
					text: '',
				});

			const promise = client.batchCreateFolders([
				{ name: 'A', parentId: 'root' },
				{ name: 'B', parentId: 'root' },
			]);
			await vi.runAllTimersAsync();
			const results = await promise;

			expect(results[0]?.ok).toBe(true);
			expect(results[0]?.node?.id).toBe('pre-1');
			expect(results[1]?.ok).toBe(true);
			expect(results[1]?.node?.id).toBe('pre-2');
		} finally {
			vi.unstubAllGlobals();
			vi.useRealTimers();
		}
	});

	it('isolates per-item 409 recovery GET failures without aborting succeeded siblings', async () => {
		vi.useFakeTimers();
		vi.stubGlobal('window', globalThis);
		try {
			const { client } = makeClient();
			mocks.requestUrl
				.mockResolvedValueOnce({ status: 200, headers: {}, json: { ids: ['pre-2', 'pre-1'] }, text: '' })
				// Round 1: item-0 -> 200, item-1 -> 503
				.mockResolvedValueOnce({
					status: 200,
					headers: { 'Content-Type': 'multipart/mixed; boundary=batch_iso_1' },
					text: buildMockBatchResponse('batch_iso_1', [
						{
							contentId: 'item-0',
							status: 200,
							body: { id: 'pre-1', name: 'A', mimeType: DRIVE_FOLDER_MIME, parents: ['root'], trashed: false },
						},
						{ contentId: 'item-1', status: 503, body: { error: { code: 503 } } },
					]),
					json: {},
				})
				// Round 2: item-1 -> 409
				.mockResolvedValueOnce({
					status: 200,
					headers: { 'Content-Type': 'multipart/mixed; boundary=batch_iso_2' },
					text: buildMockBatchResponse('batch_iso_2', [
						{ contentId: 'item-1', status: 409, body: { error: { code: 409 } } },
					]),
					json: {},
				})
				// Recovery GET for pre-2 fails with 404
				.mockResolvedValueOnce({
					status: 404,
					headers: {},
					text: 'Not found',
					json: {},
				});

			const promise = client.batchCreateFolders([
				{ name: 'A', parentId: 'root' },
				{ name: 'B', parentId: 'root' },
			]);
			await vi.runAllTimersAsync();
			const results = await promise;

			expect(results[0]?.ok).toBe(true);
			expect(results[0]?.node?.id).toBe('pre-1');
			expect(results[1]?.ok).toBe(false);
			expect(results[1]?.status).toBe(404);
			expect(results[1]?.error).toBeInstanceOf(DriveApiError);
		} finally {
			vi.unstubAllGlobals();
			vi.useRealTimers();
		}
	});

	it('populates every result slot even when a 401 sub-response occurs on the final retry attempt', async () => {
		vi.useFakeTimers();
		vi.stubGlobal('window', globalThis);
		try {
			const pool = new DriveIdPool();
			const getAccessToken = vi.fn(async (force?: boolean) => (force ? 'fresh-tok' : 'tok'));
			const auth = {
				getAccessToken,
				getCredentialFingerprint: () => 'fp',
			} as unknown as GoogleAuthManager;
			const client = new GoogleDriveClient(auth, undefined, pool);

			// Attempts 0..3 return 503 (exhausting MAX_RETRIES = 4), attempt 4 returns 401, refresh pass succeeds with 200
			for (let i = 0; i < 4; i++) {
				mocks.requestUrl.mockResolvedValueOnce({
					status: 200,
					headers: { 'Content-Type': `multipart/mixed; boundary=batch_503_${i}` },
					text: buildMockBatchResponse(`batch_503_${i}`, [
						{ contentId: 'item-0', status: 503, body: { error: { code: 503 } } },
					]),
					json: {},
				});
			}
			mocks.requestUrl
				.mockResolvedValueOnce({
					status: 200,
					headers: { 'Content-Type': 'multipart/mixed; boundary=batch_401' },
					text: buildMockBatchResponse('batch_401', [
						{ contentId: 'item-0', status: 401, body: { error: { code: 401 } } },
					]),
					json: {},
				})
				.mockResolvedValueOnce({
					status: 200,
					headers: { 'Content-Type': 'multipart/mixed; boundary=batch_200' },
					text: buildMockBatchResponse('batch_200', [
						{ contentId: 'item-0', status: 200, body: { id: 'f0', trashed: true } },
					]),
					json: {},
				});

			const promise = client.batchTrashFiles(['f0']);
			await vi.runAllTimersAsync();
			const results = await promise;

			expect(results).toHaveLength(1);
			expect(results[0]).toBeDefined();
			expect(results[0]?.ok).toBe(true);
			expect(getAccessToken).toHaveBeenCalledWith(true);
		} finally {
			vi.unstubAllGlobals();
			vi.useRealTimers();
		}
	});

	it('aborts backoff sleep immediately when AbortSignal fires during batch retry', async () => {
		vi.useFakeTimers();
		vi.stubGlobal('window', globalThis);
		try {
			const controller = new AbortController();
			const auth = {
				getAccessToken: async () => 'tok',
				getCredentialFingerprint: () => 'fp',
			} as unknown as GoogleAuthManager;
			const client = new GoogleDriveClient(auth, controller.signal, new DriveIdPool());

			mocks.requestUrl.mockResolvedValueOnce({
				status: 200,
				headers: { 'Content-Type': 'multipart/mixed; boundary=batch_abort' },
				text: buildMockBatchResponse('batch_abort', [
					{
						contentId: 'item-0',
						status: 429,
						headers: { 'Retry-After': '60' },
						body: { error: { code: 429 } },
					},
				]),
				json: {},
			});

			const promise = client.batchTrashFiles(['f0']);
			await Promise.resolve();
			await Promise.resolve();
			controller.abort(new Error('cancelled'));
			await expect(promise).rejects.toThrow('cancelled');
			expect(vi.getTimerCount()).toBe(0);
		} finally {
			vi.unstubAllGlobals();
			vi.useRealTimers();
		}
	});
});
