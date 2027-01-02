import { TFile, TFolder, type Vault } from 'obsidian';
import type { BaseEntry, LocalSnapshot } from '../types';
import { mapBySize } from '../utils/async';
import { md5 } from '../utils/md5';
import { normalizeVaultPath } from '../utils/path';

interface PendingHashTask {
	path: string;
	rawPath: string;
	mtime: number;
	size: number;
	isConfig: boolean;
	tfile?: TFile;
}

function cached(prev: BaseEntry | undefined, mtime: number, size: number) {
	return prev?.type === 'file' && prev.localMtime === mtime && prev.localSize === size ? prev.md5 : '';
}

/**
 * 扫描本地 Vault（以及可选的 .obsidian 白名单配置）。
 * 采用 mtime + size 剪枝：若与上次快照一致则直接复用 MD5，避免读取未变动的文件。
 */
export async function scanLocalVault(
	vault: Vault,
	base: Record<string, BaseEntry>,
	pathFilter: (path: string, kind: 'file' | 'folder') => boolean,
	syncConfigDir: boolean,
	dirtyPaths?: ReadonlySet<string>,
	rename?: { from: string; to: string },
) {
	const snapshot: LocalSnapshot = {
		files: Object.create(null) as LocalSnapshot['files'],
		folders: Object.create(null) as LocalSnapshot['folders'],
	};
	const hashTasks: PendingHashTask[] = [];
	const provisional: PendingHashTask[] = [];
	const seen = new Set<string>();
	let reusedCount = 0;

	for (const abstractFile of vault.getAllLoadedFiles()) {
		if (!abstractFile.path || abstractFile.path === '/') continue;
		const normPath = normalizeVaultPath(abstractFile.path);
		if (!normPath) continue;
		if (seen.has(normPath)) throw new Error('Ambiguous local path: ' + normPath);
		seen.add(normPath);

		if (abstractFile instanceof TFolder) {
			if (!pathFilter(normPath, 'folder')) continue;
			snapshot.folders[normPath] = {
				path: normPath,
				type: 'folder',
				isConfig: false,
			};
		} else if (abstractFile instanceof TFile) {
			if (!pathFilter(normPath, 'file')) continue;
			const mtime = abstractFile.stat.mtime;
			const size = abstractFile.stat.size;
			const prev = base[normPath];
			const old = !prev && rename && normPath.startsWith(rename.to + '/')
				? rename.from + normPath.slice(rename.to.length) : undefined;
			const hash = dirtyPaths?.has(normPath) || (old && dirtyPaths?.has(old)) ? ''
				: cached(old ? base[old] : prev, mtime, size);
			if (old && hash) provisional.push({
				path: normPath, rawPath: abstractFile.path, mtime, size, isConfig: false, tfile: abstractFile,
			});
			if (hash) {
				snapshot.files[normPath] = {
					path: normPath,
					type: 'file',
					mtime,
					size,
					md5: hash,
					isConfig: false,
				};
				reusedCount++;
			} else {
				hashTasks.push({
					path: normPath,
					rawPath: abstractFile.path,
					mtime,
					size,
					isConfig: false,
					tfile: abstractFile,
				});
			}
		}
	}

	if (syncConfigDir) {
		await scanConfigDirectory(vault, vault.configDir, base, pathFilter, snapshot, hashTasks, () => {
			reusedCount++;
		});
	}

	const read = (tasks: PendingHashTask[]) => mapBySize(
		tasks,
		(task) => task.size,
		4,
		async (task) => {
			const buffer = task.tfile
				? await vault.readBinary(task.tfile)
				: await vault.adapter.readBinary(task.rawPath);
			snapshot.files[task.path] = {
				path: task.path,
				type: 'file',
				mtime: task.mtime,
				size: buffer.byteLength,
				md5: md5(buffer),
				isConfig: task.isConfig,
			};
		},
	);

	await read(hashTasks);
	return {
		snapshot,
		provisional: provisional.length,
		verifyProvisional: () => read(provisional),
		hashedCount: hashTasks.length,
		reusedCount,
	};
}

async function scanConfigDirectory(
	vault: Vault,
	configDir: string,
	base: Record<string, BaseEntry>,
	pathFilter: (path: string, kind: 'file' | 'folder') => boolean,
	snapshot: LocalSnapshot,
	hashTasks: PendingHashTask[],
	onReuse: () => void,
): Promise<void> {
	const adapter = vault.adapter;
	if (!(await adapter.exists(configDir))) return;

	const queue: string[] = [configDir];
	while (queue.length > 0) {
		const dir = queue.shift();
		if (!dir) break;
		const normDir = normalizeVaultPath(dir);
		if (!pathFilter(normDir, 'folder')) continue;

		snapshot.folders[normDir] = { path: normDir, type: 'folder', isConfig: true };

		const listed = await adapter.list(dir);
		for (const subFolder of listed.folders) {
			const normSub = normalizeVaultPath(subFolder);
			if (pathFilter(normSub, 'folder')) {
				queue.push(subFolder);
			}
		}

		for (const filePath of listed.files) {
			const normFile = normalizeVaultPath(filePath);
			if (!pathFilter(normFile, 'file')) continue;

			const stat = await adapter.stat(filePath);
			if (!stat) continue;

			const prev = base[normFile];
			const hash = cached(prev, stat.mtime, stat.size);
			if (hash) {
				snapshot.files[normFile] = {
					path: normFile,
					type: 'file',
					mtime: stat.mtime,
					size: stat.size,
					md5: hash,
					isConfig: true,
				};
				onReuse();
			} else {
				hashTasks.push({
					path: normFile,
					rawPath: filePath,
					mtime: stat.mtime,
					size: stat.size,
					isConfig: true,
				});
			}
		}
	}
}
