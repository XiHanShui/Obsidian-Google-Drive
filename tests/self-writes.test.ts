import { describe, expect, it } from 'vitest';
import { SelfWriteLedger } from '../src/sync/self-writes';

describe('SelfWriteLedger', () => {
	it('suppresses a matching file write once and preserves an immediate same-stat user edit', () => {
		const ledger = new SelfWriteLedger();
		ledger.record({ path: 'note.md', kind: 'file', op: 'modify', mtime: 1000, size: 12 }, 100);

		expect(ledger.consume('note.md', 'file', 'modify', { mtime: 1000, size: 12 }, 101)).toBe(true);
		expect(ledger.consume('note.md', 'file', 'modify', { mtime: 1000, size: 12 }, 101)).toBe(false);
	});

	it('rejects mismatched stat and invalidates stale entries for that path', () => {
		const ledger = new SelfWriteLedger();
		ledger.record({ path: 'note.md', kind: 'file', op: 'modify', mtime: 1000, size: 12 }, 100);

		expect(ledger.consume('note.md', 'file', 'modify', { mtime: 1001, size: 12 }, 105)).toBe(false);
		expect(ledger.consume('note.md', 'file', 'modify', { mtime: 1000, size: 12 }, 106)).toBe(false);
	});

	it('expires entries after TTL and supports update/cancel without resurrecting consumed records', () => {
		const ledger = new SelfWriteLedger();
		const entry = ledger.record({ path: 'a.md', kind: 'file', op: 'create', mtime: 1000, size: 5 }, 100);
		ledger.update(entry, { mtime: 1002, size: 6 }, 200);
		expect(ledger.consume('a.md', 'file', 'create', { mtime: 1002, size: 6 }, 250)).toBe(true);
		// Updating a consumed token must not re-insert it
		ledger.update(entry, { mtime: 1002, size: 6 }, 260);
		expect(ledger.consume('a.md', 'file', 'create', { mtime: 1002, size: 6 }, 261)).toBe(false);

		const cancelled = ledger.record({ path: 'b.md', kind: 'file', op: 'modify', mtime: 2000, size: 3 }, 300);
		ledger.cancel(cancelled);
		expect(ledger.consume('b.md', 'file', 'modify', { mtime: 2000, size: 3 }, 301)).toBe(false);

		ledger.record({ path: 'c.md', kind: 'file', op: 'modify', mtime: 3000, size: 4 }, 1000);
		expect(ledger.consume('c.md', 'file', 'modify', { mtime: 3000, size: 4 }, 6001)).toBe(false);
	});

	it('handles rename suppression and bounds total tracked entries', () => {
		const ledger = new SelfWriteLedger();
		ledger.record({ path: 'New/a.md', fromPath: 'Old/a.md', kind: 'file', op: 'rename', mtime: 500, size: 9 }, 10);
		expect(ledger.consumeRename('Old/a.md', 'New/a.md', 'file', { mtime: 500, size: 9 }, 20)).toBe(true);
		expect(ledger.consumeRename('Old/a.md', 'New/a.md', 'file', { mtime: 500, size: 9 }, 21)).toBe(false);

		for (let i = 0; i < 1200; i++) {
			ledger.record({ path: `f-${i}.md`, kind: 'file', op: 'create', mtime: i, size: 1 }, 100);
		}
		// Oldest entry was evicted once capacity (1024) was exceeded, while newest entry remains tracked
		expect(ledger.has('f-0.md')).toBe(false);
		expect(ledger.consume('f-1199.md', 'file', 'create', { mtime: 1199, size: 1 }, 101)).toBe(true);
	});
});
