import type { DataAdapter } from 'obsidian';
import { createEmptySyncState, type SyncLogEntry, type SyncState } from '../types';
import type { ReceiptRecord } from '../sync/receive-only';
import { normalizeVaultPath } from '../utils/path';
import { MarkdownBases } from '../sync/markdown';
import { cloneSyncState, decodeSnapshot, encodeSnapshot, sameJson } from './codec';
import {
	encodeCursorWalRecord,
	encodeWalRecord,
	MAX_WAL_BYTES,
	MAX_WAL_ENTRIES,
	replayWal,
	utf8ByteLength,
} from './wal';

const MAX_LOGS = 200;

type FileStamp = { exists: false } | { exists: true; mtime: number; size: number };

interface CacheStamps {
	state: FileStamp;
	previous: FileStamp;
	wal: FileStamp;
	cursor: FileStamp;
	receipt: FileStamp;
}

interface StateCache {
	state: SyncState;
	snapshotVersion: 1 | 2 | 3;
	snapshotRevision: string;
	walEntries: number;
	walBytes: number;
	walNeedsCompaction: boolean;
	stamps: CacheStamps;
}

export interface CommitOptions {
	compact?: boolean;
}

async function stampOf(adapter: DataAdapter, path: string): Promise<FileStamp> {
	const stat = typeof adapter.stat === 'function' ? await adapter.stat(path) : null;
	if (!stat || stat.type !== 'file') return { exists: false };
	return { exists: true, mtime: stat.mtime, size: stat.size };
}

function sameStamp(a: FileStamp, b: FileStamp): boolean {
	return a.exists === b.exists && (!a.exists || (b.exists && a.mtime === b.mtime && a.size === b.size));
}

export class SyncStore {
	private statePath: string;
	private adapter: DataAdapter;
	readonly markdown = new MarkdownBases();
	private logs: SyncLogEntry[] = [];
	private hasReceipt = false;
	private failure?: SyncLogEntry;
	private cache?: StateCache;

	constructor(adapter: DataAdapter, configDir: string, pluginId: string) {
		this.adapter = adapter;
		this.statePath = normalizeVaultPath(`${configDir}/plugins/${pluginId}/local-state.json`);
	}

	getStateFilePath(): string {
		return this.statePath;
	}

	clearCache(): void {
		this.cache = undefined;
	}

	private get failurePath() {
		return this.statePath.replace(/local-state\.json$/, 'local-failure.json');
	}

