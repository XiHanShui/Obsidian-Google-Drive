import { requestUrl, type RequestUrlResponse } from 'obsidian';
import {
	buildBatchRequestBody,
	DRIVE_BATCH_MAX_SIZE,
	parseBatchResponse,
	type BatchRequestItem,
} from './batch';
import { sendChunks } from './resumable';
import type { RemoteNode } from '../types';
import { mapConcurrent, sleep } from '../utils/async';
import { GoogleAuthManager } from './auth';
import { DRIVE_FOLDER_MIME, sameRemote, toRemoteNode, type DriveApiFile, type DriveChangeItem } from './tree';

export { DRIVE_FOLDER_MIME, sameRemote, toRemoteNode, type DriveApiFile, type DriveChangeItem };

const DRIVE_API_BASE = 'https://www.googleapis.com/';
const FILE_FIELDS = 'id,name,parents,mimeType,md5Checksum,modifiedTime,size,trashed,version,headRevisionId';
const MULTIPART_LIMIT_BYTES = 5 * 1024 * 1024;
const MAX_RETRIES = 4;
const PARENT_QUERY_BATCH_SIZE = 20;
const GENERATE_IDS_BATCH_SIZE = 1000;

export class DriveApiError extends Error {
	readonly status: number;
	readonly body: string;

	constructor(message: string, status: number, body: string) {
		super(message);
		this.name = 'DriveApiError';
		this.status = status;
		this.body = body;
	}
}

export function escapeDriveQueryValue(value: string): string {
	return value.replaceAll('\\', '\\\\').replaceAll("'", "\\'");
}

/**
 * 手动组装标准 multipart/related 二进制体（不依赖 FormData，确保移动端与桌面端一致）。
 */
export function buildMultipartRelatedBody(
	metadata: Record<string, unknown>,
	content: ArrayBuffer,
	contentType: string,
	boundary: string,
): ArrayBuffer {
	const encoder = new TextEncoder();
	const part1 = encoder.encode(
		`--${boundary}\r\n` +
			`Content-Type: application/json; charset=UTF-8\r\n\r\n` +
			`${JSON.stringify(metadata)}\r\n` +
			`--${boundary}\r\n` +
			`Content-Type: ${contentType}\r\n\r\n`,
	);
	const part2 = new Uint8Array(content);
	const closing = encoder.encode(`\r\n--${boundary}--\r\n`);

	const combined = new Uint8Array(part1.length + part2.length + closing.length);
	combined.set(part1, 0);
	combined.set(part2, part1.length);
	combined.set(closing, part1.length + part2.length);
	return combined.buffer;
}

function isRateLimitResponse(status: number, body: string): boolean {
	if (status === 429) return true;
	return (
		status === 403 &&
		/rateLimitExceeded|userRateLimitExceeded|sharingRateLimitExceeded/i.test(body)
	);
}

function isRetryableResponse(status: number, body: string): boolean {
	if (status === 429 || status === 500 || status === 502 || status === 503 || status === 504) {
		return true;
	}
	if (
		status === 403 &&
		/rateLimitExceeded|userRateLimitExceeded|backendError|sharingRateLimitExceeded/i.test(body)
	) {
		return true;
	}
	return false;
}

function readHeader(headers: Record<string, string> | undefined, name: string): string | undefined {
	if (!headers) return undefined;
	const target = name.toLowerCase();
	for (const key of Object.keys(headers)) {
		if (key.toLowerCase() === target) return headers[key];
	}
	return undefined;
}

function filterReachableNodes(
	rootFolderId: string,
	files: readonly DriveApiFile[],
): Record<string, RemoteNode> {
	const childrenByParent = new Map<string, RemoteNode[]>();
	for (const file of files) {
		const node = toRemoteNode(file);
		if (node.trashed || node.id === rootFolderId) continue;
		const group = childrenByParent.get(node.parentId);
		if (group) group.push(node);
		else childrenByParent.set(node.parentId, [node]);
	}
	const result: Record<string, RemoteNode> = {};
	const queue = [rootFolderId];
	for (let i = 0; i < queue.length; i++) {
		const parentId = queue[i]!;
		const children = childrenByParent.get(parentId);
		if (!children) continue;
		for (const node of children) {
			if (result[node.id]) continue;
			result[node.id] = node;
			if (node.type === 'folder') queue.push(node.id);
		}
	}
	return result;
}

export interface DriveRevision {
	id: string;
	modifiedTime: string;
	md5Checksum?: string;
	size?: string;
	keepForever?: boolean;
}

