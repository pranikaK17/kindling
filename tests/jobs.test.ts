import { RETRY } from '@/core/algo/backoff';
import { type KindlingDB, createDB } from '@/core/db/db';
import { newId } from '@/core/db/ids';
import { DexieJobQueue, LEASE_MS } from '@/core/db/jobs';
import type { Job } from '@/core/db/models';
import {
  DeferError,
  PARK_MS,
  PermanentError,
  TransientError,
  drain,
  runNext,
  startJobRunner,
} from '@/core/jobs/runner';
import { beforeEach, describe, expect, it } from 'vitest';

let database: KindlingDB;
let queue: DexieJobQueue;

beforeEach(async () => {
  database = createDB(`kindling-jobs-${Math.random().toString(36).slice(2)}`);
  await database.open();
  queue = new DexieJobQueue(database);
});

const row = async (id: Job['id']): Promise<Job | undefined> => database.jobs.get(id);

function clock(start = 1_000_000) {
  let t = start;
  return {
    now: () => t,
    advance: (ms: number) => {
      t += ms;
    },
  };
}

describe('job queue (§7.7)', () => {
  it('claims the oldest due job and leases it', async () => {
    const card = newId();
    await queue.enqueue(card, ['derive-variants', 'enrich'], 1_000);

    const first = await queue.claimNext(2_000);
    expect(first).toMatchObject({ kind: 'derive-variants', state: 'running', attempts: 1 });
    expect(first?.runAfter).toBe(2_000 + LEASE_MS);

    expect((await queue.claimNext(2_000))?.kind).toBe('enrich');
    expect(await queue.claimNext(2_000)).toBeNull();
  });

  it('does not hand out a job before its runAfter', async () => {
    await queue.enqueue(newId(), ['enrich'], 5_000);
    expect(await queue.claimNext(4_999)).toBeNull();
  });

  it('reclaims a job whose runner vanished mid-run — the Phase 1 claim never could', async () => {
    await queue.enqueue(newId(), ['enrich'], 0);
    const leased = await queue.claimNext(1);

    // Tab closed. Nothing ever completes or fails this job.
    expect(await queue.claimNext(LEASE_MS)).toBeNull();
    const reclaimed = await queue.claimNext(1 + LEASE_MS + 1);

    expect(reclaimed?.id).toBe(leased?.id);
    expect(reclaimed?.attempts).toBe(2);
  });

  it('records retries, failures and completion', async () => {
    const [kind] = await queue.enqueue(newId(), ['enrich'], 0);
    expect(kind).toBe('enrich');

    const job = await queue.claimNext(1);
    if (!job) throw new Error('expected a job');

    await queue.retryLater(job.id, 'network', 50_000);
    expect(await row(job.id)).toMatchObject({ state: 'pending', lastError: 'network' });
    expect(await queue.claimNext(49_999)).toBeNull();

    await queue.fail(job.id, 'gone');
    expect((await row(job.id))?.state).toBe('failed');
    expect(await queue.claimNext(Number.MAX_SAFE_INTEGER)).toBeNull();

    await queue.complete(job.id);
    expect(await row(job.id)).toBeUndefined();
  });

  it('refunds the attempt when a job is deferred rather than tried', async () => {
    await queue.enqueue(newId(), ['ocr'], 0);
    const job = await queue.claimNext(1);
    if (!job) throw new Error('expected a job');

    await queue.defer(job.id, 9_000, 'offline');
    expect(await row(job.id)).toMatchObject({ state: 'pending', attempts: 0, runAfter: 9_000 });
  });

  it('reports the next wake time, including a lease expiry', async () => {
    expect(await queue.nextWakeAt()).toBeNull();
    await queue.enqueue(newId(), ['enrich'], 10_000);
    expect(await queue.nextWakeAt()).toBe(10_000);

    await queue.claimNext(10_000);
    expect(await queue.nextWakeAt()).toBe(10_000 + LEASE_MS);
  });

  it('counts jobs by state', async () => {
    await queue.enqueue(newId(), ['enrich', 'ocr'], 0);
    await queue.claimNext(1);
    expect(await queue.counts()).toEqual({ pending: 1, running: 1, done: 0, failed: 0 });
  });
});