	async loadFailure() {
		try {
			if (!await this.adapter.exists(this.failurePath)) return;
			const entry = JSON.parse(await this.adapter.read(this.failurePath)) as SyncLogEntry;
			if (entry.level === 'error' && Number.isFinite(entry.timestamp) &&
				typeof entry.message === 'string' && entry.message.length <= 1200) this.failure = { level: 'error', timestamp: entry.timestamp, message: entry.message };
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

	private get walPath(): string {
		return this.statePath.replace(/local-state\.json$/, 'local-state.wal');
	}

	private get cursorPath(): string {
		return this.statePath.replace(/local-state\.json$/, 'local-cursor.json');
	}

	private get receiptPath(): string {
		return this.statePath.replace(/local-state\.json$/, 'local-receipt.log');
	}

	private get previousPath() {
		return this.statePath + '.previous';
	}

	private async captureStamps(): Promise<CacheStamps> {
		const [state, previous, wal, cursor, receipt] = await Promise.all([
			stampOf(this.adapter, this.statePath),
			stampOf(this.adapter, this.previousPath),
			stampOf(this.adapter, this.walPath),
			stampOf(this.adapter, this.cursorPath),
			stampOf(this.adapter, this.receiptPath),
		]);
		return { state, previous, wal, cursor, receipt };
	}

	private async isCacheFresh(): Promise<boolean> {
		if (!this.cache) return false;
		const { stamps } = this.cache;
		const [state, wal, cursor] = await Promise.all([
			stampOf(this.adapter, this.statePath),
			stampOf(this.adapter, this.walPath),
			stampOf(this.adapter, this.cursorPath),
		]);
		if (!sameStamp(state, stamps.state) || !sameStamp(wal, stamps.wal) || !sameStamp(cursor, stamps.cursor)) {
			return false;
		}
		if (!state.exists || stamps.previous.exists) {
			const previous = await stampOf(this.adapter, this.previousPath);
			if (!sameStamp(previous, stamps.previous)) return false;
		}
		if (this.cache.state.pendingMerge || stamps.receipt.exists) {
			const receipt = await stampOf(this.adapter, this.receiptPath);
			if (!sameStamp(receipt, stamps.receipt)) return false;
		}
		return true;
	}

	async beginReceipt(state: SyncState, check: () => void) {
		check();
		this.cache = undefined;
		await this.adapter.write(this.receiptPath, state.revision + '\n');
		this.hasReceipt = true;
		let pending = Promise.resolve();
		return (record: ReceiptRecord) => {
			pending = pending.then(() => this.adapter.append(this.receiptPath, JSON.stringify(record) + '\n'));
			return pending;
		};
	}

	async load(): Promise<SyncState> {
		if (await this.isCacheFresh()) {
			return cloneSyncState(this.cache!.state);
		}
		this.cache = undefined;
		const hasState = await this.adapter.exists(this.statePath);
		const path = hasState ? this.statePath : this.previousPath;
		if (!hasState && !(await this.adapter.exists(path))) {
			const empty = createEmptySyncState();
			this.cache = {
				state: cloneSyncState(empty),
				snapshotVersion: 3,
				snapshotRevision: '',
				walEntries: 0,
				walBytes: 0,
				walNeedsCompaction: false,
				stamps: await this.captureStamps(),
			};
			return empty;
		}
		const raw = await this.adapter.read(path);
		const preview = JSON.parse(raw) as { pendingMerge?: boolean };
		this.hasReceipt = !!preview.pendingMerge && await this.adapter.exists(this.receiptPath);
		const { state, version } = decodeSnapshot(raw, this.hasReceipt ? await this.adapter.read(this.receiptPath) : undefined);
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

		let walEntries = 0;
		let walBytes = 0;
		let walNeedsCompaction = !hasState;
		if (state.revision && (await this.adapter.exists(this.walPath))) {
			const replay = replayWal(state, await this.adapter.read(this.walPath), state.revision);
			walEntries = replay.entries;
			walBytes = replay.bytes;
			if (replay.needsCompaction) walNeedsCompaction = true;
			if (replay.warn) this.log('warn', 'Recovered sync index from partial write-ahead log.');
		}

		this.cache = {
			state: cloneSyncState(state),
			snapshotVersion: version,
			snapshotRevision: state.revision ?? '',
			walEntries,
			walBytes,
			walNeedsCompaction,
			stamps: await this.captureStamps(),
		};
		return state;
	}

	private async appendWalLine(line: string, next: SyncState, check?: () => void): Promise<void> {
		check?.();
		const cache = this.cache!;
		try {
			if (cache.walEntries === 0) await this.adapter.write(this.walPath, line);
			else await this.adapter.append(this.walPath, line);
			cache.state = cloneSyncState(next);
			cache.walEntries++;
			cache.walBytes += utf8ByteLength(line);
			cache.stamps.wal = await stampOf(this.adapter, this.walPath);
		} catch (error) {
			this.cache = undefined;
			throw error;
		}
	}

	async saveCursor(state: SyncState, check?: () => void): Promise<void> {
		const { revision, changesPageToken, lastSyncAt, selection } = state;
		const cached = this.cache;
		if (
			cached &&
			revision &&
			revision === cached.state.revision &&
			changesPageToken === cached.state.changesPageToken &&
			sameJson(selection, cached.state.selection)
		) {
			return;
		}
		if (cached && cached.walNeedsCompaction) {
			await this.save(state, check);
			return;
		}
		if (cached && cached.walEntries > 0 && revision && revision === cached.snapshotRevision) {
			const line = encodeCursorWalRecord(state, cached.snapshotRevision, cached.walEntries + 1);
			if (cached.walEntries < MAX_WAL_ENTRIES && cached.walBytes + utf8ByteLength(line) <= MAX_WAL_BYTES) {
				await this.appendWalLine(line, state, check);
				return;
			}
			await this.save(state, check);
			return;
		}
		try {
			check?.();
			await this.adapter.write(
				this.cursorPath,
				JSON.stringify({ revision, changesPageToken, lastSyncAt, selection }),
			);
			if (this.cache && this.cache.state.revision === revision) {
				this.cache.state.changesPageToken = changesPageToken;
				this.cache.state.lastSyncAt = lastSyncAt;
				if (selection) {
					this.cache.state.selection = {
						...selection,
						configGroups: [...selection.configGroups],
						pausedPaths: [...selection.pausedPaths],
					};
				}
				this.cache.stamps.cursor = await stampOf(this.adapter, this.cursorPath);
			}
		} catch (error) {
			this.cache = undefined;
			throw error;
		}
	}

	async commit(state: SyncState, check?: () => void, options?: CommitOptions): Promise<void> {
		const cached = this.cache;
		const canAppendWal =
			!options?.compact &&
			cached !== undefined &&
			cached.snapshotVersion === 3 &&
			Boolean(state.revision) &&
			state.revision === cached.snapshotRevision &&
			!cached.walNeedsCompaction &&
			!state.pendingMerge &&
			!cached.state.pendingMerge &&
			!this.hasReceipt &&
			state.rootFolderId === cached.state.rootFolderId &&
			sameJson(state.target, cached.state.target) &&
			sameJson(state.receiptPaths, cached.state.receiptPaths) &&
			cached.walEntries < MAX_WAL_ENTRIES;

		if (canAppendWal) {
			const line = encodeWalRecord(cached.state, state, cached.snapshotRevision, cached.walEntries + 1);
			if (cached.walBytes + utf8ByteLength(line) <= MAX_WAL_BYTES) {
				await this.appendWalLine(line, state, check);
				return;
			}
		}
		await this.save(state, check);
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
		try {
			await this.adapter.write(staged, encodeSnapshot(state));
			check?.();
			if (await this.adapter.exists(this.statePath)) {
				if (await this.adapter.exists(this.previousPath)) await this.adapter.remove(this.previousPath);
				await this.adapter.rename(this.statePath, this.previousPath);
			}
			await this.adapter.rename(staged, this.statePath);
		} catch (error) {
			this.cache = undefined;
			throw error;
		}
		try {
			if (await this.adapter.exists(this.previousPath)) await this.adapter.remove(this.previousPath);
		} catch {
			this.log('warn', 'Could not remove the previous local index.');
		}
		try {
			if (await this.adapter.exists(this.walPath)) await this.adapter.remove(this.walPath);
			if (await this.adapter.exists(this.cursorPath)) await this.adapter.remove(this.cursorPath);
		} catch {
			this.log('warn', 'Could not remove the obsolete write-ahead log.');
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
		this.cache = {
			state: cloneSyncState(state),
			snapshotVersion: 3,
			snapshotRevision: state.revision,
			walEntries: 0,
			walBytes: 0,
			walNeedsCompaction: false,
			stamps: await this.captureStamps(),
		};
	}

	private async refreshStamps(): Promise<void> {
		if (this.cache) this.cache.stamps = await this.captureStamps();
	}

	async reset(): Promise<SyncState> {
		this.cache = undefined;
		const empty = createEmptySyncState();
		await this.save(empty);
		this.markdown.clear();
		// 新快照已经使旧游标失效，清理失败也不能把重置报告为未执行。
		try {
			if (await this.adapter.exists(this.walPath)) await this.adapter.remove(this.walPath);
			if (await this.adapter.exists(this.cursorPath)) await this.adapter.remove(this.cursorPath);
			if (await this.adapter.exists(this.receiptPath)) await this.adapter.remove(this.receiptPath);
		} catch {
			this.log('warn', 'Index reset. Could not remove the obsolete cursor file.');
		}
		await this.refreshStamps();
		return empty;
	}

	log(level: SyncLogEntry['level'], message: string, file?: Pick<SyncLogEntry, 'action' | 'path' | 'from'>): void {
		this.logs.push({
			...file,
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