export interface BatchSubRequest {
	method: 'GET' | 'POST' | 'PATCH' | 'DELETE';
	path: string;
	body?: unknown;
	createId?: string;
}

export interface BatchSubResult<T = unknown> {
	ok: boolean;
	status: number;
	json?: T;
	text: string;
	headers: Record<string, string>;
	error?: DriveApiError;
}

export interface BatchNodeResult {
	ok: boolean;
	status: number;
	node?: RemoteNode;
	error?: Error;
}

export interface BatchTrashResult {
	ok: boolean;
	status: number;
	error?: Error;
}

export class DriveIdPool {
	private ids: string[] = [];
	private fingerprint = '';
	private generation = 0;
	private fetching?: { generation: number; promise: Promise<void> };

	clear(): void {
		this.generation++;
		this.ids.length = 0;
		this.fingerprint = '';
		this.fetching = undefined;
	}

	take(fingerprint: string): string | undefined {
		if (this.fingerprint !== fingerprint) {
			if (this.ids.length || this.fingerprint) this.clear();
			return undefined;
		}
		return this.ids.pop();
	}

	async next(fingerprint: string, refill: (count: number) => Promise<string[]>): Promise<string> {
		if (this.fingerprint !== fingerprint) {
			this.clear();
			this.fingerprint = fingerprint;
		}
		while (!this.ids.length) {
			if (this.fingerprint !== fingerprint) {
				this.clear();
				this.fingerprint = fingerprint;
			}
			const generation = this.generation;
			if (!this.fetching || this.fetching.generation !== generation) {
				const promise = refill(GENERATE_IDS_BATCH_SIZE)
					.then((ids) => {
						if (!ids?.length) throw new Error('No Drive file IDs available.');
						if (this.generation === generation && this.fingerprint === fingerprint) {
							this.ids.push(...ids);
						}
					})
					.finally(() => {
						if (this.fetching?.generation === generation) this.fetching = undefined;
					});
				this.fetching = { generation, promise };
			}
			await this.fetching.promise;
			if (this.generation !== generation || this.fingerprint !== fingerprint) {
				throw new Error('Google authorization cancelled.');
			}
		}
		return this.ids.pop() as string;
	}
}

export class GoogleDriveClient {
	private onRateLimit?: () => void;

	constructor(
		private readonly auth: GoogleAuthManager,
		private readonly signal?: AbortSignal,
		private readonly idPool = new DriveIdPool(),
	) {}

	setRateLimitHandler(handler?: () => void): void {
		this.onRateLimit = handler;
	}

	private async nextId(): Promise<string> {
		this.signal?.throwIfAborted();
		const cached = this.idPool.take(this.auth.getCredentialFingerprint?.() ?? '');
		if (cached) return cached;
		await this.auth.getAccessToken(false);
		this.signal?.throwIfAborted();
		const fingerprint = this.auth.getCredentialFingerprint?.() ?? '';
		return this.idPool.next(fingerprint, async (count) => {
			const response = await this.request(
				'GET',
				`drive/v3/files/generateIds?count=${count}&space=drive`,
			);
			const { ids } = response.json as { ids?: string[] };
			return ids ?? [];
		});
	}

	async getNode(id: string): Promise<RemoteNode> {
		const response = await this.request('GET', 'drive/v3/files/' + id + '?fields=' + FILE_FIELDS);
		const file = response.json as DriveApiFile;
		return toRemoteNode(file);
	}

	async requireUnchanged(node: RemoteNode): Promise<RemoteNode> {
		const actual = await this.getNode(node.id);
		if (!sameRemote(node, actual))
			throw new Error('Drive item changed during sync: ' + node.name);
		return actual;
	}

