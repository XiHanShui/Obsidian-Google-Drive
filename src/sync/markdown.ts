import type { App } from 'obsidian';
import type { BaseEntry, LocalFileEntry } from '../types';
import { beforeMergePath } from '../utils/path';
import { md5 } from '../utils/md5';
import { writeRecoveryCopy } from './recovery-copy';
import type { SelfWriteLedger } from './self-writes';

const MAX_NOTE = 128 * 1024;
const MAX_BYTES = 1024 * 1024;

// 只复用本次会话已经传输的正文，不为合并申请额外权限或创建持久化正文索引。
export class MarkdownBases {
	private notes = new Map<string, ArrayBuffer>();
	private bytes = 0;

	remember(path: string, hash: string, data: ArrayBuffer) {
		if (!/\.md$/i.test(path) || !data.byteLength || data.byteLength > MAX_NOTE || this.notes.has(hash)) return;
		while (this.notes.size >= 128 || this.bytes + data.byteLength > MAX_BYTES) {
			const first = this.notes.keys().next().value!;
			this.bytes -= this.notes.get(first)!.byteLength;
			this.notes.delete(first);
		}
		this.notes.set(hash, data.slice(0));
		this.bytes += data.byteLength;
	}

	get(hash: string) { return this.notes.get(hash); }

	clear() {
		this.notes.clear();
		this.bytes = 0;
	}
}

// 每端仅认一个连续修改区间。重复行导致边界不唯一时保留两份原文。
function edit(base: string[], next: string[]) {
	let start = 0, tail = 0;
	const limit = Math.min(base.length, next.length);
	while (start < limit && base[start] === next[start]) start++;
	while (tail < limit && base[base.length - 1 - tail] === next[next.length - 1 - tail]) tail++;
	if (start + tail > limit) return;
	return { start, end: base.length - tail, lines: next.slice(start, next.length - tail) };
}

export function mergeMarkdown(base: string, local: string, remote: string) {
	const split = (s: string) => s.split('\n');
	if ([base, local, remote].some(s => !s || s.includes('\0') || s.includes('\uFEFF') ||
		/^---\s*$/m.test(s) || /^(?: {0,3})(?:```|~~~)/m.test(s) || /\r(?!\n)/.test(s) ||
		s.replaceAll('\r\n', '').includes('\n') && s.includes('\r\n') ||
		s.includes('\r\n') !== base.includes('\r\n'))) return;
	const original = split(base);
	const a = edit(original, split(local));
	const b = edit(original, split(remote));
	if (!a || !b) return;
	const [first, last] = a.start < b.start ? [a, b] : [b, a];
	if (first.end >= last.start) return;
	return [...original.slice(0, first.start), ...first.lines, ...original.slice(first.end, last.start),
		...last.lines, ...original.slice(last.end)].join('\n');
}

export async function mergeNote(app: App, file: LocalFileEntry, base: BaseEntry, ancestor: ArrayBuffer,
	remote: ArrayBuffer, check: () => void, selfWrites?: SelfWriteLedger) {
	const note = app.vault.getFileByPath(file.path);
	if (!note || Math.max(file.size, remote.byteLength) > MAX_NOTE || md5(ancestor) !== base.md5) return;
	const data = await app.vault.readBinary(note);
	if (md5(data) !== file.md5) throw new Error('Local note changed.');
	let merged: string | undefined;
	const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
	const encode = (text: string) => new TextEncoder().encode(text).buffer;
	try {
		merged = mergeMarkdown(decoder.decode(ancestor), decoder.decode(data), decoder.decode(remote));
	} catch { return; }
	if (!merged) return;
	const backup = await writeRecoveryCopy(app, file.path, data, check, beforeMergePath(file.path));
	check();
	const saved = app.vault.getFileByPath(backup);
	if (!saved || md5(await app.vault.readBinary(saved)) !== file.md5) throw new Error('Backup verification failed.');
	check();
	const content = encode(merged);
	const token = selfWrites?.record({
		path: file.path,
		kind: 'file',
		op: 'modify',
		mtime: Date.now(),
		size: content.byteLength,
	});
	try {
		await app.vault.process(note, current => {
			check();
			if (note.path !== file.path || md5(encode(current)) !== file.md5) throw new Error('Local note changed.');
			return merged;
		});
	} catch (error) {
		if (token) selfWrites?.cancel(token);
		throw error;
	}
	if (token) selfWrites?.update(token, { mtime: note.stat.mtime, size: content.byteLength });
	return { ...file, mtime: note.stat.mtime, size: content.byteLength, md5: md5(content) };
}
