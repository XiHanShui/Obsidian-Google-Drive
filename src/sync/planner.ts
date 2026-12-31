import type {
	BaseEntry,
	LocalSnapshot,
	RemoteSnapshot,
	SyncAction,
	SyncPlan,
} from '../types';
import {
	ancestorDirsOf,
	isConfigPath,
	pathDepth,
} from '../utils/path';

export interface PlanOptions {
	configDir: string;
	protectedFolders?: Set<string>;
}

/**
 * 纯函数三方 Diff 规划器：Local vs Base vs Remote。
 *
 * 设计保证：
 * 1. 基于 MD5 判定真实内容变化，两端内容一致直接 converge，零传输。
 * 2. 自动识别远端移动（同 fileId）和本地重命名（唯一 MD5 删+增配对），原地移动免重传。
 * 3. 本地删除整个文件夹时，折叠为单次顶层 remoteTrash(folderId)。
 * 4. 远端删除整个文件夹（或删空目录内文件）时，精确计算剩余存活文件，安全彻底清理空目录。
 * 5. 双端冲突永不静默覆盖，生成 conflict 动作由执行器保存冲突副本。
 */
export function buildSyncPlan(
	local: LocalSnapshot,
	base: Record<string, BaseEntry>,
	remote: RemoteSnapshot,
	options: PlanOptions,
): SyncPlan {
	const actions: SyncAction[] = [];

	// 1. 先找出远端通过同 fileId 移动/重命名的文件（本地未修改且目标路径空闲 -> 原地 localMove）
	const baseFileById = new Map<string, BaseEntry>();
	for (const entry of Object.values(base)) {
		if (entry.type === 'file') {
			baseFileById.set(entry.id, entry);
		}
	}

	const handledPaths = new Set<string>();
	const localMoves: Extract<SyncAction, { kind: 'localMove' }>[] = [];

	for (const rFile of Object.values(remote.files)) {
		const bEntry = baseFileById.get(rFile.id);
		if (!bEntry || bEntry.path === rFile.path) continue;

		const oldPath = bEntry.path;
		const newPath = rFile.path;
		// 仅当旧路径在远端确实已离开、新路径在本地和 base 都为空、且本地旧文件与远端新文件内容均未变化时原地移动
		const localOld = local.files[oldPath];
		const localNew = local.files[newPath];
		if (
			!remote.files[oldPath] &&
			!base[newPath] &&
			localOld &&
			!localNew &&
			localOld.md5 === bEntry.md5 &&
			rFile.md5 === bEntry.md5
		) {
			localMoves.push({
				kind: 'localMove',
				fromPath: oldPath,
				toPath: newPath,
				remote: rFile,
				isConfig:
					localOld.isConfig || isConfigPath(newPath, options.configDir),
			});
			handledPaths.add(oldPath);
			handledPaths.add(newPath);
		}
	}

	// 2. 文件级三方比对
	const allFilePaths = new Set<string>([
		...Object.keys(local.files),
		...Object.keys(remote.files),
		...Object.values(base)
			.filter((entry) => entry.type === 'file')
			.map((entry) => entry.path),
	]);

	const rawUploadCreates: Extract<SyncAction, { kind: 'uploadCreate' }>[] = [];
	const rawRemoteTrashes: {
		path: string;
		fileId: string;
		baseMd5: string;
		baseSize: number;
	}[] = [];
	const otherFileActions: SyncAction[] = [];

	for (const path of allFilePaths) {
		if (handledPaths.has(path)) continue;

		const lFile = local.files[path];
		const rFile = remote.files[path];
		const bRaw = base[path];
		const bFile = bRaw?.type === 'file' ? bRaw : undefined;
		const cfg =
			lFile?.isConfig ?? isConfigPath(path, options.configDir);

		// 情况 A：三方都不存在文件（不应出现）或仅剩历史 base
		if (!lFile && !rFile) {
			if (bFile) {
				otherFileActions.push({ kind: 'pruneBase', path });
			}
			continue;
		}

		// 情况 B：本地与远端同时存在
		if (lFile && rFile) {
			// 内容完全一致 -> 无需传输，必要时收敛 Base
			if (lFile.md5 && rFile.md5 && lFile.md5 === rFile.md5) {
				const needsConverge =
					!bFile ||
					bFile.id !== rFile.id ||
					bFile.parentId !== rFile.parentId ||
					bFile.md5 !== rFile.md5 ||
					bFile.localMtime !== lFile.mtime ||
					bFile.localSize !== lFile.size ||
					bFile.remoteModifiedTime !== rFile.modifiedTime;
				if (needsConverge) {
					otherFileActions.push({
						kind: 'converge',
						path,
						local: lFile,
						remote: rFile,
					});
				}
				continue;
			}

			const localChanged = !bFile || lFile.md5 !== bFile.md5;
			const remoteChanged =
				!bFile || rFile.id !== bFile.id || rFile.md5 !== bFile.md5;

			if (localChanged && !remoteChanged) {
				otherFileActions.push({
					kind: 'uploadUpdate',
					path,
					fileId: rFile.id,
					local: lFile,
				});
			} else if (!localChanged && remoteChanged) {
				otherFileActions.push({
					kind: 'download',
					path,
					remote: rFile,
					isConfig: cfg,
				});
			} else {
				// 两端均发生变化且 MD5 不同 -> 冲突（永不静默覆盖）
				otherFileActions.push({
					kind: 'conflict',
					path,
					local: lFile,
					remote: rFile,
				});
			}
			continue;
		}

		// 情况 C：仅本地存在，远端不存在
		if (lFile && !rFile) {
			if (!bFile) {
				// 本地新建
				rawUploadCreates.push({
					kind: 'uploadCreate',
					path,
					local: lFile,
				});
			} else if (lFile.md5 === bFile.md5) {
				// 远端已删除，本地未改 -> 本地删除
				otherFileActions.push({
					kind: 'localTrash',
					path,
					isConfig: cfg,
				});
			} else {
				// 远端删除但本地修改了内容 -> 保留本地修改，重新上传
				rawUploadCreates.push({
					kind: 'uploadCreate',
					path,
					local: lFile,
				});
			}
			continue;
		}

		// 情况 D：仅远端存在，本地不存在
		if (!lFile && rFile) {
			if (!bFile) {
				// 远端新建 -> 下载
				otherFileActions.push({
					kind: 'download',
					path,
					remote: rFile,
					isConfig: cfg,
				});
			} else if (rFile.id === bFile.id && rFile.md5 === bFile.md5) {
				// 本地已删除，远端未改 -> 远端移入回收站
				rawRemoteTrashes.push({
					path,
					fileId: rFile.id,
					baseMd5: bFile.md5,
					baseSize: bFile.localSize,
				});
			} else {
				// 本地删除但远端更新了内容 -> 下载远端最新版本，避免丢失另一端修改
				otherFileActions.push({
					kind: 'download',
					path,
					remote: rFile,
					isConfig: cfg,
				});
			}
		}
	}

	// 3. 本地重命名/移动配对（唯一非空 MD5：remoteTrash + uploadCreate -> remoteMove）
	const trashByMd5 = new Map<string, typeof rawRemoteTrashes>();
	for (const item of rawRemoteTrashes) {
		if (!item.baseMd5 || item.baseSize <= 0) continue;
		const list = trashByMd5.get(item.baseMd5);
		if (list) list.push(item);
		else trashByMd5.set(item.baseMd5, [item]);
	}

	const createByMd5 = new Map<
		string,
		Extract<SyncAction, { kind: 'uploadCreate' }>[]
	>();
	for (const item of rawUploadCreates) {
		if (!item.local.md5 || item.local.size <= 0) continue;
		const list = createByMd5.get(item.local.md5);
		if (list) list.push(item);
		else createByMd5.set(item.local.md5, [item]);
	}

	const pairedTrashPaths = new Set<string>();
	const pairedCreatePaths = new Set<string>();
	const remoteMoves: Extract<SyncAction, { kind: 'remoteMove' }>[] = [];

	for (const [hash, trashes] of trashByMd5.entries()) {
		const creates = createByMd5.get(hash);
		if (trashes.length === 1 && creates?.length === 1) {
			const trashItem = trashes[0] as (typeof rawRemoteTrashes)[number];
			const createItem = creates[0] as Extract<
				SyncAction,
				{ kind: 'uploadCreate' }
			>;
			remoteMoves.push({
				kind: 'remoteMove',
				fileId: trashItem.fileId,
				fromPath: trashItem.path,
				toPath: createItem.path,
				local: createItem.local,
			});
			pairedTrashPaths.add(trashItem.path);
			pairedCreatePaths.add(createItem.path);
		}
	}

	const finalUploadCreates = rawUploadCreates.filter(
		(item) => !pairedCreatePaths.has(item.path),
	);
	const finalRemoteFileTrashes: Extract<SyncAction, { kind: 'remoteTrash' }>[] =
		rawRemoteTrashes
			.filter((item) => !pairedTrashPaths.has(item.path))
			.map((item) => ({
				kind: 'remoteTrash',
				path: item.path,
				fileId: item.fileId,
				itemType: 'file',
			}));

	// 4. 计算同步完成后，本地与远端各自“预期存活”的文件集合（用于精准判定文件夹增删）
	const survivingLocalFiles = new Set<string>(Object.keys(local.files));
	const survivingRemoteFiles = new Set<string>(Object.keys(remote.files));
	const localRemovedOrMovedFromPaths = new Set<string>();

	for (const move of localMoves) {
		survivingLocalFiles.delete(move.fromPath);
		survivingLocalFiles.add(move.toPath);
		localRemovedOrMovedFromPaths.add(move.fromPath);
	}
	for (const move of remoteMoves) {
		survivingRemoteFiles.delete(move.fromPath);
		survivingRemoteFiles.add(move.toPath);
	}
	for (const item of finalUploadCreates) {
		survivingRemoteFiles.add(item.path);
	}
	for (const item of finalRemoteFileTrashes) {
		survivingRemoteFiles.delete(item.path);
	}
	for (const act of otherFileActions) {
		if (act.kind === 'download') {
			survivingLocalFiles.add(act.path);
		} else if (act.kind === 'localTrash') {
			survivingLocalFiles.delete(act.path);
			localRemovedOrMovedFromPaths.add(act.path);
		}
	}

	// 为存活文件预建祖先目录集合（O(N) 加速后续判断）
	const dirsWithSurvivingLocalFiles = new Set<string>();
	for (const filePath of survivingLocalFiles) {
		for (const dir of ancestorDirsOf(filePath)) {
			dirsWithSurvivingLocalFiles.add(dir);
		}
	}

	const dirsWithSurvivingRemoteFiles = new Set<string>();
	for (const filePath of survivingRemoteFiles) {
		for (const dir of ancestorDirsOf(filePath)) {
			dirsWithSurvivingRemoteFiles.add(dir);
		}
	}

	const dirsWithLocalRemovedFiles = new Set<string>();
	for (const filePath of localRemovedOrMovedFromPaths) {
		for (const dir of ancestorDirsOf(filePath)) {
			dirsWithLocalRemovedFiles.add(dir);
		}
	}

	// 5. 文件夹级三方对账
	const allFolderPaths = new Set<string>([
		...Object.keys(local.folders),
		...Object.keys(remote.folders),
		...Object.values(base)
			.filter((entry) => entry.type === 'folder')
			.map((entry) => entry.path),
	]);

	const folderCreatesLocal: Extract<SyncAction, { kind: 'localCreateFolder' }>[] =
		[];
	const folderCreatesRemote: Extract<
		SyncAction,
		{ kind: 'remoteCreateFolder' }
	>[] = [];
	const folderRemoteTrashes: Extract<SyncAction, { kind: 'remoteTrash' }>[] = [];
	const folderLocalRemovals: Extract<
		SyncAction,
		{ kind: 'localRemoveEmptyDir' }
	>[] = [];
	const folderConverges: Extract<SyncAction, { kind: 'convergeFolder' }>[] = [];
	const folderBasePrunes: Extract<SyncAction, { kind: 'pruneBase' }>[] = [];

	// 远端新建的空子目录和被过滤的子项也必须保护其祖先。
	const protectedDirs = new Set(options.protectedFolders);
	const movedFolders = new Set<string>();
	for (const dir of Object.values(remote.folders)) {
		if (base[dir.path]?.id !== dir.id) {
			movedFolders.add(dir.id);
			for (const parent of ancestorDirsOf(dir.path)) protectedDirs.add(parent);
		}
	}
	for (const dirPath of allFolderPaths) {
		const lDir = local.folders[dirPath];
		const rDir = remote.folders[dirPath];
		const bRaw = base[dirPath];
		const bDir = bRaw?.type === 'folder' ? bRaw : undefined;
		const cfg = lDir?.isConfig ?? isConfigPath(dirPath, options.configDir);

		if (lDir && rDir) {
			if (!bDir || bDir.id !== rDir.id || bDir.parentId !== rDir.parentId) {
				folderConverges.push({
					kind: 'convergeFolder',
					path: dirPath,
					remote: rDir,
				});
			}
			continue;
		}

		if (!lDir && !rDir) {
			if (bDir && !protectedDirs.has(dirPath)) folderBasePrunes.push({ kind: 'pruneBase', path: dirPath });
			continue;
		}

		if (!lDir && rDir) {
			// 本地无该目录、远端有：
			if (bDir && bDir.id === rDir.id && !protectedDirs.has(dirPath) && !dirsWithSurvivingRemoteFiles.has(dirPath)) {
				// 本地删除了整个目录（且下面没有任何需要保留的远端文件）-> 远端 trash 文件夹
				folderRemoteTrashes.push({
					kind: 'remoteTrash',
					path: dirPath,
					fileId: rDir.id,
					itemType: 'folder',
				});
			} else if (!bDir || bDir.id !== rDir.id) {
				// 远端新建的目录（包括空文件夹）-> 本地创建
				folderCreatesLocal.push({
					kind: 'localCreateFolder',
					path: dirPath,
					remote: rDir,
					isConfig: cfg,
				});
			} else if (dirsWithSurvivingLocalFiles.has(dirPath)) {
				// 本地虽删了目录但远端有新文件要下载回来 -> 仍需重建本地目录
				folderCreatesLocal.push({
					kind: 'localCreateFolder',
					path: dirPath,
					remote: rDir,
					isConfig: cfg,
				});
			}
			continue;
		}

		if (lDir && !rDir) {
			// 本地有该目录、远端无：
			const hasSurvivingLocal = dirsWithSurvivingLocalFiles.has(dirPath);
			if (!hasSurvivingLocal && (bDir || dirsWithLocalRemovedFiles.has(dirPath))) {
				// 改名沿用完整子树校验，防止将隐藏的本地文件一同移动。
				if (protectedDirs.has(dirPath) && !(bDir && movedFolders.has(bDir.id))) continue;
				// 远端删掉了这个文件夹，或远端删光/移走了其下全部文件，且本地无新文件 -> 彻底清理空目录
				folderLocalRemovals.push({
					kind: 'localRemoveEmptyDir',
					path: dirPath,
					isConfig: cfg,
				});
			} else if (!bDir || hasSurvivingLocal) {
				// 本地新建的文件夹（哪怕是空的），或远端删了目录但本地里面有新/改文件 -> 云端建目录
				folderCreatesRemote.push({
					kind: 'remoteCreateFolder',
					path: dirPath,
				});
			}
		}
	}

	// 6. 远端删除折叠优化：如果父目录已计划 remoteTrash，跳过其所有子文件和子目录的单独 remoteTrash
	const trashedFolderPaths = new Set(folderRemoteTrashes.map((f) => f.path));
	const isUnderTrashedFolder = (path: string) =>
		ancestorDirsOf(path).some((ancestor) => trashedFolderPaths.has(ancestor));

	const collapsedRemoteTrashes: Extract<SyncAction, { kind: 'remoteTrash' }>[] = [
		...folderRemoteTrashes.filter((item) => !isUnderTrashedFolder(item.path)),
		...finalRemoteFileTrashes.filter(
			(item) => !isUnderTrashedFolder(item.path),
		),
	];

	// 7. 保证创建目录按深度升序，删除空目录按深度降序（先删子目录，再删父目录）
	folderCreatesLocal.sort((a, b) => pathDepth(a.path) - pathDepth(b.path));
	folderCreatesRemote.sort((a, b) => pathDepth(a.path) - pathDepth(b.path));
	folderLocalRemovals.sort((a, b) => pathDepth(b.path) - pathDepth(a.path));

	// 组合有序执行清单
	actions.push(
		...folderConverges,
		...folderBasePrunes,
		...folderCreatesLocal,
		...folderCreatesRemote,
		...localMoves,
		...remoteMoves,
		...finalUploadCreates,
		...otherFileActions,
		...collapsedRemoteTrashes,
		...folderLocalRemovals,
	);

	// 8. 统计摘要与删除预览（供 Mass Delete Guard 判定）
	const localDeletePreview = [
		...otherFileActions.flatMap((act) => act.kind === 'localTrash' ? [act.path] : []),
		...folderLocalRemovals.map((act) => act.path + '/'),
	];
	const remoteDeletePreview = [
		...folderRemoteTrashes.map((act) => act.path + '/'),
		...finalRemoteFileTrashes.map((act) => act.path),
	];

	const summary = {
		uploads:
			finalUploadCreates.length +
			otherFileActions.filter((a) => a.kind === 'uploadUpdate').length,
		downloads: otherFileActions.filter((a) => a.kind === 'download').length,
		moves: localMoves.length + remoteMoves.length,
		conflicts: otherFileActions.filter((a) => a.kind === 'conflict').length,
		localDeletes: localDeletePreview.length,
		remoteDeletes: remoteDeletePreview.length,
		folderCreates: folderCreatesLocal.length + folderCreatesRemote.length,
		emptyDirRemovals: folderLocalRemovals.length,
	};

	return {
		actions,
		summary,
		deletePreview: {
			local: localDeletePreview.sort(),
			remote: remoteDeletePreview.sort(),
		},
	};
}
