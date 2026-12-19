export interface AsyncSemaphore {
  run<T>(fn: () => Promise<T>): Promise<T>;
  activeCount(): number;
  pendingCount(): number;
}

/**
 * Process-wide async semaphore to bound total concurrent Official Pool media jobs
 * across multiple batch projects (matching Seoul OFFICIAL_MEDIA_PER_USER_CONCURRENCY=2).
 */
export function createSemaphore(maxConcurrency: number): AsyncSemaphore {
  const limit = Math.max(1, Math.floor(maxConcurrency || 1));
  let active = 0;
  const waiters: Array<() => void> = [];

  const acquire = async (): Promise<void> => {
    if (active < limit) {
      active += 1;
      return;
    }
    await new Promise<void>((resolve) => {
      waiters.push(resolve);
    });
    active += 1;
  };

  const release = (): void => {
    active = Math.max(0, active - 1);
    const next = waiters.shift();
    if (next) next();
  };

  return {
    async run<T>(fn: () => Promise<T>): Promise<T> {
      await acquire();
      try {
        return await fn();
      } finally {
        release();
      }
    },
    activeCount: () => active,
    pendingCount: () => waiters.length,
  };
}

export interface ConcurrencyOptions {
  shouldStop?: () => boolean;
}

export interface ConcurrencyPoolResult<T> {
  completed: number;
  errors: Array<{ item: T; index: number; error: unknown }>;
  stoppedEarly: boolean;
}

/**
 * Resolve safe per-project video generation concurrency:
 * - Official Studio Pool is pinned to 2 (matching Seoul OFFICIAL_MEDIA_PER_USER_CONCURRENCY=2)
 * - BYOK providers default to 2 (optionally configurable up to 3)
 */
export function resolveVideoConcurrency(isOfficial: boolean, byokLimit = 2): number {
  if (isOfficial) return 2;
  return Math.max(1, Math.min(3, Math.round(byokLimit || 2)));
}

/**
 * Run async tasks over `items` with a bounded worker pool.
 * Never launches more than `concurrency` in-flight tasks simultaneously.
 */
export async function runWithConcurrency<T>(
  items: T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<void>,
  opts?: ConcurrencyOptions,
): Promise<ConcurrencyPoolResult<T>> {
  const limit = Math.max(1, Math.floor(concurrency || 1));
  let cursor = 0;
  let completed = 0;
  let stoppedEarly = false;
  const errors: Array<{ item: T; index: number; error: unknown }> = [];

  const runWorker = async (): Promise<void> => {
    while (true) {
      if (opts?.shouldStop?.()) {
        stoppedEarly = true;
        return;
      }
      const idx = cursor;
      if (idx >= items.length) return;
      cursor += 1;
      const item = items[idx];
      try {
        await worker(item, idx);
        completed += 1;
      } catch (error) {
        errors.push({ item, index: idx, error });
      }
    }
  };

  const workerCount = Math.min(limit, items.length);
  await Promise.all(Array.from({ length: workerCount }, () => runWorker()));

  return { completed, errors, stoppedEarly };
}
