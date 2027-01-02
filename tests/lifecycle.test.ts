import { afterEach, expect, it, vi } from 'vitest';
import { SyncScheduler } from '../src/sync/scheduler';
import { DEFAULT_SETTINGS, type PluginSettings, type SyncResult } from '../src/types';
import type GDriveVaultSyncPlugin from '../src/main';
import type { SyncRequest } from '../src/ui/sync-workflow';

afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

function createSchedulerHarness(
	overrides: Partial<PluginSettings> = {},
	onSync?: (req: SyncRequest) => SyncResult | null | Promise<SyncResult | null>,
) {
	vi.useFakeTimers();
	vi.stubGlobal('window', globalThis);
	const doc = { visibilityState: 'visible' as 'visible' | 'hidden' };
	vi.stubGlobal('document', doc);
	const vaultListeners = new Map<string, (file: { path: string }, old?: string) => void>();
	const workspaceListeners = new Map<string, () => void>();
	const domListeners = new Map<string, () => void>();
	const cleanups: (() => void)[] = [];
	const calls: SyncRequest[] = [];
	const settings: PluginSettings = { ...DEFAULT_SETTINGS, ...overrides };
	let scheduler!: SyncScheduler;

	const plugin = {
		settings,
		unloadSignal: new AbortController().signal,
		app: {
			vault: {
				configDir: '.obsidian',
				on: (event: string, fn: (file: { path: string }, old?: string) => void) => {
					vaultListeners.set(event, fn);
					return () => vaultListeners.delete(event);
				},
			},
			workspace: {
				on: (event: string, fn: () => void) => {
					workspaceListeners.set(event, fn);
					return () => workspaceListeners.delete(event);
				},
			},
		},
		manifest: { id: 'gdrive-vault-sync-xhs' },
		auth: { hasCredentials: () => true },
		updateConnectionStatus: vi.fn(),
		triggerSync: vi.fn(async (req: SyncRequest) => {
			calls.push(req);
			return scheduler.withOperation(async signal =>
				scheduler.withSync(req, signal, async () => (onSync ? await onSync(req) : {
					skipped: 0, status: 'ok', uploads: 0, downloads: 0, moves: 0, movedItems: 0,
					deletes: 0, folderRemovals: 0, folderCreates: 0, conflicts: [], errors: [], durationMs: 1,
				})),
			);
		}),
		register: (fn: () => void) => cleanups.push(fn),
		registerEvent: (off: () => void) => cleanups.push(off),
		registerDomEvent: (_target: unknown, event: string, fn: () => void) => {
			domListeners.set(event, fn);
			cleanups.push(() => domListeners.delete(event));
		},
	};
	scheduler = new SyncScheduler(plugin as unknown as GDriveVaultSyncPlugin, vi.fn(async () => {}));
	scheduler.start();
	const unload = () => {
		for (const fn of cleanups.splice(0)) fn();
	};
	return { scheduler, plugin, settings, doc, vaultListeners, workspaceListeners, domListeners, calls, unload };
}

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

it('polls adaptively at 25s when active, backs off exponentially to pollIntervalMin, and resets on changes or edits', async () => {
	let nextChanges = 0;
	const { calls, vaultListeners, unload } = createSchedulerHarness(
		{ pollIntervalMin: 5, adaptivePolling: true, autoSync: false },
		() => {
			const downloads = nextChanges;
			nextChanges = 0;
			return {
				skipped: 0, status: 'ok', uploads: 0, downloads, moves: 0, movedItems: 0,
				deletes: 0, folderRemovals: 0, folderCreates: 0, conflicts: [], errors: [], durationMs: 1,
			};
		},
	);

	// 1st poll: 25s
	await vi.advanceTimersByTimeAsync(24999);
	expect(calls).toHaveLength(0);
	await vi.advanceTimersByTimeAsync(1);
	expect(calls).toHaveLength(1);
	expect(calls[0]).toMatchObject({ manual: false, trigger: 'poll' });

	// 2nd poll: +50s
	await vi.advanceTimersByTimeAsync(49999);
	expect(calls).toHaveLength(1);
	await vi.advanceTimersByTimeAsync(1);
	expect(calls).toHaveLength(2);

	// 3rd poll: +100s
	await vi.advanceTimersByTimeAsync(99999);
	expect(calls).toHaveLength(2);
	await vi.advanceTimersByTimeAsync(1);
	expect(calls).toHaveLength(3);

	// 4th poll: +200s
	await vi.advanceTimersByTimeAsync(199999);
	expect(calls).toHaveLength(3);
	await vi.advanceTimersByTimeAsync(1);
	expect(calls).toHaveLength(4);

	// 5th poll: capped at 300s (5 min)
	await vi.advanceTimersByTimeAsync(299999);
	expect(calls).toHaveLength(4);
	nextChanges = 1; // Non-empty sync resets backoff back to 25s
	await vi.advanceTimersByTimeAsync(1);
	expect(calls).toHaveLength(5);

	// 6th poll: back to 25s after non-empty sync
	await vi.advanceTimersByTimeAsync(24999);
	expect(calls).toHaveLength(5);
	await vi.advanceTimersByTimeAsync(1);
	expect(calls).toHaveLength(6);

	// Backed off to 50s now; a local edit (even with autoSync off) brings it back to active 25s
	vaultListeners.get('modify')!({ path: 'note.md' });
	await vi.advanceTimersByTimeAsync(24999);
	expect(calls).toHaveLength(6);
	await vi.advanceTimersByTimeAsync(1);
	expect(calls).toHaveLength(7);

	unload();
	expect(vi.getTimerCount()).toBe(0);
});

