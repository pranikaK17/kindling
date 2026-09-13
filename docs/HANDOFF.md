# Handoff

Where the project stands, and a prompt to continue in a fresh session.

Keep this file current at the end of each phase: update **State**, swap the
**Continuation prompt** for the next piece of work, and append to
[`LOG.md`](./LOG.md).

---

## State as of 2026-09-13 — Phase 4 complete

| | |
|---|---|
| Phases done | 0, 1, 2, 3 (the feed), 4 (search) |
| Next | **Phase 5 — PWA** (§9.4 and the rest): the share target, service worker, offline shell and quota handling landed with Phase 0, so what remains is export/import, real icons, and a first run on a real phone |
| Repository | `github.com/pranikaK17/kindling` (private), CI on every push to `main` |
| Tests | 286 passing across 17 suites (+1 skipped: the `TUNE=1` table) |
| Typecheck / lint / docs | clean |
| Feed in Chromium | `check:feed` 30/30 locally and in CI |
| Worker in Chromium | `check:worker` 21/21 (15 image, 6 search), locally and in CI |
| **Search in Chromium** | **`check:search` 35/35**, locally on three consecutive runs and in CI on the Ubuntu runner (run [34743608288](https://github.com/pranikaK17/kindling/actions/runs/34743608288)) |
| Initial JS | 138,645 bytes = 135.4KB gzipped / 180KB budget; `SearchScreen` (5.6KB) and the search worker (3.6KB) confirmed lazy |

Read [`CLAUDE.md`](../CLAUDE.md), then the Phase 4 entry at the top of
[`LOG.md`](./LOG.md), then [ADR 0010](./adr/0010-search-index-rebuilt-in-a-worker.md).

### What Phase 4 shipped

| Step | Result |
|---|---|
| 0. CI | First run ever, on Phase 4's first push. One touch-scroll fallback needed for `check:feed` on Ubuntu (see the Phase 4 LOG entry); green since. |
| 1. PRD problems | 13 listed in the LOG |
| 2. `core/algo` | `tokenize.ts`, `search.ts` — BM25F, Lucene IDF, prefix, trigram typo fallback; property-tested against a brute-force reference and a rebuild; 8 of 8 deliberate bugs caught |
| 3. Worker | `core/workers/search-*`, `features/search/library.ts`; ADR 0010: rebuilt on first use, synced by diff, never persisted |
| 4. UI | `features/search/SearchScreen.tsx`, `ResultsGrid.tsx`; Search button and `/` in the feed header; cards open at `/card/{id}?from=search&q=…` |
| 5. Browser check | `scripts/check-search.mjs`, sharing `scripts/lib/library.mjs` and `scripts/lib/cdp.mjs` with `check-feed.mjs` |
| 6. Fixes, CI, docs | Close-watcher bug fixed and covered by a check; Event Timing metric removed (never identified, never gated); `check:search` added to `ci.yml`; a process-group cleanup bug found and fixed in both browser-check scripts; CLAUDE.md, README, this file and the LOG entry brought current |

### Bugs found and fixed since the checkpoint

Full detail is in the Phase 4 LOG entry. In short:

1. **The direct-load Escape bug.** Not the lazy-chunk race the checkpoint
   suspected — confirmed in Chromium that the card view was always the
   topmost, focused dialog. The actual cause is HTML's close-watcher
   grouping: a modal `<dialog>` shown without user activation joins the
   previous group, and one Escape (or Android Back) closes the whole group.
   Both dialogs were being shown during page load with no user action
   between them. Fixed by having `SearchScreen` defer `showModal()` while a
   card is open above it. `check:search` now asserts, for every dialog shown
   during its run, that a dialog shown over another followed a user action.
2. **The Event Timing metric was measuring Chrome's own phantom entries**
   (thousands of `keydown` entries with `startTime` 0 and a duration equal to
   the machine's uptime, under CDP-dispatched key events). The trigger was
   never identified; the metric was removed rather than trusted. Search
   latency is still measured, from the input event's `timeStamp` to results
   painted.
3. **A Chrome process-group cleanup race**, found only once `check:search`
   ran in CI: all checks passed, then the job failed deleting Chrome's temp
   profile directory (`ENOTEMPTY`), because killing the top Chrome process
   does not kill its renderer/GPU/zygote children, which kept writing into
   the directory. The identical, older bug was then hit by `check:worker` on
   the very next run. Both scripts (and the shared `scripts/lib/cdp.mjs`) now
   kill Chrome's whole process group and treat cleanup failure as
   non-fatal — confirmed with two full green CI runs after the fix.

### Decisions taken without asking, to confirm

- **Search spans the whole library**, ignoring the active mode's filters.
- **A search result is not a view**; opening one is (verified in Chromium).
- **Ties break on `hashString(id)`**, not recency.
- **ADR 0010**: the index is built when search first opens, not at boot, and
  never persisted.
- **Escape clears a non-empty search field first**, and closes search second.
- **`check:search` is its own script** beside `check:feed`, sharing the seeded
  library and the CDP session through `scripts/lib/`.
- **History was rewritten before the first push** to remove Claude co-author
  trailers. The pre-rewrite history is on the local branch
  `backup/pre-trailer-rewrite`; delete it once you are satisfied
  (`git branch -D backup/pre-trailer-rewrite`).

### Not yet done or not yet verified

- Nothing has run on a real phone — neither the feed nor search, nor the
  Android Back gesture that the close-watcher fix should also cover (Escape
  and Back share the same close-request mechanism, so the fix should hold,
  but only a device confirms it).
- `check-feed.mjs`'s inline CDP session has been moved onto
  `scripts/lib/cdp.mjs` (Phase 4, step 4) — `check:feed` is 30/30 against the
  shared session, locally and in CI.
- Carried over: OCR (its text will be a fourth `SearchDoc` field), Openverse
  credentials, Upstash in production, F-4 title enrichment, export/import
  (§9.4), real icons, mode editing, boards UI.

---

## Continuation prompt

Paste this into a new session, from the repo root.

````text
I'm building Kindling, a local-first visual bookmarking PWA. The spec is
`kindling-prd (1).md`; code cites it by section (§9.4) and requirement (F-1).

Read, in order: CLAUDE.md (binding invariants, including: no Claude
co-author or "Generated with Claude Code" in any commit or PR), docs/HANDOFF.md
(current state — Phases 0-4 are complete), the Phase 4 entry at the top of
docs/LOG.md, then the README's "Search" and "The feed" sections. Check
`git status` and `git log --oneline -8` first, and confirm the last CI run on
main passed (`gh run list --limit 3`).

Phase 5 (PWA, §9.4 and the rest of §8/§9) is next. The share target, service
worker, offline shell and quota handling already landed with Phase 0 — the
"PWA and website are one build" section of CLAUDE.md documents them. What
remains, per HANDOFF.md's "Not yet done" list:

  1. Export and import (§9.4): read what the spec requires (format, scope —
     likely every card, mode and board, plus original image bytes for
     durable blobs), and decide where staging happens — CLAUDE.md flags OPFS
     as the unused, candidate tier for this. A visual's appearance must
     survive the round trip unchanged (CLAUDE.md's "Visual resolution"
     section: deterministic, seed-derived, no `Math.random()`).
  2. Real icons for the manifest (currently a placeholder, if one exists —
     check `public/` and `vite.config.ts`'s manifest block).
  3. Mode editing and boards UI, both stubbed in the feature-sliced layout
     (`src/features/`) but not built.
  4. A first run on a real Android phone: install the PWA, confirm the share
     target actually receives a link and an image, confirm Escape and the
     Back gesture both behave correctly on the search-over-card dialog stack
     fixed in Phase 4, and sanity-check `check:feed` and `check:search`'s
     phone emulation against the real thing.
  5. Only after the above: revisit the deferred items in the PRD's Phase 6 —
     on-device embeddings, OCR (already has a reserved slot in search's
     `SearchDoc`), and a sync scheme (CRDT or outbox-and-LWW) — per ADR 0002.

Verify each step in the way this codebase already does (unit tests for pure
logic, a browser check driven over CDP for anything the DOM or a worker is
load-bearing to), tell me what actually passed, and follow the same
Conventional Commits and ADR/LOG/HANDOFF discipline as Phases 0-4.
````
