# Handoff

Where the project stands, and a prompt to continue in a fresh session.

Keep this file current at the end of each phase: update **State**, swap the
**Continuation prompt** for the next piece of work, and append to
[`LOG.md`](./LOG.md).

---

## State as of 2026-09-13 — a checkpoint inside Phase 4

| | |
|---|---|
| Phases done | 0, 1, 2, 3 (the feed) |
| In progress | **Phase 4 — search** (§6.7, §7.5): steps 0–4 done, step 5 at 33/34, step 6 not started |
| Repository | `github.com/pranikaK17/kindling` (private), CI on every push to `main` |
| Tests | 286 passing across 17 suites (+1 skipped: the `TUNE=1` table) |
| Typecheck / lint / docs | clean |
| Feed in Chromium | `check:feed` 30/30 locally after the harness move; 30/30 in CI on `c604148` |
| Worker in Chromium | `check:worker` 21/21 (15 image, 6 search), locally and in CI |
| **Search in Chromium** | **`check:search` 33/34 locally; not yet in CI** (two open problems, below) |
| Initial JS | 138,632 bytes = 135.3KB gzipped / 180KB budget; no search code in the entry chunk |

Read [`CLAUDE.md`](../CLAUDE.md), then the Phase 4 entry at the top of
[`LOG.md`](./LOG.md), then [ADR 0010](./adr/0010-search-index-rebuilt-in-a-worker.md).

### What Phase 4 has so far

| Step | Result |
|---|---|
| 0. CI | First run ever. The synthesized touch scroll does nothing on Ubuntu's Chrome; `check-feed.mjs` falls back to a dispatched drag. Green since. |
| 1. PRD problems | 13 listed in the LOG |
| 2. `core/algo` | `tokenize.ts`, `search.ts` — BM25F, Lucene IDF, prefix, trigram typo fallback; property-tested against a brute-force reference and a rebuild; 8 of 8 deliberate bugs caught |
| 3. Worker | `core/workers/search-*`, `features/search/library.ts`; ADR 0010: rebuilt on first use, synced by diff, never persisted |
| 4. UI | `features/search/SearchScreen.tsx`, `ResultsGrid.tsx`; Search button and `/` in the feed header; cards open at `/card/{id}?from=search&q=…` |
| 5. Browser check | `scripts/check-search.mjs`, sharing `scripts/lib/library.mjs` with `check-feed.mjs` and a CDP session in `scripts/lib/cdp.mjs` |
| 6. Docs, commits | LOG entry partly written; CLAUDE.md and README not yet updated |

### Open: fix these first

1. **`check:search` fails one check.** On a *direct load* of
   `/card/{id}?from=search&q=octopus`, both dialogs open, but Escape lands on
   `/` instead of the results. Probable cause, not yet confirmed: `CardView` and
   `SearchScreen` are separate lazy chunks behind separate `Suspense`
   boundaries, so whichever chunk resolves last calls `showModal()` last and
   sits on top. If search is on top, Escape cancels search, whose `onClose`
   leaves to `/`. The JSX-order comment in `FeedScreen.tsx` assumes an order
   that lazy loading does not guarantee. Verify which dialog is topmost before
   fixing (e.g. `document.querySelectorAll('dialog[open]')` order, or
   `:modal` and `document.activeElement`).
2. **Event Timing durations in `check:search` are garbage** — 65,524,872ms per
   keydown. Probably the key events dispatched over CDP carry a timestamp on a
   different clock; try passing `timestamp` to `Input.dispatchKeyEvent`, or
   drop the metric. It is reported, never gated, so nothing false has been
   claimed from it.
3. **Add the "Search in Chromium" CI step** (`npm run check:search --
   --no-build`, after "Feed in Chromium") once `check:search` is 34/34, and
   confirm it passes on the Ubuntu runner — it has never run there. It was
   written and then held back from `ci.yml` so `main` stays green.

### Decisions taken without asking, to confirm

- **Search spans the whole library**, ignoring the active mode's filters.
- **A search result is not a view**; opening one is (verified in Chromium).
- **Ties break on `hashString(id)`**, not recency.
- **ADR 0010**: the index is built when search first opens, not at boot, and
  never persisted.
- **Escape clears a non-empty search field first**, and closes search second.
- **`check:search` is its own script** beside `check:feed`, sharing the seeded
  library through `scripts/lib/`.
- **History was rewritten before the first push** to remove Claude co-author
  trailers. The pre-rewrite history is on the local branch
  `backup/pre-trailer-rewrite`; delete it once you are satisfied
  (`git branch -D backup/pre-trailer-rewrite`).

### Not yet done or not yet verified

- Nothing has run on a real phone — neither the feed nor search.
- `check-feed.mjs` still carries its own CDP session; moving it onto
  `scripts/lib/cdp.mjs` is mechanical and would remove the duplication.
- Carried over: OCR (its text will be a fourth `SearchDoc` field), Openverse
  credentials, Upstash in production, F-4 title enrichment, export/import
  (§9.4), real icons, mode editing, boards UI.

---

## Continuation prompt

Paste this into a new session, from the repo root.

````text
I'm building Kindling, a local-first visual bookmarking PWA. The spec is
`kindling-prd (1).md`; code cites it by section (§7.5) and requirement (F-9).

Read, in order: CLAUDE.md (binding invariants, including: no Claude
co-author or "Generated with Claude Code" in any commit or PR), docs/HANDOFF.md
(current state — Phase 4 is mid-way, read its "Open" list), the Phase 4 entry at
the top of docs/LOG.md, then docs/adr/0010-search-index-rebuilt-in-a-worker.md.
Check `git status` and `git log --oneline -8` first, and confirm the last CI run
on main passed (`gh run list --limit 3`).

Phase 4 (search, §6.7, §7.5) is built through its UI; the browser check is at
33/34. Finish it in this order, verifying each step and telling me what
actually passed:

  1. Fix the failing `npm run check:search` check: on a direct load of
     /card/{id}?from=search&q=…, Escape lands on / instead of the results.
     HANDOFF.md has a hypothesis (lazy chunks decide which modal dialog is on
     top). Confirm the cause in Chromium before changing code, fix it, and add
     a unit or browser assertion that would have caught it.
  2. Fix or remove check:search's Event Timing metric, which reports
     durations of ~65 million ms.
  3. Run `npm run check:search` until 34/34 on two consecutive runs, and
     `npm run check:feed` 30/30. Then add the "Search in Chromium" step to
     .github/workflows/ci.yml after "Feed in Chromium", ask me before pushing,
     and confirm it passes on the Ubuntu runner; fix anything
     environment-specific (the feed check's touch scroll needed a fallback
     there).
  4. Optionally move check-feed.mjs's inline CDP session onto
     scripts/lib/cdp.mjs, and prove it with check:feed 30/30.
  5. Complete the Phase 4 LOG entry with verified numbers; update HANDOFF.md,
     CLAUDE.md (a section on search's invariants, as it has for the feed) and
     README.md; commit with Conventional Commits that state why.

Keep the 180KB initial-JS budget (currently 135.3KB) and grep the entry chunk
to confirm the search screen, index and worker stay lazy.
````
