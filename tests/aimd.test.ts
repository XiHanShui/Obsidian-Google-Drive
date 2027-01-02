import { describe, expect, it } from 'vitest';
import { AimdController, createTransferAimd, mapBySize } from '../src/utils/async';

const flushTick = () => new Promise<void>((resolve) => queueMicrotask(resolve));

describe('AIMD adaptive concurrency (#43)', () => {
	it('ramps desktop 8 -> 16 by +1 per clean wave and halves immediately on rate limit down to min 2', () => {
		const aimd = createTransferAimd(true);
		expect(aimd.limit).toBe(8);

		// 7 clean completions do not ramp yet; 8th completes the wave -> 9
		for (let i = 0; i < 7; i++) aimd.onSuccess();
		expect(aimd.limit).toBe(8);
		aimd.onSuccess();
		expect(aimd.limit).toBe(9);

		// Ramp all the way to cap 16
		for (let target = 10; target <= 16; target++) {
			const wave = aimd.limit;
			for (let i = 0; i < wave; i++) aimd.onSuccess();
			expect(aimd.limit).toBe(target);
		}
		// Further clean waves stay capped at 16
		for (let i = 0; i < 32; i++) aimd.onSuccess();
		expect(aimd.limit).toBe(16);

		// Immediate halving on rate limit: 16 -> 8 -> 4 -> 2 -> 2
		aimd.onRateLimit();
		expect(aimd.limit).toBe(8);
		// Partial clean wave before another rate limit resets cleanly
		for (let i = 0; i < 5; i++) aimd.onSuccess();
		expect(aimd.limit).toBe(8);
		aimd.onRateLimit();
		expect(aimd.limit).toBe(4);
		aimd.onRateLimit();
		expect(aimd.limit).toBe(2);
		aimd.onRateLimit();
		expect(aimd.limit).toBe(2);
	});

	it('bounds mobile AIMD to start at 4 and cap at 8', () => {
		const aimd = createTransferAimd(false);
		expect(aimd.limit).toBe(4);
		for (let i = 0; i < 100; i++) aimd.onSuccess();
		expect(aimd.limit).toBe(8);
		aimd.onRateLimit();
		expect(aimd.limit).toBe(4);
	});

	it('transfers 319 small files above concurrency 4 on desktop, halves on 429 burst, and loses zero items', async () => {
		const aimd = createTransferAimd(true);
		const items = Array.from({ length: 319 }, (_, i) => ({ id: i, size: 50 * 1024 }));
		const completed = new Set<number>();
		let active = 0;
		let peakBeforeBurst = 0;
		let burstTriggered = false;
		let limitRightAfterBurst = 0;
		let activeAfterDrain = 0;
		let sampledAfterDrain = false;

		await mapBySize(
			items,
			(item) => item.size,
			aimd,
			async (item) => {
				active++;
				if (!burstTriggered) peakBeforeBurst = Math.max(peakBeforeBurst, active);
				// Trigger a simulated 429 burst once concurrency ramps past 8
				if (!burstTriggered && aimd.limit >= 10) {
					burstTriggered = true;
					const before = aimd.limit;
					aimd.onRateLimit();
					limitRightAfterBurst = aimd.limit;
					expect(limitRightAfterBurst).toBe(Math.max(2, Math.floor(before / 2)));
				} else if (burstTriggered && !sampledAfterDrain && item.id > 150 && item.id < 200) {
					activeAfterDrain = Math.max(activeAfterDrain, active);
					sampledAfterDrain = true;
				}
				await flushTick();
				completed.add(item.id);
				active--;
			},
		);

		expect(completed.size).toBe(319);
		expect(peakBeforeBurst).toBeGreaterThan(8);
		expect(peakBeforeBurst).toBeLessThanOrEqual(16);
		expect(burstTriggered).toBe(true);
		expect(limitRightAfterBurst).toBeLessThanOrEqual(8);
		expect(activeAfterDrain).toBeLessThanOrEqual(16);
	});

	it('enforces size tiers: small (<512 KB) AIMD, medium (512 KB..5 MB) <= 4, large (>=5 MB) strictly serial', async () => {
		const aimd = new AimdController({ initial: 8, min: 2, max: 16 });
		const items = [
			...Array.from({ length: 24 }, (_, i) => ({ id: `s-${i}`, size: 100 * 1024, tier: 'small' as const })),
			...Array.from({ length: 10 }, (_, i) => ({ id: `m-${i}`, size: 1024 * 1024, tier: 'medium' as const })),
			...Array.from({ length: 3 }, (_, i) => ({ id: `l-${i}`, size: 6 * 1024 * 1024, tier: 'large' as const })),
		];
		const done: string[] = [];
		let active = 0;
		const peak = { small: 0, medium: 0, large: 0 };

		await mapBySize(
			items,
			(item) => item.size,
			aimd,
			async (item) => {
				active++;
				peak[item.tier] = Math.max(peak[item.tier], active);
				if (item.tier === 'large') expect(active).toBe(1);
				await flushTick();
				done.push(item.id);
				active--;
			},
		);

		expect(done).toHaveLength(items.length);
		expect(peak.small).toBeGreaterThanOrEqual(8);
		expect(peak.small).toBeLessThanOrEqual(16);
		expect(peak.medium).toBe(4);
		expect(peak.large).toBe(1);
	});

	it('does not ramp AIMD concurrency when workers return false for swallowed failures', async () => {
		const aimd = new AimdController({ initial: 4, min: 2, max: 16 });
		const items = Array.from({ length: 32 }, (_, i) => ({ id: i, size: 1024 }));
		await mapBySize(
			items,
			(item) => item.size,
			aimd,
			async () => {
				await flushTick();
				return false;
			},
		);
		expect(aimd.limit).toBe(4);
	});
});
