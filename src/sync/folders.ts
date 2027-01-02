import { DRIVE_BATCH_MAX_SIZE } from '../drive/batch';
import type { GoogleDriveClient } from '../drive/client';
import type { RemoteNode, RemoteSnapshot, SyncAction, SyncState } from '../types';
import { mapConcurrent } from '../utils/async';
import { baseNameOf, normalizeVaultPath, parentPathOf, pathDepth } from '../utils/path';

type CreateFolderAction = Extract<SyncAction, { kind: 'remoteCreateFolder' }>;
type AttemptFn = (act: SyncAction, work: () => Promise<void | false>) => Promise<void | boolean>;

export function remoteFolders(
	state: SyncState,
	remoteSnapshot: RemoteSnapshot,
	drive: GoogleDriveClient,
	check: () => void,
	folderCreated: () => void,
) {
	const remoteFolderIdByPath = new Map<string, string>();
	remoteFolderIdByPath.set('', state.rootFolderId);
	for (const folder of Object.values(remoteSnapshot.folders)) {
		remoteFolderIdByPath.set(folder.path, folder.id);
	}

	const registerFolder = (norm: string, created: RemoteNode) => {
		folderCreated();
		remoteFolderIdByPath.set(norm, created.id);
		state.remoteNodes[created.id] = created;
		state.base[norm] = {
			id: created.id,
			parentId: created.parentId,
			type: 'folder',
			path: norm,
			localMtime: 0,
			localSize: 0,
			md5: '',
			remoteModifiedTime: created.modifiedTime,
		};
	};

	// 目录创建并发去重锁，防止并发上传同目录多个文件时在 Drive 建出重复文件夹
	const inFlightRemoteFolderCreations = new Map<string, Promise<string>>();

	const ensureRemoteFolder = async (folderPath: string): Promise<string> => {
		const norm = normalizeVaultPath(folderPath);
		if (!norm) return state.rootFolderId;
		const existing = remoteFolderIdByPath.get(norm);
		if (existing) return existing;

		const inflight = inFlightRemoteFolderCreations.get(norm);
		if (inflight) return inflight;

		const promise = (async () => {
			const parentId = await ensureRemoteFolder(parentPathOf(norm));
			check();
			const created = await drive.createFolder(baseNameOf(norm), parentId);
			registerFolder(norm, created);
			return created.id;
		})().finally(() => {
			inFlightRemoteFolderCreations.delete(norm);
		});

		inFlightRemoteFolderCreations.set(norm, promise);
		return promise;
	};

	// 按路径深度分层批量建目录：同层目录合并为单次 Drive Batch 请求。
	const createByLevel = async (
		actions: readonly CreateFolderAction[],
		runAttempt: AttemptFn,
		pauseRequested?: () => boolean,
	) => {
		if (!actions.length) return;
		const levels = new Map<number, CreateFolderAction[]>();
		for (const act of actions) {
			const depth = pathDepth(normalizeVaultPath(act.path));
			const group = levels.get(depth);
			if (group) group.push(act);
			else levels.set(depth, [act]);
		}
		const sortedDepths = [...levels.keys()].sort((a, b) => a - b);
		const failedPaths = new Set<string>();

		for (const depth of sortedDepths) {
			if (pauseRequested?.()) return;
			const levelActions = levels.get(depth) ?? [];
			const ready: { act: CreateFolderAction; norm: string; parentId: string }[] = [];
			const seenInLevel = new Set<string>();

			for (const act of levelActions) {
				if (pauseRequested?.()) return;
				const norm = normalizeVaultPath(act.path);
				if (!norm || remoteFolderIdByPath.has(norm) || seenInLevel.has(norm)) {
					await runAttempt(act, async () => undefined);
					continue;
				}
				const parentPath = parentPathOf(norm);
				if (failedPaths.has(parentPath)) {
					failedPaths.add(norm);
					await runAttempt(act, async () => {
						throw new Error('Parent folder creation failed.');
					});
					continue;
				}
				let parentId = remoteFolderIdByPath.get(parentPath);
				if (!parentId) {
					try {
						parentId = await ensureRemoteFolder(parentPath);
					} catch (err) {
						failedPaths.add(norm);
						await runAttempt(act, async () => {
							throw err;
						});
						continue;
					}
				}
				seenInLevel.add(norm);
				ready.push({ act, norm, parentId });
			}

			if (!ready.length) continue;
			if (ready.length >= 2 && typeof drive.batchCreateFolders === 'function') {
				for (let offset = 0; offset < ready.length; offset += DRIVE_BATCH_MAX_SIZE) {
					if (pauseRequested?.()) return;
					const chunk = ready.slice(offset, offset + DRIVE_BATCH_MAX_SIZE);
					if (chunk.length === 1) {
						const item = chunk[0]!;
						await runAttempt(item.act, async () => {
							try {
								await ensureRemoteFolder(item.norm);
							} catch (err) {
								failedPaths.add(item.norm);
								throw err;
							}
						});
						continue;
					}
					check();
					let batchResults: Awaited<ReturnType<GoogleDriveClient['batchCreateFolders']>>;
					try {
						batchResults = await drive.batchCreateFolders(
							chunk.map((item) => ({ name: baseNameOf(item.norm), parentId: item.parentId })),
						);
					} catch (err) {
						check();
						for (const item of chunk) {
							failedPaths.add(item.norm);
							await runAttempt(item.act, async () => {
								throw err;
							});
						}
						continue;
					}
					for (let i = 0; i < chunk.length; i++) {
						const item = chunk[i]!;
						const res = batchResults[i];
						await runAttempt(item.act, async () => {
							if (!res?.ok || !res.node) {
								failedPaths.add(item.norm);
								throw res?.error ?? new Error('Drive folder creation failed.');
							}
							registerFolder(item.norm, res.node);
						});
					}
				}
			} else {
				await mapConcurrent(ready, 4, (item) =>
					runAttempt(item.act, async () => {
						try {
							await ensureRemoteFolder(item.norm);
						} catch (err) {
							failedPaths.add(item.norm);
							throw err;
						}
					}),
				);
			}
		}
	};

	return { ensure: ensureRemoteFolder, createByLevel };
}
