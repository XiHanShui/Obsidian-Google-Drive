import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { md5, md5String } from '../src/utils/md5';

const nodeMd5 = (input: string | Uint8Array) =>
	createHash('md5').update(input).digest('hex');

describe('pure JS md5', () => {
	it.each([
		'',
		'a',
		'abc',
		'message digest',
		'abcdefghijklmnopqrstuvwxyz',
		'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789',
		'1234567890'.repeat(8),
		'你好 Obsidian 🚀 笔记同步测试\n第二行',
	])('matches Node crypto MD5 for %j', (text) => {
		expect(md5String(text)).toBe(nodeMd5(text));
	});

	it('matches Node crypto MD5 for multi-block binary buffers', () => {
		const bytes = new Uint8Array(64 * 1024 + 17);
		for (let i = 0; i < bytes.length; i++) {
			bytes[i] = (i * 31 + 7) & 0xff;
		}
		expect(md5(bytes.buffer)).toBe(nodeMd5(bytes));
	});
});

it.each([55,56,63,64,65,119,120,128])('handles %i-byte slices without copying whole inputs',size=>{
	const data=Uint8Array.from({length:size+8},(_,i)=>i%256).subarray(4,4+size);
	expect(md5(data)).toBe(nodeMd5(data));
});
