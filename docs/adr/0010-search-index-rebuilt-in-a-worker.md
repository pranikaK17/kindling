# ADR 0010 — The search index is rebuilt in a worker on first use, and synced by diff

- **Status** Accepted
- **Date** 2026-09-12
- **Deviates from** §7.5 ("build an in-memory inverted index at boot"); refines
  ADR 0001's consequence ("we hand-roll the inverted index and BM25 in a Web
  Worker")

## Context

§7.5 asks for an in-memory inverted index built at boot in a Web Worker, ranked
by BM25. The algorithm is `core/algo/search.ts`. Running it raised four
questions the PRD does not answer:

1. **Persist the index, or rebuild it?** A persisted index loads without
   tokenising the library again, but must be written on every change and
   invalidated when the tokenizer or the scoring changes.
2. **When to build it?** "At boot" puts the build beside the feed's first epoch,
   which is already a 55–80ms long task (ADR 0008).
3. **How does the worker learn about changes?** It cannot read IndexedDB: a
   second Dexie connection competes for `versionchange` and can block a schema
   upgrade (ADRs 0003, 0006). The page must tell it.
4. **What does a rebuild cost on a slow phone?** The feed's checks throttle the
   CPU 4×, and it turned out that throttle does not reach a worker.

## Decision

### 1. Rebuilt per session, never persisted

The index lives in the worker's memory and is rebuilt the first time a session
searches. Cloning a built 2,000-card index costs more than building it (88ms
against 70ms in Node, below), and IndexedDB stores by structured clone, so a
persisted index would be slower to load than to rebuild, and slower again on
every write — before counting the invalidation rules a stored index needs.

### 2. Built on first use, not at boot

`LibrarySearch` is constructed, and the worker started, when search is opened.
Most sessions never search (§4 lists finding things last), so a boot-time build
would spend CPU and battery for nothing, beside the feed's first epoch. The
build runs in a worker, so it never blocks input; what it costs is how long the
first results take to appear.

### 3. Synced by diffing the whole library, not by a change list

The engine's `sync(docs)` takes a projection of every live card
(`id, keywords, title, note`) and makes the index hold exactly those: it upserts
each card, skipping any whose indexed text is unchanged, and removes any card
that is gone. The page reads the library and sends it when the index is dirty
and a query needs it.

The index is marked dirty by `Repository.observeLibraryChanges`, which listens
to Dexie's `storagemutated` event for the `cards` table. That event fires after
every committed transaction, in this tab or another, without running a query.

Views mark it dirty too — a view writes the card — and cost a re-read and a
diff that finds nothing: 1.6ms in the worker at 2,000 cards. Nothing happens on
the write path; the work waits for the next query.

### 4. A module worker, with the same engine inline as the fallback

`core/workers/search-engine.ts` is the engine. The worker exposes it through
Comlink; `inlineEngine()` runs the same code on the main thread. A worker that
fails to start fires `error` instead of rejecting a call, so every call races
that event, and `LibrarySearch` swaps to the inline engine once per session.
Search stays available; only its cost moves.

## Measured

2,000 cards over a Zipf-distributed 12,000-word vocabulary: 72,541 tokens,
7,577 distinct terms. The check library is deliberately harder than
check-feed's 64 words, which would understate the vocabulary.

| | Result |
|---|---|
| Build, Node on an M-series Mac | 70ms (median of 7) |
| Structured clone of the built index, Node | 88ms |
| Structured clone of 2,000 projections (547KB), Node | 2.1ms |
| Build in a fresh worker, Chromium 152, first run | 163ms (200ms round trip, including worker start) |
| Build in a second fresh worker | 71ms (90ms round trip) |
| **Build on the main thread, CPU throttled 4×** | **219ms** (median of 5) |
| Clone the projections, CPU throttled 4× | 6.8ms |
| Query in the worker, 120 mixed queries | p50 1.1ms, p95 4.2ms |
| Query round trip from the page | p50 1.8ms, p95 4.4ms |
| Re-sync, nothing changed | 1.6ms |
| Re-sync after 5 saves, 20 edits, 10 deletions | 2.7ms |

`npm run check:worker` produces the Chromium rows. The worker's answers match
the main thread's for all 120 queries, and after incremental syncs they match a
fresh build.

### The 4× throttle does not reach a worker

In Chrome 152, `Emulation.setCPUThrottlingRate` set on the page slowed the main
thread 4.06× and a dedicated worker 1.01× (82 → 333ms against 82 → 83ms for the
same loop). Sent to the worker's own target, the command is refused: "Operation
is only supported for pages, not workers". Any worker timing taken "under the 4×
throttle" is an unthrottled timing.

So the build is also timed on the throttled main thread, where the same code
does slow down: 219ms, warm. A cold build on a 4× slower CPU is therefore
around 650ms (163ms × 4) — an estimate, since it cannot be measured. That is
how long the first results could take, on that CPU, in the session's first
search. It is not a frozen page: typing, scrolling and closing search stay
responsive while the worker builds.

## Rejected

- **Persisting the index in IndexedDB.** Slower to load than to rebuild (above),
  a write on every card change, and a stale index after a tokenizer change.
- **Persisting postings as a Dexie table.** A save writes one row per distinct
  term, and the schema would need a migration whenever tokenising changes.
- **Building at boot.** CPU spent for sessions that never search, beside the
  feed's first epoch.
- **Building on the main thread.** 219ms at 4× is a long task, and §9.1's INP
  budget is 200ms.
- **An `updatedAt` watermark.** `saveCard` stamps `updatedAt` before its awaits,
  so an enrichment write that lands meanwhile moves the watermark past a save
  that has not committed yet, and the save is never indexed.
- **The outbox as a change log.** Views are not in it, which is right, but it is
  never trimmed, and ordering it across tabs has the watermark's problem.
- **`liveQuery` over the whole table.** Re-runs a 2,000-row read on every change
  to notice that something changed; `storagemutated` says so for free.
- **A SharedWorker, so tabs share one index.** Not supported in Chrome for
  Android, the primary platform (ADR 0006 rejected it for the same reason).
- **MiniSearch.** §7.5 names it as the escape hatch and asks for a hand-rolled
  index first; ADR 0001 chose that on purpose.
- **An ASCII fast path in the tokenizer.** On English-shaped text it produced
  identical tokens and saved 2.9ms of a 37.5ms build (8%): not worth a second
  tokenizer that could drift from the first.

## Consequences

- The first search in a session waits for a build; later ones do not.
- A view or an enrichment marks the index dirty, so the next query re-reads the
  library. The diff is cheap; the IndexedDB read is the feed's own per-epoch
  read, measured end to end by `npm run check:search`.
- Two tabs each hold their own index, each kept current by `storagemutated`.
- OCR text (§7.7) will be a fourth field in `SearchDoc`, and rebuilding per
  session means no stored index needs migrating when it lands.

## Revisit when

The first search on a real mid-tier Android takes more than about 500ms to show
results — then start the build on idle after the feed's first epoch, or on the
pointer-down that opens search. Or a library passes ~20,000 cards, when the
build and the per-query diff both grow past comfort.
