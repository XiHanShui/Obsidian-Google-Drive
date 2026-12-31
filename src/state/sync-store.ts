import type { DataAdapter } from 'obsidian';
import { createEmptySyncState, type BaseEntry, type SyncLogEntry, type SyncState } from '../types';
import { normalizeVaultPath } from '../utils/path';

const MAX_LOGS = 200;

type DiskState = Omit<SyncState, 'version' | 'base'> & {
	version: 1 | 2;
	base: Record<string, BaseEntry | [string, number]>;
};

// 只共享完全一致的元数据，部分失败时独立保留旧基线。
function encode(state: SyncState) {
	const base = Object.create(null) as DiskState['base'];
	for (const path in state.base) {
		const b = state.base[path]!;
		const n = state.remoteNodes[b.id];
		base[path] =
			n &&
			!n.trashed &&
			b.path === path &&
			n.id === b.id &&
			n.parentId === b.parentId &&
			n.type === b.type &&
			n.size === b.localSize &&
			n.md5 === b.md5 &&
			n.modifiedTime === b.remoteModifiedTime
				? [b.id, b.localMtime]
				: b;
	}
	return JSON.stringify({ ...state, version: 2, base });
}

function decode(state: DiskState, receipt?: string): SyncState {
	if (
		(state.version !== 1 && state.version !== 2) ||
		!state.base ||
		typeof state.base !== 'object' ||
		Array.isArray(state.base) ||
		!state.remoteNodes ||
		typeof state.remoteNodes !== 'object' ||
		Array.isArray(state.remoteNodes) ||
		typeof state.rootFolderId !== 'string' ||
		typeof state.changesPageToken !== 'string' ||
		(!state.rootFolderId && Object.keys(state.base).length)
	)
		throw new Error('Invalid sync index. Review the target before resetting it.');
	if (receipt && state.revision) {
		Object.setPrototypeOf(state.base, null);
		const lines = receipt.split('\n');
		// 只重放本次接收已写完的行，保留原游标。最后一行可能因进程退出而截断。
		if (lines[0] === state.revision) {
			for (const line of lines.slice(1, -1)) {
				const record = JSON.parse(line) as [string] | [string, string, number];
				const [path, id, mtime] = record;
				// 仅写入了意向时，不能判断文件是否已创建后又被用户删除。留待双向预览处理。
				if (record.length === 1 && typeof path === 'string') {
					(state.receiptPaths ??= []).push(path);
					continue;
				}
				if (typeof path !== 'string' || typeof id !== 'string' || typeof mtime !== 'number' || !Number.isFinite(mtime) ||
					path in state.base) throw new Error('Invalid download record.');
				state.base[path] = [id, mtime];
			}
		}
	}
	for (const path in state.base) {
		const entry = state.base[path];
		if (!Array.isArray(entry)) {
			if (entry?.path !== path || !entry.id || (entry.type !== 'file' && entry.type !== 'folder'))
				throw new Error('Invalid sync baseline.');
			continue;
		}
		const [id, localMtime] = entry;
		const n = state.remoteNodes[id];
		if (
			state.version !== 2 ||
			entry.length !== 2 ||
			!Number.isFinite(localMtime) ||
			!n ||
			n.id !== id ||
			n.trashed ||
			(n.type !== 'file' && n.type !== 'folder') ||
			typeof n.md5 !== 'string' ||
			typeof n.modifiedTime !== 'string' ||
			!Number.isFinite(n.size)
		)
			throw new Error('Missing or invalid sync metadata.');
		state.base[path] = {
			path,
			id,
			localMtime,
			type: n.type,
			parentId: n.parentId,
			localSize: n.size,
			md5: n.md5,
			remoteModifiedTime: n.modifiedTime,
		};
	}
	state.version = 1;
	return state as SyncState;
}

export class SyncStore {
	private statePath: string;
	private adapter: DataAdapter;
	private logs: SyncLogEntry[] = [];
	private hasReceipt = false;
	private failure?: SyncLogEntry;

	constructor(adapter: DataAdapter, configDir: string, pluginId: string) {
		this.adapter = adapter;
		this.statePath = normalizeVaultPath(`${configDir}/plugins/${pluginId}/local-state.json`);
	}

	getStateFilePath(): string {
		return this.statePath;
	}

	private get failurePath() {
		return this.statePath.replace(/local-state\.json$/, 'local-failure.json');
	}

	async loadFailure() {
		try {
			if (!await this.adapter.exists(this.failurePath)) return;
			const entry = JSON.parse(await this.adapter.read(this.failurePath)) as SyncLogEntry;
			if (entry.level === 'error' && Number.isFinite(entry.timestamp) &&
				typeof entry.message === 'string' && entry.message.length <= 1200) this.failure = entry;
		} catch {
			this.log('warn', 'Could not read the last failure summary.');
		}
	}

	getLastFailure() {
		return this.failure && new Date(this.failure.timestamp).toLocaleString() + ' · ' + this.failure.message;
	}

