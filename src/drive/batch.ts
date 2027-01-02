export const DRIVE_BATCH_MAX_SIZE = 50;

export interface BatchRequestItem {
	contentId: string;
	method: 'GET' | 'POST' | 'PATCH' | 'DELETE';
	path: string;
	body?: unknown;
}

export interface ParsedBatchPart {
	contentId: string;
	status: number;
	headers: Record<string, string>;
	text: string;
	json?: unknown;
}

function readHeaderCaseInsensitive(
	headers: Record<string, string> | undefined,
	name: string,
): string | undefined {
	if (!headers) return undefined;
	const target = name.toLowerCase();
	for (const key of Object.keys(headers)) {
		if (key.toLowerCase() === target) return headers[key];
	}
	return undefined;
}

export function extractMultipartBoundary(
	headers: Record<string, string> | undefined,
): string {
	const contentType = readHeaderCaseInsensitive(headers, 'content-type') ?? '';
	const match = contentType.match(/boundary=(?:"([^"]+)"|([^\s;]+))/i);
	const boundary = match?.[1] ?? match?.[2];
	if (!boundary) {
		throw new Error('Drive batch response missing multipart boundary.');
	}
	return boundary;
}

/**
 * 组装零依赖 multipart/mixed Drive Batch 请求体（CRLF 分隔，禁止媒体上传/下载端点）。
 */
export function buildBatchRequestBody(
	items: readonly BatchRequestItem[],
	boundary: string,
): string {
	const parts: string[] = [];
	for (const item of items) {
		const normalizedPath = item.path.startsWith('/') ? item.path : `/${item.path}`;
		if (/^\/upload\//i.test(normalizedPath) || /[?&]alt=media(?:&|$)/i.test(normalizedPath)) {
			throw new Error(`Drive batch API does not permit media endpoints: ${normalizedPath}`);
		}
		const lines = [
			`--${boundary}`,
			'Content-Type: application/http',
			`Content-ID: <${item.contentId}>`,
			'',
			`${item.method} ${normalizedPath} HTTP/1.1`,
		];
		if (item.body !== undefined) {
			lines.push('Content-Type: application/json; charset=UTF-8', '', JSON.stringify(item.body));
		} else {
			lines.push('');
		}
		parts.push(lines.join('\r\n'));
	}
	return `${parts.join('\r\n')}\r\n--${boundary}--\r\n`;
}

function splitHeadBody(text: string): [string, string] {
	const crlf = text.indexOf('\r\n\r\n');
	const lf = text.indexOf('\n\n');
	if (crlf !== -1 && (lf === -1 || crlf < lf)) {
		return [text.slice(0, crlf), text.slice(crlf + 4)];
	}
	if (lf !== -1) {
		return [text.slice(0, lf), text.slice(lf + 2)];
	}
	return [text, ''];
}

function parseHeaders(block: string): Record<string, string> {
	const headers: Record<string, string> = {};
	for (const line of block.split(/\r?\n/)) {
		const colon = line.indexOf(':');
		if (colon <= 0) continue;
		const key = line.slice(0, colon).trim().toLowerCase();
		const value = line.slice(colon + 1).trim();
		if (key) headers[key] = value;
	}
	return headers;
}

/**
 * 解析 Google Drive multipart/mixed 批处理响应，按 Content-ID 归位并独立解析每个子响应。
 */
export function parseBatchResponse(
	headers: Record<string, string> | undefined,
	rawBody: string,
): Map<string, ParsedBatchPart> {
	const boundary = extractMultipartBoundary(headers);
	const delimiter = `--${boundary}`;
	const rawParts = rawBody.split(delimiter);
	const result = new Map<string, ParsedBatchPart>();

	for (let i = 1; i < rawParts.length; i++) {
		let chunk = rawParts[i] ?? '';
		if (chunk.startsWith('--')) break;
		chunk = chunk.replace(/^\r?\n/, '').replace(/\r?\n$/, '');
		if (!chunk.trim()) continue;

		const [outerHead, innerRaw] = splitHeadBody(chunk);
		const outerHeaders = parseHeaders(outerHead);
		const rawId = (outerHeaders['content-id'] ?? '').replace(/^<|>$/g, '').trim();
		const contentId = rawId.replace(/^response-/i, '');
		if (!contentId) continue;

		const [innerHead, innerBody] = splitHeadBody(innerRaw);
		const innerLines = innerHead.split(/\r?\n/).filter((line) => line.length > 0);
		const statusMatch = innerLines[0]?.match(/^HTTP\/\d(?:\.\d)?\s+(\d{3})/i);
		if (!statusMatch) continue;

		const status = Number(statusMatch[1]);
		const innerHeaders = parseHeaders(innerLines.slice(1).join('\n'));
		let json: unknown;
		const trimmed = innerBody.trim();
		if (trimmed) {
			try {
				json = JSON.parse(trimmed);
			} catch {
				// 保留原始文本供错误或限流诊断使用。
			}
		}

		result.set(contentId, {
			contentId,
			status,
			headers: innerHeaders,
			text: innerBody,
			json,
		});
	}

	return result;
}
