import { it, expect } from 'vitest';
import { MarkdownBases, mergeMarkdown } from '../src/sync/markdown';

it.each(['\n', '\r\n'])('keeps independent edits and exact line endings with %j', newline => {
	const base = ['开始', '保留', '结束', ''].join(newline);
	expect(mergeMarkdown(base, base.replace('开始', '甲'), base.replace('结束', '乙')))
		.toBe(['甲', '保留', '乙', ''].join(newline));
	expect(mergeMarkdown(base, '标题' + newline + base, base + '补充')).toBe('标题' + newline + base + '补充');
});

it.each([
	['a\nb\nc', 'a\nB\nc', 'a\nC\nc'],
	['a\nb\nc', 'a\nA\nb\nc', 'a\nB\nb\nc'],
	['a\nb\nc', 'A\nb\nc', 'a\nB\nc'],
	['a\na\nc\nd', 'a\nc\nd', 'a\na\nc\nD'],
	['---\nb\nc', 'a\nb\nc', '---\nb\nC'],
	['a\nb\nc', 'A\nb\nc', 'a\nb\n\0'],
])('declines unsafe or ambiguous edits to %j', (base, local, remote) => {
	expect(mergeMarkdown(base, local, remote)).toBeUndefined();
});

it('limits the session cache and does not retain binary attachments or large notes', () => {
	const cache = new MarkdownBases();
	for (let i = 0; i < 9; i++) cache.remember('x.md', String(i), new ArrayBuffer(128 * 1024));
	cache.remember('x.pdf', 'pdf', new ArrayBuffer(1));
	cache.remember('x.md', 'large', new ArrayBuffer(129 * 1024));
	for (const hash of ['pdf', 'large', '0']) expect(cache.get(hash)).toBeUndefined();
	expect(cache.get('8')?.byteLength).toBe(128 * 1024);
	cache.clear();
	expect(cache.get('8')).toBeUndefined();
});
