import { RETRY, backoffDelay, retriesExhausted } from '@/core/algo/backoff';
import { JOBS_CHANNEL, type JobQueue, LEASE_MS } from '@/core/db/jobs';
import type { Job, JobKind } from '@/core/db/models';

/**
 * The job runner (§7.7).
 *
 * Runs on the page's main thread and delegates the expensive part — decode,
 * resize, encode, hash — to the image worker. Keeping the orchestration here
 * rather than in the worker means one Dexie connection per tab: a second
 * connection from a worker would compete for `versionchange` transactions,
 * the same reason the service worker stays out of IndexedDB (ADR 0003).
 * Claiming a job is a few milliseconds of IndexedDB; the frames go to the
 * worker, not to this loop. See ADR 0006.
 *
 * ## One runner across tabs
 *
 * The loop runs inside a Web Lock, the browser's primitive for cross-tab
 * leader election. With two tabs open, the second waits on the lock and takes
 * over the moment the first closes. The lease in the queue remains the safety
 * net for a runner that dies without releasing it.
 */

/** Retry with backoff. Also how an unclassified error is treated. */
export class TransientError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TransientError';
  }
}

/** Will never succeed — fail now rather than spend four retries finding out. */
export class PermanentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PermanentError';
  }
}

/** Not attempted, e.g. offline. Rescheduled without charging an attempt. */
export class DeferError extends Error {
  constructor(
    message: string,
    readonly delayMs: number,
  ) {
    super(message);
    this.name = 'DeferError';
  }
}

export type JobHandler = (job: Job) => Promise<void>;
export type HandlerMap = Partial<Record<JobKind, JobHandler>>;

export interface RunnerOptions {
  queue: JobQueue;
  handlers: HandlerMap;
  now?: () => number;
  /** Must be shorter than the lease, or a slow job is re-claimed while running. */
  timeoutMs?: number;
  onError?: (job: Job, error: unknown) => void;
}

export type StepResult = 'idle' | 'completed' | 'retrying' | 'failed' | 'deferred';

/** A kind with no handler yet — OCR, today — is looked at again daily. */
export const PARK_MS = 24 * 60 * 60_000;
const DEFAULT_TIMEOUT_MS = LEASE_MS - 15_000;
const IDLE_POLL_MS = 30_000;
const LOCK_NAME = 'kindling-jobs';

const describe = (error: unknown): string =>
  error instanceof Error ? `${error.name}: ${error.message}` : String(error);

function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new TransientError(`timed out after ${ms}ms`)), ms);
  });
  return Promise.race([work, timeout]).finally(() => clearTimeout(timer));
}

/** Claim and run at most one job. */
export async function runNext(options: RunnerOptions): Promise<StepResult> {
  const { queue, handlers, now = Date.now, timeoutMs = DEFAULT_TIMEOUT_MS } = options;
  const job = await queue.claimNext(now());
  if (!job) return 'idle';

  // `attempts` includes this claim. Past the cap without a recorded outcome
  // means earlier leases expired: the runner kept dying on this job.
  if (retriesExhausted(job.attempts - 1)) {
    await queue.fail(
      job.id,
      job.lastError ?? `abandoned after ${RETRY.maxAttempts} expired leases`,
    );
    return 'failed';
  }

  const handler = handlers[job.kind];
  if (!handler) {
    await queue.defer(job.id, now() + PARK_MS, `no handler for "${job.kind}" yet`);
    return 'deferred';
  }

  try {
    await withTimeout(handler(job), timeoutMs);
    await queue.complete(job.id);
    return 'completed';
  } catch (error) {
    options.onError?.(job, error);
    if (error instanceof DeferError) {
      await queue.defer(job.id, now() + error.delayMs, describe(error));
      return 'deferred';
    }
    if (error instanceof PermanentError || retriesExhausted(job.attempts)) {
      await queue.fail(job.id, describe(error));
      return 'failed';
    }
    await queue.retryLater(job.id, describe(error), now() + backoffDelay(job.attempts, job.id));
    return 'retrying';
  }
}

/** Run until nothing is due. For tests and for an explicit catch-up. */
export async function drain(options: RunnerOptions, limit = 500): Promise<StepResult[]> {
  const results: StepResult[] = [];
  for (let i = 0; i < limit; i += 1) {
    const result = await runNext(options);
    if (result === 'idle') break;
    results.push(result);
  }
  return results;
}

export interface JobRunner {
  stop(): void;
  /** Check for work now rather than at the next scheduled wake. */
  wake(): void;
}

export function startJobRunner(options: RunnerOptions): JobRunner {
  const now = options.now ?? Date.now;
  let stopped = false;
  let wakeUp: (() => void) | null = null;

  const wake = (): void => {
    const resume = wakeUp;
    wakeUp = null;
    resume?.();
  };

  const sleep = (ms: number): Promise<void> =>
    new Promise((resolve) => {
      const timer = setTimeout(() => {
        wakeUp = null;
        resolve();
      }, ms);
      wakeUp = () => {
        clearTimeout(timer);
        resolve();
      };
    });

  // An enqueue in any tab, or regaining connectivity, cuts an idle wait short.
  const channel =
    typeof BroadcastChannel === 'undefined' ? null : new BroadcastChannel(JOBS_CHANNEL);
  channel?.addEventListener('message', wake);
  const hasWindow = typeof window !== 'undefined';
  if (hasWindow) window.addEventListener('online', wake);

  async function loop(): Promise<void> {
    while (!stopped) {
      let result: StepResult = 'idle';
      try {
        result = await runNext(options);
      } catch (error) {
        // An IndexedDB failure (a schema upgrade closing the connection, say)
        // must not kill the loop; it backs off like an empty queue instead.
        console.warn('[jobs] step failed', error);
      }
      if (stopped) break;
      if (result !== 'idle') continue;

      const next = await options.queue.nextWakeAt().catch(() => null);
      const delay =
        next === null ? IDLE_POLL_MS : Math.min(IDLE_POLL_MS, Math.max(50, next - now()));
      await sleep(delay);
    }
  }

  const abort = new AbortController();
  const locks = typeof navigator !== 'undefined' && 'locks' in navigator ? navigator.locks : null;
  const running = locks ? locks.request(LOCK_NAME, { signal: abort.signal }, loop) : loop();

  void Promise.resolve(running).catch((error: unknown) => {
    const aborted = error instanceof DOMException && error.name === 'AbortError';
    if (!aborted) console.warn('[jobs] runner stopped', error);
  });

  return {
    wake,
    stop() {
      stopped = true;
      abort.abort();
      wake();
      channel?.close();
      if (hasWindow) window.removeEventListener('online', wake);
    },
  };
}
