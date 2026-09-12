# ADR 0006 — A persistent job queue with leases, a main-thread runner, and worker compute

- **Status** Accepted
- **Date** 2026-09-11

## Context

§7.7 asks for the image pipeline to run "in a Web Worker, off the main thread",
queued through "a persistent job table so work survives a tab close and resumes
on next boot". Phase 1 shipped the table and a `claimNextJob` query, but nothing
consumed it.

Designing the consumer turned up four questions the PRD does not answer:

1. **What happens to a job that was running when the tab closed?** Phase 1's
   claim marked a job `running` and only ever looked for `pending` ones. A job
   interrupted mid-run — tab closed, crash, the OS killing a backgrounded PWA —
   stayed `running` forever. The resume-on-next-boot guarantee did not hold.
2. **Where does the loop run?** The heavy work belongs in a worker, but the job
   table, the cards and the blobs live in IndexedDB.
3. **What if two tabs are open?** Both boot, and both would run the loop.
4. **What counts as failure?** A 404, a network drop, a rate limit and an
   undecodable file each want a different response.

## Decision

### Leases, not a boot-time recovery sweep

Claiming a job sets it `running` and moves `runAfter` to a lease expiry two
minutes out. A `running` job whose lease has expired is claimable again, by the
same compound `[state+runAfter]` index range that finds due `pending` jobs.

This is the visibility-timeout model that SQS and most durable queues use. One
rule covers every way a runner can vanish, without a boot-time sweep that would
have to guess whether another tab is still working. Every re-claim charges an
attempt, so a job that reliably kills its tab — a decompression bomb, say —
exhausts its retries rather than looping forever.

The cost is that **handlers must be idempotent**, since a lease can expire under
a runner that is merely slow. They are: every write goes through
`Repository.setVisual`, and variant keys are unique per image, so a repeated run
overwrites identical bytes under identical keys.

### The runner on the main thread, the compute in a worker

The loop — claim, dispatch, record the outcome — runs on the page. Decode,
resize, encode and hash run in a dedicated worker, reached through Comlink.

Running the whole pipeline inside the worker was the obvious alternative and was
rejected for the same reason the service worker stays out of IndexedDB (ADR
0003): a second Dexie connection competes for `versionchange` transactions and
can block schema upgrades. It would also duplicate the repository seam in a
second context. Claiming a job costs a few milliseconds of IndexedDB; the frames
that matter go to the worker either way.

The worker **returns outcomes rather than throwing**. An `Error` crossing a
worker boundary is structured-cloned into a plain `Error` with its class
stripped, so the pipeline could not tell "404, try the next thumbnail size" from
"cannot decode, give up". A discriminated union survives the clone.

### One runner across tabs

The loop runs inside a Web Lock (`navigator.locks`), the browser's primitive for
cross-tab leader election. A second tab waits on the lock and takes over the
moment the first closes. An enqueue in any tab posts on a `BroadcastChannel`, so
an idle runner in another tab wakes immediately rather than at its next poll.
Where Web Locks are missing, the loop runs anyway: the claim is transactional
and the lease is the safety net.

### Failure is classified by what retrying would achieve

| Outcome | Examples | Response |
|---|---|---|
| Transient | network error, 5xx, timeout | exponential backoff with jitter, five attempts |
| Permanent | 4xx, undecodable bytes, original missing | fail now |
| Deferred | offline, **HTTP 429**, no handler for the kind yet | reschedule, attempt refunded |

Treating 429 as deferred came from a real failure. Backoff retries at 5s, 10s
and 20s all land inside one rate-limit window, so an enrichment job started
just after a picker session spent all five attempts against our own limiter and
permanently lost its OG image.

Jobs with no handler yet (OCR, today) are parked for a day without charge, so
screenshots saved now are indexed when the handler lands. Finished jobs are
deleted: the table is a queue, not a log. Failed jobs are kept for inspection.

## Rejected

- **Background Sync / Periodic Background Sync.** Chromium-only, and the work
  would run in the service worker — which would need Dexie there, contradicting
  ADR 0003.
- **SharedWorker as the single runner.** Not supported in Chrome for Android,
  which is the primary capture platform (F-1).
- **A boot-time "reset running jobs to pending" sweep.** Correct for one tab,
  wrong for two: it resets a job another tab is actively running.

## Consequences

- `core/db/jobs.ts` is the queue's seam, like `Repository` for records; feature
  code never touches the table.
- `core/jobs/runner.ts` is testable in Node with a fake clock. The worker is
  not — `npm run check:worker` exercises it in real Chromium, in CI.
- Browsers without OffscreenCanvas start no runner. Jobs wait; every card
  already has a valid visual (F-5).

## Revisit when

A job type can legitimately exceed the lease — likely OCR on a long screenshot.
The fix is a heartbeat that extends the lease, not a longer fixed lease, which
would delay recovery for every job.
