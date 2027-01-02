import { normalizeVaultPath } from '../utils/path';

export type SelfWriteKind = 'file' | 'folder';
export type SelfWriteOp = 'create' | 'modify' | 'delete' | 'rename';

export interface SelfWriteSpec {
	path: string;
	kind: SelfWriteKind;
	op: SelfWriteOp;
	mtime?: number;
	size?: number;
	fromPath?: string;
}

export interface SelfWriteEntry {
	path: string;
	kind: SelfWriteKind;
	op: SelfWriteOp;
	mtime?: number;
	size?: number;
	fromPath?: string;
	expiresAt: number;
}

const MAX_SELF_WRITES = 1024;
const SELF_WRITE_TTL_MS = 5000;

/**
 * 插件自身写入本地库的有界账本。
 * 匹配的 Vault 事件会被一次性消费并抑制，避免同步后重复读盘核对；
 * 任何不匹配（不同 mtime/size、超出单次匹配或过期）的用户编辑均保留追踪。
 */
export class SelfWriteLedger {
	private entries = new Map<string, SelfWriteEntry[]>();
	private count = 0;

	record(spec: SelfWriteSpec, now = Date.now()): SelfWriteEntry {
		const path = normalizeVaultPath(spec.path);
		const entry: SelfWriteEntry = {
			path,
			kind: spec.kind,
			op: spec.op,
			mtime: spec.mtime,
			size: spec.size,
			fromPath: spec.fromPath ? normalizeVaultPath(spec.fromPath) : undefined,
			expiresAt: now + SELF_WRITE_TTL_MS,
		};
		if (this.count >= MAX_SELF_WRITES) this.prune(now);
		if (this.count >= MAX_SELF_WRITES) this.evictOldest();
		const list = this.entries.get(path);
		if (list) list.push(entry);
		else this.entries.set(path, [entry]);
		this.count++;
		return entry;
	}

	update(entry: SelfWriteEntry, patch: { mtime?: number; size?: number }, now = Date.now()): void {
		const list = this.entries.get(entry.path);
		if (!list || !list.includes(entry)) return;
		if (patch.mtime !== undefined) entry.mtime = patch.mtime;
		if (patch.size !== undefined) entry.size = patch.size;
		entry.expiresAt = now + SELF_WRITE_TTL_MS;
	}

	cancel(entry: SelfWriteEntry): void {
		const list = this.entries.get(entry.path);
		if (!list) return;
		const index = list.indexOf(entry);
		if (index < 0) return;
		list.splice(index, 1);
		this.count--;
		if (!list.length) this.entries.delete(entry.path);
	}

	consume(
		rawPath: string,
		kind: SelfWriteKind,
		op: 'create' | 'modify' | 'delete',
		stat?: { mtime: number; size: number },
		now = Date.now(),
	): boolean {
		const path = normalizeVaultPath(rawPath);
		const list = this.liveList(path, now);
		if (!list) return false;
		const index = list.findIndex((entry) => {
			if (entry.kind !== kind || entry.op !== op) return false;
			if (kind === 'file' && op !== 'delete') {
				return stat !== undefined && entry.mtime === stat.mtime && entry.size === stat.size;
			}
			return true;
		});
		if (index >= 0) {
			list.splice(index, 1);
			this.count--;
			if (!list.length) this.entries.delete(path);
			return true;
		}
		// 磁盘状态已偏离插件写入记录（例如用户立即修改了文件），清空该路径残留账本项以免误抑制。
		this.count -= list.length;
		this.entries.delete(path);
		return false;
	}

	consumeRename(
		rawFrom: string,
		rawTo: string,
		kind: SelfWriteKind,
		stat?: { mtime: number; size: number },
		now = Date.now(),
	): boolean {
		const fromPath = normalizeVaultPath(rawFrom);
		const toPath = normalizeVaultPath(rawTo);
		const list = this.liveList(toPath, now);
		if (!list) return false;
		const index = list.findIndex((entry) => {
			if (entry.kind !== kind || entry.op !== 'rename' || entry.fromPath !== fromPath) return false;
			if (kind === 'file' && entry.mtime !== undefined && entry.size !== undefined) {
				return stat !== undefined && entry.mtime === stat.mtime && entry.size === stat.size;
			}
			return true;
		});
		if (index >= 0) {
			list.splice(index, 1);
			this.count--;
			if (!list.length) this.entries.delete(toPath);
			return true;
		}
		this.count -= list.length;
		this.entries.delete(toPath);
		return false;
	}

	has(rawPath: string): boolean {
		return this.entries.size > 0 && this.entries.has(normalizeVaultPath(rawPath));
	}

	clear(): void {
		this.entries.clear();
		this.count = 0;
	}

	private liveList(path: string, now: number): SelfWriteEntry[] | undefined {
		const list = this.entries.get(path);
		if (!list) return undefined;
		let removed = 0;
		for (let i = list.length - 1; i >= 0; i--) {
			if (list[i]!.expiresAt <= now) {
				list.splice(i, 1);
				removed++;
			}
		}
		this.count -= removed;
		if (!list.length) {
			this.entries.delete(path);
			return undefined;
		}
		return list;
	}

	private prune(now: number): void {
		for (const path of [...this.entries.keys()]) {
			this.liveList(path, now);
		}
	}

	private evictOldest(): void {
		const firstKey = this.entries.keys().next().value;
		if (firstKey === undefined) return;
		const list = this.entries.get(firstKey);
		if (!list?.length) {
			this.entries.delete(firstKey);
			return;
		}
		list.shift();
		this.count--;
		if (!list.length) this.entries.delete(firstKey);
	}
}