	private async request(
		method: string,
		urlOrPath: string,
		options: {
			headers?: Record<string, string>;
			body?: string | ArrayBuffer;
			contentType?: string;
			acceptStatuses?: number[];
			createId?: string;
			nonIdempotent?: boolean;
		} = {},
	): Promise<RequestUrlResponse> {
		const url = urlOrPath.startsWith('https://')
			? urlOrPath
			: new URL(urlOrPath, DRIVE_API_BASE).toString();
		const acceptStatuses = options.acceptStatuses ?? [];
		const endpoint = url.split('?')[0] ?? 'Drive';

		let didForceRefresh = false;

		for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
			this.signal?.throwIfAborted();
			const token = await this.auth.getAccessToken(false);
			this.signal?.throwIfAborted();
			const headers: Record<string, string> = {
				...options.headers,
				Authorization: `Bearer ${token}`,
			};

			let response: RequestUrlResponse;
			try {
				response = await requestUrl({
					url,
					method,
					headers,
					body: options.body,
					contentType: options.contentType,
					throw: false,
				});
			} catch (err) {
				this.signal?.throwIfAborted();
				if (method === 'PUT' || method === 'PATCH' || options.nonIdempotent) throw err;
				if (attempt < MAX_RETRIES) {
					const delay = 500 * Math.pow(2, attempt) + Math.random() * 250;
					await sleep(delay, this.signal);
					continue;
				}
				throw err;
			}

			this.signal?.throwIfAborted();
			if (
				(response.status >= 200 && response.status < 300) ||
				acceptStatuses.includes(response.status)
			) {
				return response;
			}

			// 创建成功后响应丢失，使用同一预分配 ID 重试可能得到 409。
			if (response.status === 409 && options.createId && attempt > 0) {
				return this.request('GET', 'drive/v3/files/' + options.createId + '?fields=' + FILE_FIELDS);
			}

			if (response.status === 401 && !didForceRefresh) {
				didForceRefresh = true;
				await this.auth.getAccessToken(true);
				continue;
			}

			if (isRateLimitResponse(response.status, response.text ?? '')) {
				this.onRateLimit?.();
			}

			if (
				attempt < MAX_RETRIES &&
				((method !== 'PUT' && method !== 'PATCH' && !options.nonIdempotent) ||
					response.status === 429 ||
					response.status === 403) &&
				isRetryableResponse(response.status, response.text ?? '')
			) {
				const retryAfterSec = Number(readHeader(response.headers, 'retry-after') ?? 0);
				const backoffMs =
					retryAfterSec > 0 ? retryAfterSec * 1000 : 500 * Math.pow(2, attempt) + Math.random() * 300;
				await sleep(backoffMs, this.signal);
				continue;
			}

			throw new DriveApiError(
				`Google Drive API ${method} ${endpoint} failed (${response.status}): ${response.text}`,
				response.status,
				response.text,
			);
		}

