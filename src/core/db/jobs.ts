import { type KindlingDB, db } from './db';
import { newId } from './ids';
import type { Id, Job, JobKind, JobState } from './models';

/**
 * The persistent job queue (§7.7): work survives a tab close and resumes on
 * next boot.
 *
 * Like `Repository`, this is the seam — feature code sees this interface and
 * never the Dexie table.
 *
 * ## Leases, not a boot sweep
 *
 * A claimed job becomes `running` with `runAfter` reset to a lease expiry. A
 * `running` job whose lease has passed is claimable again. That single rule
 * covers every way a runner can vanish mid-job — tab closed, crash, OOM on a
 * huge decode, the OS killing a backgrounded PWA — with no "recover stale jobs
 * at boot" pass that would have to guess whether another tab is still working.
 * It is the visibility-timeout model SQS and most durable queues use.
 *
 * The Phase 1 claim query only ever looked at `pending`, so any job interrupted
 * mid-run would have stayed `running` forever. That was the bug this replaces.
 *
 * Every re-claim charges an attempt, so a job that reliably kills its tab (a
 * decompression bomb, say) exhausts its retries instead of looping forever.
 * Handlers must be idempotent, since a lease can expire under a slow runner.
 */

/** Long enough for a large decode plus two encodes on a slow phone. */
export const LEASE_MS = 2 * 60_000;

/** Same-origin channel: an enqueue in one tab wakes the runner in another. */
export const JOBS_CHANNEL = 'kindling-jobs';

export interface JobQueue {
  /** Enqueue one job per kind for a card. Returns what was actually queued. */
  enqueue(cardId: Id, kinds: readonly JobKind[], now?: number): Promise<JobKind[]>;
  /** Oldest due `pending` job, else an expired-lease `running` one. Leased atomically. */
  claimNext(now?: number): Promise<Job | null>;
  /** Finished jobs are deleted: this is a queue, not a log. */
  complete(id: Id): Promise<void>;
  retryLater(id: Id, error: string, runAfter: number): Promise<void>;
  /** Terminal. Kept so a failure can be inspected rather than vanishing. */
  fail(id: Id, error: string): Promise<void>;
  /** Put back without charging the attempt — the job was not really tried. */
  defer(id: Id, runAfter: number, reason: string): Promise<void>;
  /** When the soonest job becomes claimable, or null if nothing is outstanding. */
  nextWakeAt(): Promise<number | null>;
  counts(): Promise<Record<JobState, number>>;
}

const notifyEnqueued = (): void => {
  if (typeof BroadcastChannel === 'undefined') return;
  const channel = new BroadcastChannel(JOBS_CHANNEL);
  channel.postMessage({ type: 'enqueued' });
  channel.close();
};

export class DexieJobQueue implements JobQueue {
  constructor(private readonly database: KindlingDB = db) {}

  async enqueue(cardId: Id, kinds: readonly JobKind[], now = Date.now()): Promise<JobKind[]> {
    if (kinds.length === 0) return [];
    const rows: Job[] = kinds.map((kind, i) => ({
      id: newId(),
      kind,
      cardId,
      state: 'pending',
      payload: {},
      attempts: 0,
      lastError: null,
      createdAt: now,
      // Staggered so jobs for one card drain in the order they were listed.
      runAfter: now + i,
    }));
    await this.database.jobs.bulkPut(rows);
    notifyEnqueued();
    return [...kinds];
  }

  async claimNext(now = Date.now()): Promise<Job | null> {
    const { jobs } = this.database;
    return this.database.transaction('rw', jobs, async () => {
      // Both bounds inclusive: Dexie's `between` excludes the upper bound by
      // default, which would skip a job due at exactly `now`.
      const due =
        (await jobs
          .where('[state+runAfter]')
          .between(['pending', 0], ['pending', now], true, true)
          .first()) ??
        (await jobs
          .where('[state+runAfter]')
          .between(['running', 0], ['running', now], true, true)
          .first());
      if (!due) return null;

      const leased: Job = {
        ...due,
        state: 'running',
        attempts: due.attempts + 1,
        runAfter: now + LEASE_MS,
      };
      await jobs.put(leased);
      return leased;
    });
  }

  async complete(id: Id): Promise<void> {
    await this.database.jobs.delete(id);
  }

  async retryLater(id: Id, error: string, runAfter: number): Promise<void> {
    await this.database.jobs.update(id, { state: 'pending', lastError: error, runAfter });
  }

  async fail(id: Id, error: string): Promise<void> {
    await this.database.jobs.update(id, { state: 'failed', lastError: error });
  }

  async defer(id: Id, runAfter: number, reason: string): Promise<void> {
    const { jobs } = this.database;
    await this.database.transaction('rw', jobs, async () => {
      const job = await jobs.get(id);
      if (!job) return;
      await jobs.put({
        ...job,
        state: 'pending',
        attempts: Math.max(0, job.attempts - 1),
        lastError: reason,
        runAfter,
      });
    });
  }

  async nextWakeAt(): Promise<number | null> {
    const { jobs } = this.database;
    const [pending, running] = await Promise.all([
      jobs
        .where('[state+runAfter]')
        .between(['pending', 0], ['pending', Number.MAX_SAFE_INTEGER])
        .first(),
      jobs
        .where('[state+runAfter]')
        .between(['running', 0], ['running', Number.MAX_SAFE_INTEGER])
        .first(),
    ]);
    const times = [pending?.runAfter, running?.runAfter].filter(
      (t): t is number => t !== undefined,
    );
    return times.length > 0 ? Math.min(...times) : null;
  }

  async counts(): Promise<Record<JobState, number>> {
    const rows = await this.database.jobs.toArray();
    const out: Record<JobState, number> = { pending: 0, running: 0, done: 0, failed: 0 };
    for (const row of rows) out[row.state] += 1;
    return out;
  }
}

export const jobs: JobQueue = new DexieJobQueue();