	async saveFailure(message?: string, clearUnreadable = false) {
		if (!message && !this.failure && !clearUnreadable) return true;
		try {
			if (message) {
				this.failure = { level: 'error', timestamp: Date.now(), message: message.slice(0, 1200) };
				await this.adapter.write(this.failurePath, JSON.stringify(this.failure));
			} else {
				if (await this.adapter.exists(this.failurePath)) await this.adapter.remove(this.failurePath);
				this.failure = undefined;
			}
			return true;
		} catch {
			this.log('warn', 'Could not update the local failure summary. Check local storage.');
			return false;
		}
	}

	private get cursorPath(): string {
		return this.statePath.replace(/local-state\.json$/, 'local-cursor.json');
	}

	private get receiptPath(): string {
		return this.statePath.replace(/local-state\.json$/, 'local-receipt.log');
	}

	async beginReceipt(state: SyncState, check: () => void) {
		check();
		await this.adapter.write(this.receiptPath, state.revision + '\n');
		this.hasReceipt = true;
		let pending = Promise.resolve();
		return (entry: BaseEntry | string) => {
			// 卸载时也要写完已完成的回执，避免重试恢复本地已删除的文件。
			const record = typeof entry === 'string' ? [entry] : [entry.path, entry.id, entry.localMtime];
			pending = pending.then(() => this.adapter.append(this.receiptPath, JSON.stringify(record) + '\n'));
			return pending;
		};
	}

	private get previousPath() {
		return this.statePath + '.previous';
	}

	async load(): Promise<SyncState> {
		const path = await this.adapter.exists(this.statePath) ? this.statePath : this.previousPath;
		if (path === this.previousPath && !await this.adapter.exists(path)) return createEmptySyncState();
		const disk = JSON.parse(await this.adapter.read(path)) as DiskState;
		this.hasReceipt = !!disk.pendingMerge && await this.adapter.exists(this.receiptPath);
		const state = decode(disk, this.hasReceipt ? await this.adapter.read(this.receiptPath) : undefined);
		// 小游标只对同一份快照生效，中断后宁可重放变更。
		if (state.revision && (await this.adapter.exists(this.cursorPath))) {
			try {
				const cursor = JSON.parse(await this.adapter.read(this.cursorPath)) as Partial<SyncState>;
				if (
					cursor.revision === state.revision &&
					typeof cursor.changesPageToken === 'string' &&
					cursor.changesPageToken &&
					typeof cursor.lastSyncAt === 'number'
				) {
					state.changesPageToken = cursor.changesPageToken;
					state.lastSyncAt = cursor.lastSyncAt;
					if (cursor.selection) state.selection = cursor.selection;
				}
			} catch {
				this.log('warn', 'Replaying changes from the last full checkpoint.');
			}
		}
		return state;
	}

	async saveCursor({ revision, changesPageToken, lastSyncAt, selection }: SyncState): Promise<void> {
		await this.adapter.write(
			this.cursorPath,
			JSON.stringify({ revision, changesPageToken, lastSyncAt, selection }),
		);
	}

	async save(state: SyncState, check?: () => void): Promise<void> {
		const dir = this.statePath.slice(0, this.statePath.lastIndexOf('/'));
		if (dir && !(await this.adapter.exists(dir))) {
			check?.();
			await this.adapter.mkdir(dir);
		}
		check?.();
		state.revision = Date.now().toString(36) + Math.random().toString(36).slice(2);
		// 不依赖适配器支持覆盖式重命名。替换中断时 load 仍能读到原快照和对应回执。
		const staged = this.statePath + '.next';
		await this.adapter.write(staged, encode(state));
		check?.();
		if (await this.adapter.exists(this.statePath)) {
			if (await this.adapter.exists(this.previousPath)) await this.adapter.remove(this.previousPath);
			await this.adapter.rename(this.statePath, this.previousPath);
		}
		await this.adapter.rename(staged, this.statePath);
		try {
			if (await this.adapter.exists(this.previousPath)) await this.adapter.remove(this.previousPath);
		} catch {
			this.log('warn', 'Could not remove the previous local index.');
		}
		if (this.hasReceipt) {
			check?.();
			try {
				await this.adapter.remove(this.receiptPath);
				this.hasReceipt = false;
			} catch {
				this.log('warn', 'Could not remove the obsolete download record.');
			}
		}
	}

	async reset(): Promise<SyncState> {
		const empty = createEmptySyncState();
		await this.save(empty);
		// 新快照已经使旧游标失效，清理失败也不能把重置报告为未执行。
		try {
			if (await this.adapter.exists(this.cursorPath)) await this.adapter.remove(this.cursorPath);
			if (await this.adapter.exists(this.receiptPath)) await this.adapter.remove(this.receiptPath);
		} catch {
			this.log('warn', 'Index reset. Could not remove the obsolete cursor file.');
		}
		return empty;
	}

	log(level: SyncLogEntry['level'], message: string): void {
		this.logs.push({
			timestamp: Date.now(),
			level,
			message,
		});
		if (this.logs.length > MAX_LOGS) {
			this.logs.splice(0, this.logs.length - MAX_LOGS);
		}
	}

	getLogs(): readonly SyncLogEntry[] {
		return this.failure ? [...this.logs, this.failure] : this.logs;
	}

	async clearLogs() {
		if (!await this.saveFailure(undefined, true)) return false;
		this.logs = [];
		return true;
	}
}
