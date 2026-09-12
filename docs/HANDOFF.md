# Handoff

Where the project stands, and a prompt to continue in a fresh session.

Keep this file current at the end of each phase: update **State**, swap the
**Continuation prompt** for the next piece of work, and append to
[`LOG.md`](./LOG.md).

---

## State as of 2026-09-12

| | |
|---|---|
| Phases done | 0 (foundations, storage, PWA layer), 1 (capture), 2 (image pipeline), **3 (the feed)** |
| Next | **Phase 4 — search** (§6.7, §7.5) |
| Tests | 250 passing across 15 suites (+1 skipped: the `TUNE=1` table) |
| Typecheck | clean, both projects |
| Lint / docs check | clean |
| Feed in Chromium | `check:feed` 30/30 on three consecutive runs; in CI, timing is reported, not gated |
| Worker in Chromium | `check:worker` 15/15 offline checks, re-run after Phase 3; `--network` not re-run |
| Initial JS | 134.8KB gzipped / 180KB budget (45.2KB headroom) |

Read [`CLAUDE.md`](../CLAUDE.md) first — it now has a section on the feed's
invariants — then the Phase 3 entry at the top of [`LOG.md`](./LOG.md), then
[ADR 0008](./adr/0008-ranking-deviations-and-epochs.md) and
[ADR 0009](./adr/0009-feed-as-home-and-layout-rules.md).

### Phase 3: what is verified

In headless Chromium against the production build, with 2,000 seeded cards on an
emulated 412×915 phone at 4× CPU throttle — an approximation of a mid-tier
Android, not one:

- CLS 0 on every run; LCP 544–600ms.
- Ranking 54.8–56.9ms per Wander epoch and 78–80ms in Build: still a long task,
  down from 95ms and 117ms. The order did not change.
- A ~20,900px touch scroll: frame median 16.7ms, p95 at most 16.8ms; at most 150
  elements and 24 mounted tiles.
- Keyboard, touch, focus return, F-5, F-6, modes, views reaching IndexedDB and
  reduced motion; the full list is in the LOG entry.

The browser found four bugs the unit tests had passed, all fixed: focus not
returning from the card view; each new epoch scrolling the page ~240,000px back
to a closed card; a `/favicon.ico` request on every load; and ranking as a 95ms
long task.

### Decisions taken without asking, to confirm

- **§12.1: the feed replaces the diagnostic home**, with diagnostics at
  `/diagnostics` (ADR 0009).
- **§12.4: no library-size gate** (ADR 0009).
- **Tall tiles clamp at 1:2** and crop from the top (ADR 0009).
- A shared screenshot counts as "chosen" for F-6, so replacing it asks first.
- **Ranking stays on the main thread**, made cheaper without changing its output,
  rather than moved to a worker or given a smaller MMR pool (ADR 0008).
- **`check:feed` joins CI** gating its deterministic checks, and only reports
  frame timing and ranking cost.

### Not yet done or not yet verified

- **Nothing has run on a real phone.** Measure ranking and scrolling on a
  physical mid-tier Android over Chrome remote debugging before trusting the
  numbers above.
- The longest task on load (67–72ms) has not been broken down beyond
  `kindling:rank`.
- Mode editing and deleting, a boards UI, attribution beyond the card view.
- Carried over: Openverse credentials, Upstash in production, OCR, F-4 title
  enrichment, export/import (§9.4), real icons.

---

## Continuation prompt

Paste this into a new session, from the repo root.

````text
I'm building Kindling, a local-first visual bookmarking PWA. The spec is
`kindling-prd (1).md`; code cites it by section (§7.5) and requirement (F-9).

Read, in order: CLAUDE.md (binding invariants, including: no Claude
co-author or "Generated with Claude Code" in any commit or PR), docs/HANDOFF.md
(current state), the Phase 3 entry at the top of docs/LOG.md, then docs/adr/
(0001 and 0008 matter most for this phase). Check `git status` and
`git log --oneline -8` first.

Phases 0–3 are complete and verified in Chromium. Phase 4 is search (§6.7,
§7.5). Build it in this order, verifying each step and telling me what actually
passed:

  0. check:feed has never run in CI (Ubuntu, the runner's Chrome, --no-sandbox).
     Ask me before pushing; once pushed, confirm the "Feed in Chromium" step
     passes and fix anything environment-specific before starting search.
  1. Read §6.7 and §7.5 and list where they are ambiguous or wrong before
     writing code, as the Phase 3 LOG entry did for §7.1.
  2. core/algo: a tokenizer and a hand-rolled inverted index with BM25 (ADR 0001
     chose this over SQLite FTS5 on purpose). Pure functions, property-tested
     with fast-check, including an index updated incrementally on save, edit
     and delete that agrees with a full rebuild.
  3. Run the index in a Web Worker reached by dynamic import. Do not open Dexie
     in the worker (ADRs 0003, 0006): the main thread reads cards and sends
     projections. Decide whether the index persists or rebuilds on boot,
     measure the rebuild at 2,000 cards under scripts/check-feed.mjs's 4× CPU
     throttle, and record the decision as ADR 0010.
  4. The search UI: reachable from home without putting counts on it (F-18),
     results as tiles reusing the feed's Tile and card view, keyboard
     navigable (§9.2).
  5. Extend scripts/check-feed.mjs, or add check:search beside it, to drive
     search in Chromium against the production build: query latency under
     throttling, no layout shift, the keyboard path, and results that open
     /card/{id}. Expect bugs; Phase 3's browser run found four.
  6. Complete a Phase 4 LOG entry with verified numbers; update HANDOFF.md,
     CLAUDE.md and README.md; commit with Conventional Commits that state why.

Keep the 180KB initial-JS budget (currently 134.8KB) and grep the entry chunk to
confirm the index and its worker stay lazy.
````
