export interface AsyncSemaphore {
  run<T>(fn: () => Promise<T>): Promise<T>;
  activeCount(): number;
  pendingCount(): number;
}

/**
 * Process-wide async semaphore to bound total concurrent Official Pool media jobs
 * across multiple batch projects.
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
  };

  const release = (): void => {
    // Hand the occupied slot directly to the next waiter.
    const next = waiters.shift();
    if (next) next();
    else active -= 1;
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
 * - Official Studio Pool supports up to 10 concurrent media tasks.
 * - BYOK providers default to 2 (optionally configurable up to 3)
 */
export function resolveVideoConcurrency(isOfficial: boolean, byokLimit = 2): number {
  if (isOfficial) return 10;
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

// Stop scheduling after a failure, but let already submitted images finish and save.
export async function runReferenceBatch<T extends { index: number }>(
  jobs: T[],
  files: Record<number, string>,
  generate: (job: T, canSubmit: () => boolean) => Promise<void>,
  progress: (done: number, total: number) => void,
  paused: () => boolean = () => false,
  concurrency: 1 | 2 = 2,
): Promise<void> {
  const missing = jobs.filter(job => !files[job.index]);
  if (!missing.length) return;
  let done = jobs.length - missing.length;
  let failed = false;
  const canSubmit = () => !failed && !paused();
  progress(done, jobs.length);
  const result = await runWithConcurrency(missing, concurrency, async job => {
    try {
      await generate(job, canSubmit);
      if (files[job.index]) progress(++done, jobs.length);
    } catch (err) {
      failed = true;
      throw err;
    }
  }, { shouldStop: () => !canSubmit() });
  if (result.errors.length) throw result.errors[0].error;
}
