import { TFile, TFolder, type App } from 'obsidian';
import type { LocalSnapshot } from '../types';
import { ancestorDirsOf, normalizeVaultPath, parentPathOf } from '../utils/path';
import { md5 } from '../utils/md5';

export type LocalWrite = <T extends { mtime: number } | void>(path: string, write: () => Promise<T>) => Promise<T>;

export function localFiles(
	app: App, snapshot: LocalSnapshot, check: () => void, folderCreated: () => void,
	commit: LocalWrite = (_, write) => write(),
) {
	const { vault } = app;
	const { adapter } = vault;

	async function verify(path: string) {
		const expected = snapshot.files[path];
		const stat = await adapter.stat(path);
		if (!expected && !stat) return;
		if (
			!expected ||
			!stat ||
			stat.type !== 'file' ||
			stat.mtime !== expected.mtime ||
			stat.size !== expected.size ||
			md5(await readLocalBinary(path, expected.isConfig)) !== expected.md5
		) {
			throw new Error('Local file changed during sync: ' + path);
		}
	}

	const ensureLocalFolder = async (folderPath: string, isConfig: boolean): Promise<void> => {
		const norm = normalizeVaultPath(folderPath);
		if (!norm) return;
		if (!isConfig && (vault.getFolderByPath(norm) || (await adapter.exists(norm)))) return;
		for (const dir of [...ancestorDirsOf(norm), norm]) {
			if ((!isConfig && vault.getFolderByPath(dir)) || await adapter.exists(dir)) continue;
			await commit(dir, async () => {
				check();
				if (isConfig) await adapter.mkdir(dir);
				else await vault.createFolder(dir);
				folderCreated();
			});
		}
	};

	const writeLocalBinary = async (
		path: string,
		content: ArrayBuffer,
		mtimeMs: number,
		isConfig: boolean,
		createOnly = false,
	): Promise<{ mtime: number; size: number }> => {
		const parent = parentPathOf(path);
		if (parent) await ensureLocalFolder(parent, isConfig);

		return commit(path, async () => {
			if (createOnly && snapshot.files[path]) throw new Error('Conflict copy exists.');
			await verify(path);
			check();
			if (isConfig) {
				await adapter.writeBinary(path, content, { mtime: mtimeMs });
				const stat = await adapter.stat(path);
				return {
					mtime: stat?.mtime ?? mtimeMs,
					size: stat?.size ?? content.byteLength,
				};
			}

			const existing = vault.getFileByPath(path);
			if (existing instanceof TFile) {
				if (!snapshot.files[path]) throw new Error('Local file appeared: ' + path);
				await vault.modifyBinary(existing, content, { mtime: mtimeMs });
				const updated = vault.getFileByPath(path);
				return {
					mtime: updated?.stat.mtime ?? mtimeMs,
					size: updated?.stat.size ?? content.byteLength,
				};
			}

			if (snapshot.files[path]) throw new Error('Missing local file: ' + path);
			const created = await vault.createBinary(path, content, { mtime: mtimeMs });
			return {
				mtime: created.stat.mtime,
				size: created.stat.size,
			};
		});
	};

	const readLocalBinary = async (path: string, isConfig: boolean): Promise<ArrayBuffer> => {
		if (!isConfig) {
			const file = vault.getFileByPath(path);
			if (file instanceof TFile) {
				return vault.readBinary(file);
			}
		}
		return adapter.readBinary(path);
	};

	const moveRecovery = async (from: string, path: string, hash: string) => {
		const file = vault.getFileByPath(from);
		if (!file || await adapter.exists(path)) throw new Error('Recovery path changed. Preview again.');
		const content = await vault.readBinary(file);
		if (md5(content) !== hash) throw new Error('Recovery copy changed. Preview again.');
		check();
		// 只移动已核对的副本，不改写其他笔记的链接。
		await vault.rename(file, path);
		return { stat: file.stat, content };
	};

	const trashLocalPath = async (path: string, isConfig: boolean): Promise<void> => {
		await verify(path);
		check();
		const file = vault.getAbstractFileByPath(path);
		if (!isConfig && file instanceof TFile) {
			await app.fileManager.trashFile(file);
		} else {
			await adapter.trashLocal(path);
		}
	};

	const removeLocalEmptyDir = async (dirPath: string, isConfig: boolean) => {
		if (!(await adapter.exists(dirPath))) return 'absent';
		const listed = await adapter.list(dirPath);
		// 安全底线：若磁盘上仍有任意残留文件或子目录（例如同步期间刚新建的），绝不误删
		if (listed.files.length > 0 || listed.folders.length > 0) {
			return 'protected';
		}
		check();
		if (!isConfig) {
			const folder = vault.getAbstractFileByPath(dirPath);
			if (folder instanceof TFolder) {
				await app.fileManager.trashFile(folder);
				return 'removed';
			}
		}
		await adapter.rmdir(dirPath, false);
		return 'removed';
	};

	return {
		exists: (path: string) => adapter.exists(path),
		moveRecovery,
		ensureLocalFolder,
		writeLocalBinary,
		readLocalBinary,
		trashLocalPath,
		removeLocalEmptyDir,
		verify,
	};
}