describe('job runner (§7.7)', () => {
  it('runs a handler and deletes the finished job', async () => {
    const t = clock();
    const seen: string[] = [];
    await queue.enqueue(newId(), ['enrich'], t.now());

    const results = await drain({
      queue,
      now: t.now,
      handlers: { enrich: async (job) => void seen.push(job.kind) },
    });

    expect(results).toEqual(['completed']);
    expect(seen).toEqual(['enrich']);
    expect(await database.jobs.count()).toBe(0);
  });

  it('retries a transient failure after a backoff, then succeeds', async () => {
    const t = clock();
    let calls = 0;
    const handlers = {
      enrich: async () => {
        calls += 1;
        if (calls === 1) throw new TransientError('network down');
      },
    };
    await queue.enqueue(newId(), ['enrich'], t.now());

    expect(await runNext({ queue, handlers, now: t.now })).toBe('retrying');
    // Not due yet: a drain at the same instant does nothing.
    expect(await drain({ queue, handlers, now: t.now })).toEqual([]);

    t.advance(RETRY.baseMs * 1.2 + 1);
    expect(await drain({ queue, handlers, now: t.now })).toEqual(['completed']);
    expect(calls).toBe(2);
  });

  it('fails a permanent error immediately', async () => {
    await queue.enqueue(newId(), ['enrich'], 0);
    const result = await runNext({
      queue,
      now: () => 1,
      handlers: {
        enrich: async () => {
          throw new PermanentError('original bytes missing');
        },
      },
    });
    expect(result).toBe('failed');
    const [job] = await database.jobs.toArray();
    expect(job?.lastError).toContain('original bytes missing');
  });

  it('gives up after the retry cap', async () => {
    const t = clock();
    const handlers = {
      enrich: async () => {
        throw new Error('still broken');
      },
    };
    await queue.enqueue(newId(), ['enrich'], t.now());

    const outcomes = [];
    for (let i = 0; i < RETRY.maxAttempts; i += 1) {
      outcomes.push(await runNext({ queue, handlers, now: t.now }));
      t.advance(RETRY.capMs * 2);
    }
    expect(outcomes).toEqual(['retrying', 'retrying', 'retrying', 'retrying', 'failed']);
    expect(await runNext({ queue, handlers, now: t.now })).toBe('idle');
  });

  it('parks a kind with no handler without charging an attempt', async () => {
    const t = clock();
    await queue.enqueue(newId(), ['ocr'], t.now());

    expect(await runNext({ queue, handlers: {}, now: t.now })).toBe('deferred');
    const [job] = await database.jobs.toArray();
    expect(job).toMatchObject({ attempts: 0, runAfter: t.now() + PARK_MS });
  });

  it('defers without charging when a handler says "not now"', async () => {
    await queue.enqueue(newId(), ['enrich'], 0);
    const result = await runNext({
      queue,
      now: () => 10,
      handlers: {
        enrich: async () => {
          throw new DeferError('offline', 60_000);
        },
      },
    });
    expect(result).toBe('deferred');
    const [job] = await database.jobs.toArray();
    expect(job).toMatchObject({ attempts: 0, runAfter: 60_010 });
  });

  it('abandons a job whose lease kept expiring, without running it again', async () => {
    const t = clock();
    await queue.enqueue(newId(), ['enrich'], t.now());
    for (let i = 0; i < RETRY.maxAttempts; i += 1) {
      await queue.claimNext(t.now()); // a runner claims it, then its tab dies
      t.advance(LEASE_MS + 1);
    }

    let ran = false;
    const result = await runNext({
      queue,
      now: t.now,
      handlers: {
        enrich: async () => {
          ran = true;
        },
      },
    });
    expect(result).toBe('failed');
    expect(ran).toBe(false);
  });

  it('treats a hung handler as transient', async () => {
    await queue.enqueue(newId(), ['enrich'], 0);
    const result = await runNext({
      queue,
      now: () => 1,
      timeoutMs: 20,
      handlers: { enrich: () => new Promise<void>(() => {}) },
    });
    expect(result).toBe('retrying');
  });

  it('picks up work enqueued after it went idle', async () => {
    const done: string[] = [];
    const runner = startJobRunner({
      queue,
      handlers: { enrich: async (job) => void done.push(job.cardId) },
    });
    try {
      const card = newId();
      await new Promise((r) => setTimeout(r, 20)); // let it go idle first
      await queue.enqueue(card, ['enrich']);

      const deadline = Date.now() + 2_000;
      while (done.length === 0 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 10));
      }
      expect(done).toEqual([card]);
    } finally {
      runner.stop();
    }
  });
});
