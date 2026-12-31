import { afterEach, expect, it, vi } from 'vitest';
import { SyncScheduler } from '../src/sync/scheduler';
import { md5String } from '../src/utils/md5';
import { DEFAULT_SETTINGS } from '../src/types';
import type GDriveVaultSyncPlugin from '../src/main';

afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

it('keeps automatic work opt-in, coalesces edits during a sync and clears timers on unload', async () => {
	vi.useFakeTimers();
	vi.stubGlobal('window', globalThis);
	vi.stubGlobal('document', { visibilityState: 'visible' });
	const listeners = new Map<string, (file: { path: string }) => void>();
	const cleanup = vi.fn();
	const file = { path: 'a.md', stat: { mtime: 1000, size: 3 } };
	const read = vi.fn(async () => new TextEncoder().encode('old').buffer);
	const plugin = {
		settings: { ...DEFAULT_SETTINGS },
		app: {
			vault: {
				configDir: '.obsidian',
				getAbstractFileByPath: () => file,
				getFileByPath: () => file,
				readBinary: read,
				on: (event: string, fn: (file: { path: string }) => void) => listeners.set(event, fn),
			},
		},
		manifest: { id: 'gdrive-vault-sync-xhs' },
		auth: { hasCredentials: () => true },
		isBusy: false,
		triggerSync: vi.fn(),
		register: cleanup,
		registerEvent: vi.fn(),
		registerDomEvent: vi.fn(),
	};
	const scheduler = new SyncScheduler(plugin as unknown as GDriveVaultSyncPlugin);
	scheduler.start();
	const edit = listeners.get('modify')!;
	edit({ path: 'a.md' });
	await vi.advanceTimersByTimeAsync(180000);
	expect(plugin.triggerSync).not.toHaveBeenCalled();
	plugin.settings.autoSync = true;
	plugin.settings.pollIntervalMin = 3;
	scheduler.refresh();
	plugin.isBusy = true;
	edit({ path: 'a.md' });
	edit({ path: 'b.md' });
	await vi.advanceTimersByTimeAsync(20000);
	expect(plugin.triggerSync).not.toHaveBeenCalled();
	plugin.isBusy = false;
	scheduler.finish();
	await vi.advanceTimersByTimeAsync(15000);
	expect(plugin.triggerSync).toHaveBeenCalledTimes(1);
	const base = {
		'a.md': {
			path: 'a.md',
			id: 'a',
			parentId: 'root',
			type: 'file' as const,
			localMtime: 1000,
			localSize: 3,
			md5: md5String('old'),
			remoteModifiedTime: '',
		},
	};
	expect(scheduler.begin()).toEqual(new Set(['a.md', 'b.md']));
	plugin.isBusy = true;
	edit(file);
	await scheduler.reconcile(base);
	plugin.isBusy = false;
	scheduler.finish();
	await vi.advanceTimersByTimeAsync(16000);
	expect(plugin.triggerSync).toHaveBeenCalledTimes(1);
	scheduler.begin();
	plugin.isBusy = true;
	read.mockResolvedValueOnce(new TextEncoder().encode('new').buffer);
	edit(file);
	await scheduler.reconcile(base);
	plugin.isBusy = false;
	scheduler.finish();
	await vi.advanceTimersByTimeAsync(16000);
	expect(plugin.triggerSync).toHaveBeenCalledTimes(2);
	expect(scheduler.begin()).toEqual(new Set(['a.md']));
	scheduler.finish(false);
	expect(scheduler.begin()).toEqual(new Set(['a.md']));
	edit({ path: 'c.md' });
	const unload = cleanup.mock.calls[0]?.[0] as () => void;
	unload();
	await vi.advanceTimersByTimeAsync(180000);
	expect(plugin.triggerSync).toHaveBeenCalledTimes(2);
});

it('processes large attachments individually without overlapping small reads', async () => {
	const { mapBySize } = await import('../src/utils/async');
	let active = 0;
	let peak = 0;
	await mapBySize(
		[1, 8, 1, 12, 1],
		(size) => size * 1024 * 1024,
		3,
		async (size) => {
			active++;
			peak = Math.max(peak, active);
			await Promise.resolve();
			if (size >= 5) expect(active).toBe(1);
			active--;
		},
	);
	expect(peak).toBe(3);
});
