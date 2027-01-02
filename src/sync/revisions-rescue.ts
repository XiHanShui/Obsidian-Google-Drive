import type { DriveRevision, GoogleDriveClient } from '../drive/client';
import type { LocalFileEntry, RemoteNode, SyncState } from '../types';
import { md5 } from '../utils/md5';
import { baseNameOf, buildConflictPath, inferMimeType, parentPathOf } from '../utils/path';
import type { localFiles } from './local';

const REVISIONS_PAGE_SIZE = 1000;

export class RevisionRescueError extends Error {
	constructor(message: string) {
		super(message);
		this.name = 'RevisionRescueError';
	}
}

export function parseVersion(version: string | undefined): number | null {
	if (version === undefined || !/^\d+$/.test(version)) return null;
	const parsed = Number(version);
	return Number.isSafeInteger(parsed) ? parsed : null;
}

/**
 * 仅当预期版本号已知且返回版本号缺失或跳变超过 1 时，才需要查询 Drive Revisions 核实。
 */
export function needsRevisionCheck(
	expectedVersion: string | undefined,
	updatedVersion: string | undefined,
): boolean {
	const before = parseVersion(expectedVersion);
	if (before === null) return false;
	const after = parseVersion(updatedVersion);
	if (after === null) return true;
	return after - before > 1;
}

/**
 * Drive revisions.list 按 modifiedTime 升序排列而非上传顺序；
 * 必须先通过 PATCH 返回的 headRevisionId 排除本次写入，再与预期基线比对以区分异步版本漂移和真实并发编辑。
 */
export function findConcurrentRevision(
	revisions: readonly DriveRevision[],
	expected: Pick<RemoteNode, 'headRevisionId' | 'md5' | 'modifiedTime' | 'version'>,
	updated: Pick<RemoteNode, 'headRevisionId' | 'md5' | 'modifiedTime'>,
	localMd5: string,
): { status: 'none' } | { status: 'rescue'; revision: DriveRevision } | { status: 'unverifiable' } {
	if (!revisions.length) return { status: 'unverifiable' };
	if (expected.headRevisionId && updated.headRevisionId && expected.headRevisionId === updated.headRevisionId) {
		return { status: 'none' };
	}

	let others: DriveRevision[];
	if (updated.headRevisionId) {
		if (!revisions.some((rev) => rev.id === updated.headRevisionId)) {
			return { status: 'unverifiable' };
		}
		others = revisions.filter((rev) => rev.id !== updated.headRevisionId);
	} else {
		let selfIndex = -1;
		for (let i = revisions.length - 1; i >= 0; i--) {
			const rev = revisions[i]!;
			if (rev.md5Checksum === localMd5 && (!updated.modifiedTime || rev.modifiedTime === updated.modifiedTime)) {
				selfIndex = i;
				break;
			}
		}
		if (selfIndex === -1) {
			for (let i = revisions.length - 1; i >= 0; i--) {
				if (revisions[i]!.md5Checksum === localMd5) {
					selfIndex = i;
					break;
				}
			}
		}
		others = selfIndex >= 0 ? revisions.filter((_, idx) => idx !== selfIndex) : [...revisions];
	}

	if (!others.length) {
		if (expected.headRevisionId && updated.headRevisionId && expected.headRevisionId !== updated.headRevisionId) {
			return { status: 'unverifiable' };
		}
		return { status: 'none' };
	}

	const prior = others[others.length - 1]!;
	if (expected.headRevisionId && prior.id === expected.headRevisionId) {
		// 初始版本（version === '1'）之前不可能存在历史修订；若仍有其他修订因时钟回拨排在其前，必为并发写入。
		if (expected.version === '1' && others.length >= 2) {
			for (let i = others.length - 2; i >= 0; i--) {
				const candidate = others[i]!;
				if (candidate.id === expected.headRevisionId) continue;
				if (candidate.md5Checksum && (candidate.md5Checksum === expected.md5 || candidate.md5Checksum === localMd5)) {
					continue;
				}
				return { status: 'rescue', revision: candidate };
			}
		}
		return { status: 'none' };
	}
	if (prior.md5Checksum && (prior.md5Checksum === expected.md5 || prior.md5Checksum === localMd5)) {
		return { status: 'none' };
	}
	return { status: 'rescue', revision: prior };
}

