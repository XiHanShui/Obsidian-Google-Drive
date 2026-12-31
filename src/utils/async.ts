export const sleep = (ms: number): Promise<void> =>
	new Promise((resolve) => {
		window.setTimeout(resolve, ms);
	});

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

// 只让小文件并行，避免同时持有多个大附件的完整缓冲区。
export async function mapBySize<T>(
	items: readonly T[],
	size: (item: T) => number,
	concurrency: number,
	worker: (item: T) => Promise<void>,
) {
	const large: T[] = [];
	const small: T[] = [];
	for (const item of items) (size(item) >= 5 * 1024 * 1024 ? large : small).push(item);
	await mapConcurrent(small, concurrency, worker);
	for (const item of large) await worker(item);
}
