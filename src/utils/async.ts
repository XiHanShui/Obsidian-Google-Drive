const SMALL_FILE_THRESHOLD = 512 * 1024;
const LARGE_FILE_THRESHOLD = 5 * 1024 * 1024;
const MEDIUM_CONCURRENCY_CAP = 4;

export interface AimdOptions {
	initial: number;
	min?: number;
	max: number;
}

/**
 * AIMD（加性增、乘性减）自适应并发控制器：
 * 每个无限流完整波次 +1 探测上限，遇到 429/403 限流立即减半。
 */
export class AimdController {
	private current: number;
	private readonly min: number;
	private readonly max: number;
	private cleanInWave = 0;

	constructor(options: AimdOptions) {
		this.min = Math.max(1, options.min ?? 2);
		this.max = Math.max(this.min, options.max);
		this.current = Math.min(this.max, Math.max(this.min, options.initial));
	}

	get limit(): number {
		return this.current;
	}

	onSuccess(): void {
		this.cleanInWave++;
		if (this.cleanInWave >= this.current) {
			this.cleanInWave = 0;
			if (this.current < this.max) {
				this.current++;
			}
		}
	}

	onRateLimit(): void {
		this.cleanInWave = 0;
		this.current = Math.max(this.min, Math.floor(this.current / 2));
	}
}

export function createTransferAimd(isDesktop: boolean): AimdController {
	return new AimdController(
		isDesktop ? { initial: 8, min: 2, max: 16 } : { initial: 4, min: 2, max: 8 },
	);
}

export const sleep = (ms: number, signal?: AbortSignal): Promise<void> => {
	if (signal?.aborted) {
		try {
			signal.throwIfAborted();
		} catch (err) {
			return Promise.reject(err instanceof Error ? err : new Error('Aborted'));
		}
	}
	return new Promise((resolve, reject) => {
		const onAbort = () => {
			window.clearTimeout(timer);
			try {
				signal?.throwIfAborted();
				reject(new Error('Aborted'));
			} catch (err) {
				reject(err instanceof Error ? err : new Error('Aborted'));
			}
		};
		const timer = window.setTimeout(() => {
			signal?.removeEventListener('abort', onAbort);
			resolve();
		}, ms);
		signal?.addEventListener('abort', onAbort, { once: true });
	});
};

/**
 * Bounded concurrency worker pool. Preserves result order and never starts
 * more than `concurrency` workers simultaneously.
 */
export async function mapConcurrent<T, R>(
	items: readonly T[],
	concurrency: number,
	worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
	if (items.length === 0) return [];
	const limit = Math.max(1, Math.min(concurrency, items.length));
	const results = new Array<R>(items.length);
	let nextIndex = 0;

	const runWorker = async () => {
		while (true) {
			const current = nextIndex++;
			if (current >= items.length) break;
			const item = items[current] as T;
			results[current] = await worker(item, current);
		}
	};

	await Promise.all(Array.from({ length: limit }, () => runWorker()));
	return results;
}

export async function mapAdaptive<T, R>(
	items: readonly T[],
	controller: AimdController,
	worker: (item: T, index: number) => Promise<R>,
	cap?: number,
): Promise<R[]> {
	if (items.length === 0) return [];
	const results = new Array<R>(items.length);
	let nextIndex = 0;
	let active = 0;
	let completed = 0;
	let failed = false;

	return new Promise<R[]>((resolve, reject) => {
		const pump = () => {
			if (failed) return;
			if (completed === items.length) {
				resolve(results);
				return;
			}
			const limit = Math.max(1, cap === undefined ? controller.limit : Math.min(controller.limit, cap));
			while (!failed && active < limit && nextIndex < items.length) {
				const current = nextIndex++;
				const item = items[current] as T;
				active++;
				Promise.resolve()
					.then(() => worker(item, current))
					.then(
						(value) => {
							results[current] = value;
							active--;
							completed++;
							if (value !== false) controller.onSuccess();
							pump();
						},
						(err) => {
							active--;
							if (!failed) {
								failed = true;
								reject(err instanceof Error ? err : new Error(String(err)));
							}
						},
					);
			}
		};

		pump();
	});
}

// 按文件体积分层调度：小文件走 AIMD、中等文件限流至 4、大附件严格串行避免占满内存。
export async function mapBySize<T>(
	items: readonly T[],
	size: (item: T) => number,
	concurrency: number | AimdController,
	worker: (item: T) => Promise<void | boolean>,
) {
	if (typeof concurrency === 'number') {
		const large: T[] = [];
		const small: T[] = [];
		for (const item of items) (size(item) >= LARGE_FILE_THRESHOLD ? large : small).push(item);
		await mapConcurrent(small, concurrency, worker);
		for (const item of large) await worker(item);
		return;
	}

	const small: T[] = [];
	const medium: T[] = [];
	const large: T[] = [];
	for (const item of items) {
		const bytes = size(item);
		if (bytes >= LARGE_FILE_THRESHOLD) large.push(item);
		else if (bytes >= SMALL_FILE_THRESHOLD) medium.push(item);
		else small.push(item);
	}
	await mapAdaptive(small, concurrency, (item) => worker(item));
	await mapAdaptive(medium, concurrency, (item) => worker(item), MEDIUM_CONCURRENCY_CAP);
	for (const item of large) await worker(item);
}