async function listAllRevisions(
	drive: GoogleDriveClient,
	fileId: string,
	check: () => void,
): Promise<DriveRevision[]> {
	const revisions: DriveRevision[] = [];
	let pageToken: string | undefined;
	const seenTokens = new Set<string>();
	do {
		check();
		const page = await drive.listRevisions(fileId, pageToken, REVISIONS_PAGE_SIZE);
		check();
		if (page.revisions.length) revisions.push(...page.revisions);
		pageToken = page.nextPageToken;
		if (pageToken) {
			if (seenTokens.has(pageToken)) throw new Error('Repeated revision page token.');
			seenTokens.add(pageToken);
		}
	} while (pageToken);
	return revisions;
}

export interface RescueRevisionContext {
	drive: GoogleDriveClient;
	state: SyncState;
	local: ReturnType<typeof localFiles>;
	ensureFolder: (path: string) => Promise<string>;
	remember: (path: string, remote: RemoteNode, localStat: { mtime: number; size: number; md5: string }) => void;
	file: LocalFileEntry;
	expected: RemoteNode;
	updated: RemoteNode;
	deviceName: string;
	check: () => void;
}

export async function rescueConcurrentRevision(ctx: RescueRevisionContext): Promise<string | undefined> {
	const { drive, state, local, ensureFolder, remember, file, expected, updated, deviceName, check } = ctx;
	try {
		const revisions = await listAllRevisions(drive, updated.id, check);
		const verdict = findConcurrentRevision(revisions, expected, updated, file.md5);
		if (verdict.status === 'none') return undefined;
		if (verdict.status === 'unverifiable') {
			throw new RevisionRescueError('Cannot verify concurrent Drive revisions: ' + file.path);
		}

		const prior = verdict.revision;
		check();
		const content = await drive.downloadRevision(updated.id, prior.id);
		check();
		const hash = md5(content);
		if (prior.md5Checksum && hash !== prior.md5Checksum) {
			throw new RevisionRescueError('Concurrent revision checksum mismatch: ' + file.path);
		}
		if (prior.size !== undefined && prior.size !== '' && content.byteLength !== Number(prior.size)) {
			throw new RevisionRescueError('Concurrent revision size mismatch: ' + file.path);
		}
		if (!prior.md5Checksum && (hash === expected.md5 || hash === file.md5)) {
			return undefined;
		}

		const parentPath = parentPathOf(file.path);
		const parentId = await ensureFolder(parentPath);
		const siblings = await drive.listChildren(parentId);
		const siblingNames = new Set(siblings.map((n) => n.name.normalize('NFC')));
		const preferred = buildConflictPath(file.path, deviceName, new Date());
		const preferredName = baseNameOf(preferred);
		let copyPath = preferred;
		for (
			let i = 2;
			state.base[copyPath] || siblingNames.has(baseNameOf(copyPath)) || (await local.exists(copyPath));
			i++
		) {
			copyPath = preferred.slice(0, -preferredName.length) + i + '-' + preferredName;
		}

		const rescuedMtime = Date.parse(prior.modifiedTime) || Date.now();
		const stat = await local.writeLocalBinary(copyPath, content, rescuedMtime, false, true);
		check();
		const copyNode = await drive.uploadFile(
			baseNameOf(copyPath),
			parentId,
			content,
			inferMimeType(copyPath),
			stat.mtime,
		);
		remember(copyPath, copyNode, { ...stat, md5: hash });
		state.remoteNodes[copyNode.id] = copyNode;
		return copyPath;
	} catch (error) {
		check();
		if (error instanceof RevisionRescueError) throw error;
		throw new RevisionRescueError('Failed to rescue concurrent Drive revision: ' + file.path);
	}
}
