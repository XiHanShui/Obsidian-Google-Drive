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

function decode(raw: string): SyncState {
	const state = JSON.parse(raw) as DiskState;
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

	constructor(adapter: DataAdapter, configDir: string, pluginId: string) {
		this.adapter = adapter;
		this.statePath = normalizeVaultPath(`${configDir}/plugins/${pluginId}/local-state.json`);
	}

	getStateFilePath(): string {
		return this.statePath;
	}

	private get cursorPath(): string {
		return this.statePath.replace(/local-state\.json$/, 'local-cursor.json');
	}

	async load(): Promise<SyncState> {
		if (!(await this.adapter.exists(this.statePath))) return createEmptySyncState();
		const state = decode(await this.adapter.read(this.statePath));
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
		await this.adapter.write(this.statePath, encode(state));
	}

	async reset(): Promise<SyncState> {
		const empty = createEmptySyncState();
		await this.save(empty);
		// 新快照已经使旧游标失效，清理失败也不能把重置报告为未执行。
		try {
			if (await this.adapter.exists(this.cursorPath)) await this.adapter.remove(this.cursorPath);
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
		return this.logs;
	}

	clearLogs(): void {
		this.logs = [];
	}
}