it('suspends adaptive polling while hidden and wakes on visible, focus, or online with cooldown', async () => {
	const { doc, domListeners, calls, unload } = createSchedulerHarness(
		{ pollIntervalMin: 5, adaptivePolling: true, syncOnFocus: false },
	);

	// Hide tab: polling suspends cleanly with zero timers
	doc.visibilityState = 'hidden';
	domListeners.get('visibilitychange')!();
	expect(vi.getTimerCount()).toBe(0);
	await vi.advanceTimersByTimeAsync(600000);
	expect(calls).toHaveLength(0);

	// Return visible: immediate lightweight wake + active 25s timer
	doc.visibilityState = 'visible';
	domListeners.get('visibilitychange')!();
	await vi.advanceTimersByTimeAsync(0);
	expect(calls).toHaveLength(1);

	// Rapid focus + online within 30s cooldown do not storm
	domListeners.get('focus')!();
	domListeners.get('online')!();
	await vi.advanceTimersByTimeAsync(0);
	expect(calls).toHaveLength(1);

	// Hide and return visible STILL within cooldown: no extra immediate wake, but timer resumes at 25s
	doc.visibilityState = 'hidden';
	domListeners.get('visibilitychange')!();
	expect(vi.getTimerCount()).toBe(0);
	await vi.advanceTimersByTimeAsync(5000);
	doc.visibilityState = 'visible';
	domListeners.get('visibilitychange')!();
	await vi.advanceTimersByTimeAsync(0);
	expect(calls).toHaveLength(1);
	await vi.advanceTimersByTimeAsync(25000);
	expect(calls).toHaveLength(2);

	// Let backoff increase and cooldown elapse, then online fires immediate wake and resets to 25s
	await vi.advanceTimersByTimeAsync(35000);
	domListeners.get('online')!();
	await vi.advanceTimersByTimeAsync(0);
	expect(calls).toHaveLength(3);
	expect(calls[2]).toMatchObject({ manual: false, trigger: 'online' });
	await vi.advanceTimersByTimeAsync(25000);
	expect(calls).toHaveLength(4);

	unload();
	expect(vi.getTimerCount()).toBe(0);
	expect(domListeners.size).toBe(0);
});

it('preserves fixed-interval polling when adaptivePolling is disabled and blocks background runs when manual or paused', async () => {
	const fixed = createSchedulerHarness({ pollIntervalMin: 3, adaptivePolling: false, syncOnFocus: false });
	await vi.advanceTimersByTimeAsync(179999);
	expect(fixed.calls).toHaveLength(0);
	fixed.domListeners.get('online')!();
	fixed.domListeners.get('focus')!();
	await vi.advanceTimersByTimeAsync(0);
	expect(fixed.calls).toHaveLength(0);
	await vi.advanceTimersByTimeAsync(1);
	expect(fixed.calls).toHaveLength(1);
	await vi.advanceTimersByTimeAsync(180000);
	expect(fixed.calls).toHaveLength(2);
	fixed.unload();

	const paused = createSchedulerHarness({
		pollIntervalMin: 1, adaptivePolling: true, autoSync: true, syncOnFocus: true, automaticPause: 'manual',
	});
	paused.vaultListeners.get('modify')!({ path: 'a.md' });
	paused.workspaceListeners.get('active-leaf-change')!();
	paused.domListeners.get('blur')!();
	paused.domListeners.get('focus')!();
	paused.domListeners.get('online')!();
	await vi.advanceTimersByTimeAsync(300000);
	expect(paused.calls).toHaveLength(0);
	paused.unload();
});

it('supports 3-second edit delay and flushes pending edits on note switch or blur without duplicate syncs', async () => {
	const { vaultListeners, workspaceListeners, domListeners, calls, scheduler, settings, unload } = createSchedulerHarness({
		autoSync: true,
		autoSyncDelaySec: 3,
		pollIntervalMin: 0,
	});

	// Nothing pending: blur and active-leaf-change do nothing
	workspaceListeners.get('active-leaf-change')!();
	domListeners.get('blur')!();
	await vi.advanceTimersByTimeAsync(1000);
	expect(calls).toHaveLength(0);

	// 3-second delay fires at exactly 3000ms
	vaultListeners.get('modify')!({ path: 'a.md' });
	await vi.advanceTimersByTimeAsync(2999);
	expect(calls).toHaveLength(0);
	await vi.advanceTimersByTimeAsync(1);
	expect(calls).toHaveLength(1);
	expect(calls[0]).toMatchObject({ manual: false, trigger: 'edit' });

	// With longer 15s delay, active-leaf-change + blur coalesce and flush promptly without firing again at 15s
	await scheduler.saveSettings(async () => {
		settings.autoSyncDelaySec = 15;
	});
	vaultListeners.get('modify')!({ path: 'b.md' });
	await vi.advanceTimersByTimeAsync(500);
	workspaceListeners.get('active-leaf-change')!();
	domListeners.get('blur')!();
	await vi.advanceTimersByTimeAsync(500);
	expect(calls).toHaveLength(2);
	await vi.advanceTimersByTimeAsync(20000);
	expect(calls).toHaveLength(2);

	// Unload while a flush is armed leaves zero timers and fires zero syncs
	vaultListeners.get('modify')!({ path: 'c.md' });
	domListeners.get('blur')!();
	unload();
	expect(vi.getTimerCount()).toBe(0);
	await vi.advanceTimersByTimeAsync(20000);
	expect(calls).toHaveLength(2);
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