		throw new DriveApiError(`Google Drive API ${method} ${endpoint} exhausted retries.`, 503, '');
	}

	async findRootFolder(vaultFolderName: string): Promise<string> {
		const escapedName = escapeDriveQueryValue(vaultFolderName);

		// 改名后的标记目录和根目录下的同名目录可能是两个不同的库。
		const byPropQuery = `appProperties has { key='obsidianGDriveSyncRoot' and value='${escapedName}' } and mimeType='${DRIVE_FOLDER_MIME}' and trashed=false`;
		const propResp = await this.listFilesByQuery(byPropQuery, 10);

		const byNameQuery = `name='${escapedName}' and 'root' in parents and mimeType='${DRIVE_FOLDER_MIME}' and trashed=false`;
		const nameResp = await this.listFilesByQuery(byNameQuery, 10);
		const matches = new Set([...propResp, ...nameResp].map(folder => folder.id));
		if (matches.size > 1)
			throw new Error('Multiple Drive folders match. Rename duplicate folders or choose a unique remote folder name.');
		return propResp[0]?.id ?? nameResp[0]?.id ?? '';
	}

	async createRootFolder(vaultFolderName: string): Promise<string> {
		const id = await this.nextId();
		const created = await this.request('POST', `drive/v3/files?fields=id`, {
			createId: id,
			contentType: 'application/json',
			body: JSON.stringify({
				id,
				name: vaultFolderName,
				mimeType: DRIVE_FOLDER_MIME,
				description: `Obsidian Vault: ${vaultFolderName}`,
				appProperties: {
					obsidianGDriveSyncRoot: vaultFolderName,
				},
			}),
		});
		const data = created.json as { id: string };
		return data.id;
	}

	async verifyFolderExists(folderId: string): Promise<{ name?: string } | false> {
		try {
			const resp = await this.request('GET', `drive/v3/files/${folderId}?fields=id,name,trashed,mimeType`);
			const data = resp.json as {
				id?: string;
				name?: string;
				trashed?: boolean;
				mimeType?: string;
			};
			return data.id === folderId && !data.trashed && data.mimeType === DRIVE_FOLDER_MIME ? data : false;
		} catch (err) {
			if (err instanceof DriveApiError && err.status === 404) {
				return false;
			}
			throw err;
		}
	}

	private async listFilesPage(
		query: string,
		pageSize = 1000,
		pageToken?: string,
	): Promise<{ files: DriveApiFile[]; nextPageToken?: string }> {
		const params = new URLSearchParams({
			q: query,
			fields: `nextPageToken,incompleteSearch,files(${FILE_FIELDS})`,
			pageSize: String(pageSize),
			spaces: 'drive',
		});
		if (pageToken) params.set('pageToken', pageToken);

		const resp = await this.request('GET', `drive/v3/files?${params.toString()}`);
		const payload = resp.json as {
			files?: DriveApiFile[];
			incompleteSearch?: boolean;
			nextPageToken?: string;
		};
		if (payload.incompleteSearch) throw new Error('Incomplete Drive listing. Sync stopped.');
		return {
			files: payload.files ?? [],
			nextPageToken: payload.nextPageToken,
		};
	}

	private async listFilesByQuery(query: string, pageSize = 1000): Promise<DriveApiFile[]> {
		const files: DriveApiFile[] = [];
		let pageToken: string | undefined;

		do {
			const page = await this.listFilesPage(query, pageSize, pageToken);
			if (page.files.length) {
				files.push(...page.files);
			}
			pageToken = page.nextPageToken;
		} while (pageToken);

		return files;
	}

	async listChildren(parentId: string): Promise<RemoteNode[]> {
		const query = `'${escapeDriveQueryValue(parentId)}' in parents and trashed=false`;
		const files = await this.listFilesByQuery(query);
		return files.map(toRemoteNode);
	}

	async findChildByName(parentId: string, name: string): Promise<RemoteNode | undefined> {
		const query = `name='${escapeDriveQueryValue(name)}' and '${escapeDriveQueryValue(parentId)}' in parents and trashed=false`;
		const files = await this.listFilesByQuery(query, 10);
		let newest: RemoteNode | undefined;
		for (const file of files) {
			const node = toRemoteNode(file);
			if (node.trashed || node.parentId !== parentId || node.name !== name) continue;
			if (!newest || node.modifiedTime > newest.modifiedTime) newest = node;
		}
		return newest;
	}

	/**
	 * 列举 rootFolderId 下的完整子树。
	 * 在 drive.file 作用域（flatScope=true）下优先用单次全局分页查询并在内存中过滤可达节点；
	 * 若存在后续分页且首页超过半数节点不在当前库内（多库共享应用），立即退回按层父目录批量 BFS。
	 */
	async listSubtree(
		rootFolderId: string,
		options?: { flatScope?: boolean },
	): Promise<Record<string, RemoteNode>> {
		if (options?.flatScope) {
			const firstPage = await this.listFilesPage('trashed=false', 1000);
			if (!firstPage.nextPageToken) {
				return filterReachableNodes(rootFolderId, firstPage.files);
			}
			const nonRootCount = firstPage.files.reduce(
				(count, file) => count + (file.id !== rootFolderId && !file.trashed ? 1 : 0),
				0,
			);
			const reachableCount = Object.keys(filterReachableNodes(rootFolderId, firstPage.files)).length;
			const outsideCount = nonRootCount - reachableCount;
			if (nonRootCount === 0 || outsideCount <= nonRootCount / 2) {
				const allFiles = [...firstPage.files];
				let pageToken: string | undefined = firstPage.nextPageToken;
				while (pageToken) {
					const page = await this.listFilesPage('trashed=false', 1000, pageToken);
					if (page.files.length) allFiles.push(...page.files);
					pageToken = page.nextPageToken;
				}
				return filterReachableNodes(rootFolderId, allFiles);
			}
		}

		const nodes: Record<string, RemoteNode> = {};
		let frontier: string[] = [rootFolderId];
		const visitedFolders = new Set<string>([rootFolderId]);

		while (frontier.length > 0) {
			const batches: string[][] = [];
			for (let i = 0; i < frontier.length; i += PARENT_QUERY_BATCH_SIZE) {
				batches.push(frontier.slice(i, i + PARENT_QUERY_BATCH_SIZE));
			}

			const nextFrontier: string[] = [];
			await mapConcurrent(batches, 4, async (batch) => {
				const parentExpr = batch.map((id) => `'${escapeDriveQueryValue(id)}' in parents`).join(' or ');
				const query = `(${parentExpr}) and trashed=false`;
				const children = await this.listFilesByQuery(query, 1000);
				for (const child of children) {
					const node = toRemoteNode(child);
					nodes[node.id] = node;
					if (node.type === 'folder' && !visitedFolders.has(node.id)) {
						visitedFolders.add(node.id);
						nextFrontier.push(node.id);
					}
				}
			});

			frontier = nextFrontier;
		}

		return nodes;
	}

	async getStartPageToken(): Promise<string> {
		const resp = await this.request('GET', 'drive/v3/changes/startPageToken');
		const data = resp.json as { startPageToken: string };
		return data.startPageToken;
	}

	// 诊断只确认游标可用，不拉取积压变更，也不使用返回的游标。
	async checkCursor(pageToken: string): Promise<void> {
		const params = new URLSearchParams({
			pageToken, pageSize: '1', spaces: 'drive', fields: 'nextPageToken,newStartPageToken',
		});
		const response = await this.request('GET', 'drive/v3/changes?' + params.toString());
		const data = response.json as { nextPageToken?: string; newStartPageToken?: string };
		if (!data.nextPageToken && !data.newStartPageToken) throw new Error('Missing Drive change cursor.');
	}

	async listChanges(
		startPageToken: string,
	): Promise<{ changes: DriveChangeItem[]; newStartPageToken: string }> {
		const changes: DriveChangeItem[] = [];
		let pageToken: string | undefined = startPageToken;
		let newStartPageToken = startPageToken;

		while (pageToken) {
			const params = new URLSearchParams({
				pageToken,
				pageSize: '1000',
				includeRemoved: 'true',
				spaces: 'drive',
				fields: `nextPageToken,newStartPageToken,changes(fileId,removed,file(${FILE_FIELDS}))`,
			});
			const resp = await this.request('GET', `drive/v3/changes?${params.toString()}`);
			const payload = resp.json as {
				changes?: DriveChangeItem[];
				nextPageToken?: string;
				newStartPageToken?: string;
			};
			if (payload.changes) {
				changes.push(...payload.changes);
			}
			if (payload.newStartPageToken) {
				newStartPageToken = payload.newStartPageToken;
			}
			pageToken = payload.nextPageToken;
		}

		return { changes, newStartPageToken };
	}

	async createFolder(name: string, parentId: string): Promise<RemoteNode> {
		const id = await this.nextId();
		const resp = await this.request('POST', `drive/v3/files?fields=${encodeURIComponent(FILE_FIELDS)}`, {
			createId: id,
			contentType: 'application/json',
			body: JSON.stringify({
				id,
				name,
				mimeType: DRIVE_FOLDER_MIME,
				parents: [parentId],
			}),
		});
		return toRemoteNode(resp.json as DriveApiFile);
	}

	async copyFile(fileId: string, name: string, parentId: string): Promise<RemoteNode> {
		const resp = await this.request(
			'POST',
			`drive/v3/files/${encodeURIComponent(fileId)}/copy?fields=${encodeURIComponent(FILE_FIELDS)}`,
			{
				contentType: 'application/json',
				body: JSON.stringify({
					name,
					parents: [parentId],
				}),
				nonIdempotent: true,
			},
		);
		const node = toRemoteNode(resp.json as DriveApiFile);
		if (!node.id || node.id === fileId || node.trashed) {
			throw new Error('Drive did not confirm copying the file.');
		}
		return node;
	}

	async uploadFile(
		name: string,
		parentId: string,
		content: ArrayBuffer,
		mimeType: string,
		modifiedTimeMs?: number,
	): Promise<RemoteNode> {
		const id = await this.nextId();
		const metadata: Record<string, unknown> = {
			id,
			name,
			mimeType,
			parents: [parentId],
		};
		if (modifiedTimeMs) {
			metadata.modifiedTime = new Date(modifiedTimeMs).toISOString();
		}

		if (content.byteLength > MULTIPART_LIMIT_BYTES) {
			return this.uploadResumable('POST', 'upload/drive/v3/files', metadata, content, mimeType);
		}

		const boundary = `gdrive_sync_${Date.now()}_${Math.random().toString(36).slice(2)}`;
		const body = buildMultipartRelatedBody(metadata, content, mimeType, boundary);
		const resp = await this.request(
			'POST',
			`upload/drive/v3/files?uploadType=multipart&fields=${encodeURIComponent(FILE_FIELDS)}`,
			{
				createId: id,
				contentType: `multipart/related; boundary=${boundary}`,
				body,
			},
		);
		return toRemoteNode(resp.json as DriveApiFile);
	}

	async updateFile(
		fileId: string,
		content: ArrayBuffer,
		mimeType: string,
		modifiedTimeMs?: number,
	): Promise<RemoteNode> {
		const metadata: Record<string, unknown> = {};
		if (modifiedTimeMs) {
			metadata.modifiedTime = new Date(modifiedTimeMs).toISOString();
		}

		if (content.byteLength > MULTIPART_LIMIT_BYTES) {
			return this.uploadResumable(
				'PATCH',
				`upload/drive/v3/files/${fileId}`,
				metadata,
				content,
				mimeType,
			);
		}

		const boundary = `gdrive_sync_${Date.now()}_${Math.random().toString(36).slice(2)}`;
		const body = buildMultipartRelatedBody(metadata, content, mimeType, boundary);
		const resp = await this.request(
			'PATCH',
			`upload/drive/v3/files/${fileId}?uploadType=multipart&fields=${encodeURIComponent(FILE_FIELDS)}`,
			{
				contentType: `multipart/related; boundary=${boundary}`,
				body,
			},
		);
		return toRemoteNode(resp.json as DriveApiFile);
	}

	private async uploadResumable(
		method: 'POST' | 'PATCH',
		path: string,
		metadata: Record<string, unknown>,
		content: ArrayBuffer,
		mimeType: string,
	): Promise<RemoteNode> {
		const initResp = await this.request(
			method,
			`${path}?uploadType=resumable&fields=${encodeURIComponent(FILE_FIELDS)}`,
			{
				contentType: 'application/json; charset=UTF-8',
				createId: typeof metadata.id === 'string' ? metadata.id : undefined,
				headers: {
					'X-Upload-Content-Type': mimeType,
					'X-Upload-Content-Length': String(content.byteLength),
				},
				body: JSON.stringify(metadata),
			},
		);

		const sessionUri = initResp.headers['location'] ?? initResp.headers['Location'];
		if (!sessionUri) {
			if (metadata.id && initResp.text && (initResp.json as DriveApiFile).id === metadata.id)
				return toRemoteNode(initResp.json as DriveApiFile);
			throw new DriveApiError('Resumable upload did not return a Location header.', 500, initResp.text);
		}

		const file = await sendChunks(content, (range, body) =>
			this.request('PUT', sessionUri, {
				contentType: mimeType,
				headers: { 'Content-Range': range },
				body,
				acceptStatuses: [308],
			}),
		);
		return toRemoteNode(file);
	}

	async moveOrRename(
		fileId: string,
		options: {
			name?: string;
			addParentId?: string;
			removeParentId?: string;
		},
	): Promise<RemoteNode> {
		const params = new URLSearchParams({ fields: FILE_FIELDS });
		if (options.addParentId && options.addParentId !== options.removeParentId) {
			params.set('addParents', options.addParentId);
			if (options.removeParentId) {
				params.set('removeParents', options.removeParentId);
			}
		}
		const bodyObj: Record<string, unknown> = {};
		if (options.name !== undefined) {
			bodyObj.name = options.name;
		}

		const resp = await this.request('PATCH', `drive/v3/files/${fileId}?${params.toString()}`, {
			contentType: 'application/json',
			body: JSON.stringify(bodyObj),
		});
		return toRemoteNode(resp.json as DriveApiFile);
	}

	/** 移入 Drive 回收站（比永久 DELETE 更安全，且文件夹会自动级联子树） */
	async trashFile(fileId: string): Promise<void> {
		const response = await this.request('PATCH', `drive/v3/files/${fileId}?fields=id,trashed`, {
			contentType: 'application/json',
			body: JSON.stringify({ trashed: true }),
		});
		const result = response.json as DriveApiFile;
		if (result.id !== fileId || !result.trashed) throw new Error('Drive did not confirm moving the item to trash.');
	}

	async listRevisions(fileId: string, pageToken?: string, pageSize = 20) {
		const query = new URLSearchParams({
			pageSize: String(pageSize), fields: 'nextPageToken,revisions(id,modifiedTime,md5Checksum,size,keepForever)',
		});
		if (pageToken) query.set('pageToken', pageToken);
		const response = await this.request('GET', 'drive/v3/files/' + encodeURIComponent(fileId) + '/revisions?' + query.toString());
		const page = response.json as { revisions?: DriveRevision[]; nextPageToken?: string };
		return { revisions: page.revisions ?? [], nextPageToken: page.nextPageToken };
	}

	async downloadRevision(fileId: string, revisionId: string) {
		if (!/^[a-zA-Z0-9_-]+$/.test(revisionId)) throw new Error('Invalid revision ID.');
		const response = await this.request('GET', 'drive/v3/files/' + encodeURIComponent(fileId) +
			'/revisions/' + encodeURIComponent(revisionId) + '?alt=media');
		return response.arrayBuffer;
	}

	async downloadFile(fileId: string): Promise<ArrayBuffer> {
		const resp = await this.request('GET', `drive/v3/files/${fileId}?alt=media`);
		return resp.arrayBuffer;
	}

	/**
	 * 通过 POST /batch/drive/v3 执行零依赖批量元数据请求（自动按 50 条分片），
	 * 独立解析每个子响应，仅重试可重试子项且绝不重复执行已成功项。
	 */
	async batch(requests: readonly BatchSubRequest[]): Promise<BatchSubResult[]> {
		if (requests.length === 0) return [];
		const allResults: BatchSubResult[] = [];
		for (let offset = 0; offset < requests.length; offset += DRIVE_BATCH_MAX_SIZE) {
			const chunk = requests.slice(offset, offset + DRIVE_BATCH_MAX_SIZE);
			const chunkResults = await this.executeBatchChunk(chunk);
			allResults.push(...chunkResults);
		}
		return allResults;
	}

	private async executeBatchChunk(chunk: readonly BatchSubRequest[]): Promise<BatchSubResult[]> {
		const results = new Array<BatchSubResult>(chunk.length);
		let pending = chunk.map((_, idx) => idx);
		let didForceRefresh = false;
		let retryCount = 0;

		for (let attempt = 0; pending.length > 0; attempt++) {
			this.signal?.throwIfAborted();
			const boundary = `gdrive_batch_${Date.now()}_${Math.random().toString(36).slice(2)}`;
			const items: BatchRequestItem[] = pending.map((idx) => {
				const req = chunk[idx]!;
				return {
					contentId: `item-${idx}`,
					method: req.method,
					path: req.path,
					body: req.body,
				};
			});
			const body = buildBatchRequestBody(items, boundary);
			let resp: RequestUrlResponse;
			try {
				// 外层批量 POST 标记 nonIdempotent，把瞬时重试留在 executeBatchChunk 内递增 attempt，确保重试后的 409 可按 createId 幂等恢复。
				resp = await this.request('POST', 'batch/drive/v3', {
					contentType: `multipart/mixed; boundary=${boundary}`,
					body,
					nonIdempotent: true,
				});
			} catch (err) {
				this.signal?.throwIfAborted();
				const outerRetryable =
					!(err instanceof DriveApiError) || isRetryableResponse(err.status, err.body);
				if (outerRetryable && retryCount < MAX_RETRIES) {
					const backoffMs = 500 * Math.pow(2, retryCount) + Math.random() * 300;
					retryCount++;
					await sleep(backoffMs, this.signal);
					continue;
				}
				throw err;
			}

			const parsed = parseBatchResponse(resp.headers, resp.text ?? '');
			const nextPending: number[] = [];
			let sawRateLimit = false;
			let needsAuthRefresh = false;
			let maxRetryAfterSec = 0;

			for (const idx of pending) {
				const req = chunk[idx]!;
				const part = parsed.get(`item-${idx}`);
				const status = part?.status ?? 503;
				const text = part?.text ?? 'Missing Drive batch sub-response.';
				const headers = part?.headers ?? {};

				if (status >= 200 && status < 300) {
					results[idx] = { ok: true, status, json: part?.json, text, headers };
					continue;
				}

				if (status === 409 && req.createId && attempt > 0) {
					try {
						const recovered = await this.request(
							'GET',
							`drive/v3/files/${req.createId}?fields=${FILE_FIELDS}`,
						);
						results[idx] = {
							ok: true,
							status: recovered.status,
							json: recovered.json,
							text: recovered.text ?? '',
							headers: recovered.headers ?? {},
						};
					} catch (err) {
						this.signal?.throwIfAborted();
						const error =
							err instanceof DriveApiError
								? err
								: new DriveApiError(
									err instanceof Error ? err.message : 'Drive recovery GET failed.',
									status,
									text,
								);
						results[idx] = {
							ok: false,
							status: err instanceof DriveApiError ? err.status : status,
							json: part?.json,
							text: err instanceof DriveApiError ? err.body : text,
							headers,
							error,
						};
					}
					continue;
				}

				if (status === 401 && !didForceRefresh) {
					needsAuthRefresh = true;
					nextPending.push(idx);
					continue;
				}

				const rateLimited = isRateLimitResponse(status, text);
				if (rateLimited) {
					sawRateLimit = true;
					const retryAfter = Number(readHeader(headers, 'retry-after') ?? 0);
					if (retryAfter > maxRetryAfterSec) maxRetryAfterSec = retryAfter;
				}

				if (retryCount < MAX_RETRIES && isRetryableResponse(status, text)) {
					nextPending.push(idx);
					continue;
				}

				const endpoint = req.path.split('?')[0] ?? 'Drive';
				results[idx] = {
					ok: false,
					status,
					json: part?.json,
					text,
					headers,
					error: new DriveApiError(
						`Google Drive API ${req.method} ${endpoint} failed (${status}): ${text}`,
						status,
						text,
					),
				};
			}

			if (sawRateLimit) {
				this.onRateLimit?.();
			}

			if (!nextPending.length) break;

			if (needsAuthRefresh) {
				didForceRefresh = true;
				await this.auth.getAccessToken(true);
			} else {
				const backoffMs =
					maxRetryAfterSec > 0
						? maxRetryAfterSec * 1000
						: 500 * Math.pow(2, retryCount) + Math.random() * 300;
				retryCount++;
				await sleep(backoffMs, this.signal);
			}
			pending = nextPending;
		}

		return results;
	}

	async batchGetNodes(fileIds: readonly string[]): Promise<BatchNodeResult[]> {
		if (fileIds.length === 0) return [];
		const responses = await this.batch(
			fileIds.map((fileId) => ({
				method: 'GET' as const,
				path: `/drive/v3/files/${fileId}?fields=${FILE_FIELDS}`,
			})),
		);
		return responses.map((res) =>
			res.ok && res.json
				? { ok: true, status: res.status, node: toRemoteNode(res.json as DriveApiFile) }
				: { ok: false, status: res.status, error: res.error ?? new Error('Drive node fetch failed.') },
		);
	}

	async batchCreateFolders(
		items: readonly { name: string; parentId: string }[],
	): Promise<BatchNodeResult[]> {
		if (items.length === 0) return [];
		const requests: BatchSubRequest[] = [];
		for (const item of items) {
			const id = await this.nextId();
			requests.push({
				method: 'POST',
				path: `/drive/v3/files?fields=${encodeURIComponent(FILE_FIELDS)}`,
				createId: id,
				body: {
					id,
					name: item.name,
					mimeType: DRIVE_FOLDER_MIME,
					parents: [item.parentId],
				},
			});
		}
		const responses = await this.batch(requests);
		return responses.map((res) =>
			res.ok && res.json
				? { ok: true, status: res.status, node: toRemoteNode(res.json as DriveApiFile) }
				: { ok: false, status: res.status, error: res.error ?? new Error('Drive folder creation failed.') },
		);
	}

	async batchMoveOrRename(
		items: readonly {
			fileId: string;
			name?: string;
			addParentId?: string;
			removeParentId?: string;
		}[],
	): Promise<BatchNodeResult[]> {
		if (items.length === 0) return [];
		const requests: BatchSubRequest[] = items.map((item) => {
			const params = new URLSearchParams({ fields: FILE_FIELDS });
			if (item.addParentId && item.addParentId !== item.removeParentId) {
				params.set('addParents', item.addParentId);
				if (item.removeParentId) {
					params.set('removeParents', item.removeParentId);
				}
			}
			const bodyObj: Record<string, unknown> = {};
			if (item.name !== undefined) bodyObj.name = item.name;
			return {
				method: 'PATCH',
				path: `/drive/v3/files/${item.fileId}?${params.toString()}`,
				body: bodyObj,
			};
		});
		const responses = await this.batch(requests);
		return responses.map((res) =>
			res.ok && res.json
				? { ok: true, status: res.status, node: toRemoteNode(res.json as DriveApiFile) }
				: { ok: false, status: res.status, error: res.error ?? new Error('Drive move failed.') },
		);
	}

	async batchTrashFiles(fileIds: readonly string[]): Promise<BatchTrashResult[]> {
		if (fileIds.length === 0) return [];
		const responses = await this.batch(
			fileIds.map((fileId) => ({
				method: 'PATCH' as const,
				path: `/drive/v3/files/${fileId}?fields=id,trashed`,
				body: { trashed: true },
			})),
		);
		return responses.map((res, idx) => {
			const fileId = fileIds[idx];
			if (!res.ok) {
				return { ok: false, status: res.status, error: res.error ?? new Error('Drive trash failed.') };
			}
			const result = res.json as DriveApiFile | undefined;
			if (!result || result.id !== fileId || !result.trashed) {
				return {
					ok: false,
					status: res.status,
					error: new Error('Drive did not confirm moving the item to trash.'),
				};
			}
			return { ok: true, status: res.status };
		});
	}
}
