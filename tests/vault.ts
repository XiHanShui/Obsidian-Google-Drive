import { vi } from 'vitest';
import { TFile, TFolder } from 'obsidian';

export function createInMemoryEnv(initialFiles: Record<string, string>, initialFolders: string[]) {
	const files = new Map<string, { content: ArrayBuffer; mtime: number }>();
	const folders = new Set<string>(initialFolders);

	for (const [path, text] of Object.entries(initialFiles)) {
		const buf = new TextEncoder().encode(text).buffer;
		files.set(path, { content: buf, mtime: 1000 });
	}

	const makeTFile = (path: string, mtime = 1000, size = 0): TFile =>
		Object.assign(new TFile(), { path, stat: { mtime, size } });
	const makeTFolder = (path: string): TFolder => Object.assign(new TFolder(), { path, children: [] });

	const getAllLoadedFiles = () => {
		const out: (TFile | TFolder)[] = [];
		for (const f of folders) {
			out.push(makeTFolder(f));
		}
		for (const [p, data] of files.entries()) {
			out.push(makeTFile(p, data.mtime, data.content.byteLength));
		}
		return out;
	};

	const adapter = {
		exists: vi.fn(async (p: string) => files.has(p) || folders.has(p)),
		read: vi.fn(async (p: string) => {
			const entry = files.get(p);
			if (!entry) throw new Error(`Not found: ${p}`);
			return new TextDecoder().decode(entry.content);
		}),
		readBinary: vi.fn(async (p: string) => {
			const entry = files.get(p);
			if (!entry) throw new Error(`Not found: ${p}`);
			return entry.content;
		}),
		write: vi.fn(async (p: string, data: string) => {
			const buf = new TextEncoder().encode(data).buffer;
			files.set(p, { content: buf, mtime: Date.now() });
		}),
		append: vi.fn(async (p: string, data: string) => {
			const previous = new TextDecoder().decode(files.get(p)?.content);
			files.set(p, { content: new TextEncoder().encode(previous + data).buffer, mtime: Date.now() });
		}),
		writeBinary: vi.fn(async (p: string, data: ArrayBuffer, opts?: { mtime?: number }) => {
			files.set(p, { content: data, mtime: opts?.mtime ?? Date.now() });
		}),
		stat: vi.fn(async (p: string) => {
			const f = files.get(p);
			if (f) return { type: 'file', mtime: f.mtime, size: f.content.byteLength };
			if (folders.has(p)) return { type: 'folder', mtime: 0, size: 0 };
			return null;
		}),
		mkdir: vi.fn(async (p: string) => {
			folders.add(p);
		}),
		list: vi.fn(async (dir: string) => {
			const prefix = `${dir}/`;
			const childFiles: string[] = [];
			const childFolders: string[] = [];
			for (const p of files.keys()) {
				if (p.startsWith(prefix) && !p.slice(prefix.length).includes('/')) {
					childFiles.push(p);
				}
			}
			for (const d of folders) {
				if (d.startsWith(prefix) && !d.slice(prefix.length).includes('/')) {
					childFolders.push(d);
				}
			}
			return { files: childFiles, folders: childFolders };
		}),
		rmdir: vi.fn(async (p: string) => {
			folders.delete(p);
		}),
		remove: vi.fn(async (p: string) => {
			files.delete(p);
		}),
		rename: vi.fn(async (from: string, to: string) => {
			const data = files.get(from);
			if (data) {
				files.delete(from);
				files.set(to, data);
			}
		}),
		trashLocal: vi.fn(async (p: string) => {
			files.delete(p);
			folders.delete(p);
			return true;
		}),
		trashSystem: vi.fn(async (p: string) => {
			files.delete(p);
			folders.delete(p);
			return true;
		}),
	};

	const vault = {
		configDir: '.obsidian',
		getName: () => 'TestVault',
		adapter,
		getAllLoadedFiles: vi.fn(getAllLoadedFiles),
		getAbstractFileByPath: vi.fn((p: string) => {
			const f = files.get(p);
			if (f) return makeTFile(p, f.mtime, f.content.byteLength);
			if (folders.has(p)) return makeTFolder(p);
			return null;
		}),
		getFileByPath: vi.fn((p: string) => {
			const f = files.get(p);
			return f ? makeTFile(p, f.mtime, f.content.byteLength) : null;
		}),
		getFolderByPath: vi.fn((p: string) => {
			if (!folders.has(p)) return null;
			const folder = makeTFolder(p);
			folder.children = getAllLoadedFiles().filter(f => f.path.startsWith(p + '/') && !f.path.slice(p.length + 1).includes('/'));
			return folder;
		}),
		readBinary: vi.fn(async (file: TFile) => {
			const entry = files.get(file.path);
			if (!entry) throw new Error(`Missing ${file.path}`);
			return entry.content;
		}),
		rename: vi.fn(async (file: TFile, to: string) => {
			if (files.has(to) || folders.has(to)) throw new Error('Destination exists.');
			await adapter.rename(file.path, to);
			file.path = to;
		}),
		createBinary: vi.fn(async (p: string, data: ArrayBuffer, opts?: { mtime?: number }) => {
			const mtime = opts?.mtime ?? Date.now();
			files.set(p, { content: data, mtime });
			return makeTFile(p, mtime, data.byteLength);
		}),
		process: vi.fn(async (file: TFile, change: (source: string) => string) => {
			const next = change(await adapter.read(file.path));
			await adapter.write(file.path, next);
			file.stat.mtime = files.get(file.path)!.mtime;
			file.stat.size = files.get(file.path)!.content.byteLength;
			return next;
		}),
		modifyBinary: vi.fn(async (file: TFile, data: ArrayBuffer, opts?: { mtime?: number }) => {
			const mtime = opts?.mtime ?? Date.now();
			files.set(file.path, { content: data, mtime });
		}),
		createFolder: vi.fn(async (p: string) => {
			folders.add(p);
			return makeTFolder(p);
		}),
	};

	const app = {
		vault,
		fileManager: {
			trashFile: vi.fn(async (file: TFile | TFolder) => {
				files.delete(file.path);
				folders.delete(file.path);
			}),
			renameFile: vi.fn(async (file: TFile | TFolder, newPath: string) => {
				if (folders.has(file.path)) {
					for (const path of [...folders]) {
						if (path !== file.path && !path.startsWith(file.path + '/')) continue;
						folders.delete(path);
						folders.add(newPath + path.slice(file.path.length));
					}
					for (const [path, entry] of [...files]) {
						if (!path.startsWith(file.path + '/')) continue;
						files.delete(path);
						files.set(newPath + path.slice(file.path.length), entry);
					}
					return;
				}
				const data = files.get(file.path);
				if (data) {
					files.delete(file.path);
					files.set(newPath, data);
				}
			}),
		},
	};

	return { app, files, folders, adapter };
}
