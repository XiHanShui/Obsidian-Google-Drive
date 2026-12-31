import type { RequestUrlResponse } from 'obsidian';
import type { DriveApiFile } from './tree';

const CHUNK = 2 * 1024 * 1024;

// 超时后先查询会话。308 只以服务端实际确认的 Range 为准。
export async function sendChunks(
	content: ArrayBuffer,
	send: (range: string, body: ArrayBuffer) => Promise<RequestUrlResponse>,
): Promise<DriveApiFile> {
	const total = content.byteLength;
	let offset = 0;
	let stalls = 0;
	while (offset < total) {
		const end = Math.min(offset + CHUNK, total);
		let response: RequestUrlResponse;
		try {
			response = await send(
				'bytes ' + offset + '-' + (end - 1) + '/' + total,
				content.slice(offset, end),
			);
		} catch (error) {
			if (
				error instanceof Error &&
				(error.name === 'AbortError' ||
					('status' in error && Number(error.status) < 500 && error.status !== 429))
			)
				throw error;
			response = await send('bytes */' + total, new ArrayBuffer(0));
		}
		if (response.status === 200 || response.status === 201) {
			const file = response.json as DriveApiFile;
			if (!file.id) throw new Error('Missing uploaded file ID.');
			return file;
		}
		if (response.status !== 308) throw new Error('Unexpected upload response.');
		const range = response.headers.range ?? response.headers.Range;
		const match = range && /^bytes=0-(\d+)$/.exec(range);
		const next = range ? (match ? Number(match[1]) + 1 : -1) : 0;
		if (next < 0 || next > end || next >= total) throw new Error('Invalid upload range.');
		stalls = next <= offset ? stalls + 1 : 0;
		if (stalls > 3) throw new Error('Upload stalled.');
		offset = next;
	}
	throw new Error('Upload did not complete.');
}
