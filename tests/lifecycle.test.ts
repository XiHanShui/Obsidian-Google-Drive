import { afterEach, expect, it, vi } from 'vitest';
import { SyncScheduler } from '../src/sync/scheduler';
import { DEFAULT_SETTINGS } from '../src/types';
import type GDriveVaultSyncPlugin from '../src/main';

afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

it('keeps automatic work opt-in, coalesces edits while busy and clears timers on unload', async () => {
	vi.useFakeTimers();
	vi.stubGlobal('window', globalThis);
	vi.stubGlobal('document', { visibilityState: 'visible' });
	const listeners = new Map<string, (file: { path: string }) => void>();
	const cleanup = vi.fn();
	const plugin = {
		settings: { ...DEFAULT_SETTINGS },
		app: {
			vault: {
				configDir: '.obsidian',
				on: (event: string, fn: (file: { path: string }) => void) => listeners.set(event, fn),
			},
		},
		manifest: { id: 'gdrive-vault-sync-xhs' },
		auth: { hasCredentials: () => true },
		triggerSync: vi.fn(),
		register: cleanup,
		registerEvent: vi.fn(),
		registerDomEvent: vi.fn(),
	};
	const scheduler = new SyncScheduler(plugin as unknown as GDriveVaultSyncPlugin, vi.fn());
	scheduler.start();
	const edit = listeners.get('modify')!;
	edit({ path: 'a.md' });
	await vi.advanceTimersByTimeAsync(180000);
	expect(plugin.triggerSync).not.toHaveBeenCalled();
	await scheduler.saveSettings(async () => {
		plugin.settings.autoSync = true;
		plugin.settings.pollIntervalMin = 3;
	});
	await scheduler.withOperation(async () => {
		edit({ path: 'a.md' });
		edit({ path: 'b.md' });
		await vi.advanceTimersByTimeAsync(20000);
		expect(plugin.triggerSync).not.toHaveBeenCalled();
	});
	await vi.advanceTimersByTimeAsync(15000);
	expect(plugin.triggerSync).toHaveBeenCalledTimes(1);
	edit({ path: 'c.md' });
	const unload = cleanup.mock.calls[0]?.[0] as () => void;
	unload();
	await vi.advanceTimersByTimeAsync(180000);
	expect(plugin.triggerSync).toHaveBeenCalledTimes(1);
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
