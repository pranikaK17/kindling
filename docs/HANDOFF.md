# Handoff

Where the project stands, and a prompt to continue in a fresh session.

Keep this file current at the end of each phase: update **State**, swap the
**Continuation prompt** for the next piece of work, and append to
[`LOG.md`](./LOG.md).

---

## State as of 2026-09-12

| | |
|---|---|
| Phases done | 0 (foundations, storage, PWA layer), 1 (capture), 2 (image pipeline) |
| In progress | **Phase 3 — the feed.** Algorithms committed; UI committed but **not yet driven in a real browser** |
| Tests | 249 passing across 15 suites (+1 skipped: the `TUNE=1` table) |
| Typecheck | clean, both projects; also clean under TypeScript 6.0.3 (VS Code's) |
| Lint / docs check | clean |
| Worker in Chromium | 17/17 at the end of Phase 2; not re-run since |
| Initial JS | 134.7KB gzipped / 180KB budget (45.3KB headroom); card view, view sheet, diagnostics and picker are lazy chunks |

Read [`CLAUDE.md`](../CLAUDE.md) first, then the Phase 3 entry at the top of
[`LOG.md`](./LOG.md): it records six problems found in the PRD and the
simulation that tuned Wander.

### Phase 3: what is built

- **Ranking** (`core/algo/`): retrievability with FSRS-shaped growth and a
  14-day view floor; sparse cosine affinity; pooled windowed MMR; the §7.1
  composite with deterministic jitter; §7.2 repeat penalty. Property-tested.
- **Geometry** (`core/algo/masonry.ts`): shortest-column packing, viewport
  query, spatial keyboard neighbour; proven that re-packing a card below the
  viewport moves nothing above it.
- **Wander tuned by simulation** (`tests/sim/wander.ts`): 76.3% of a 2,000-card
  library seen in 90 days, against a 78% bound, a true shuffle's 52.4% and the
  old seed's 27%.
- **Facets** (`features/feed/order.ts`) so Build/Learn/Skim can match cards at
  all; seeded modes at revision 2, upgraded in place on boot.
- **Repository**: `markSeenMany`, `markOpened`, `setKeywords`, `observeCards`;
  `Card.openCount`, `Mode.seedRevision`.
- **UI** (`features/feed/`): `FeedScreen` (home, mode bar, pull-to-refresh,
  Shuffle button without touch, Install, empty states), `Feed` (epoch ranking,
  hand-rolled virtualiser, dwell-based `markSeen`, roving tabindex),
  `Tile` (ThumbHash placeholder, image fallback chain ending in a typeset card,
  long-press title), `CardView` (native modal `<dialog>`, picker for an
  existing card, F-6 replace with confirmation), `ViewSheet` (filters, save
  view as mode), `ui/Diagnostics.tsx` at `/diagnostics`.
- **Sessions**: a new shuffle seed after 30 minutes idle.

### Decisions taken without asking, to confirm

- **§12.1: the feed replaces the diagnostic home.** There is no board grid to be
  a sibling of. Diagnostics moved to `/diagnostics` (link in the view sheet),
  because counts on home violate F-18.
- **§12.4: no library-size gate.** A gate is a dead end for a new user; the
  ranking already degrades gracefully (repeat suppression is a penalty, not a
  filter). Empty library gets an empty state, nothing more.
- Tall tiles clamp at 1:2 and crop from the top (deviation from F-14 for
  scrolling screenshots only).
- A shared screenshot counts as "chosen" for F-6, so replacing it asks first.

### Not yet done or not yet verified

- **No real-browser run of the feed.** Nothing about CLS, 60fps, keyboard
  navigation, pull-to-refresh, focus return, dialogs or `markSeen` has been
  observed in Chromium. This is the next job.
- **Ranking cost at 2,000 cards is ~15ms on an M-series Mac in Node** (13ms of
  it MMR). On a 4× throttled CPU that may be ~60ms at each epoch start. Measure;
  if it matters, shrink the MMR pool or rank in a worker.
- ADRs for Phase 3 not written: 0008 (ranking deviations and epochs), 0009
  (feed as home, no gate, layout rules). `CLAUDE.md` and `README.md` still say
  "the feed is not built yet".
- Mode editing/deleting, boards UI, attribution beyond the card view.
- Carried over: Openverse credentials, Upstash in production, OCR, F-4 title
  enrichment, export/import (§9.4), Playwright E2E, real icons.

---

## Continuation prompt

Paste this into a new session, from the repo root.

````text
I'm building Kindling, a local-first visual bookmarking PWA. The spec is
`kindling-prd (1).md`; code cites it by section (§7.1) and requirement (F-9).

Read, in order: CLAUDE.md (binding invariants, including: no Claude
co-author or "Generated with Claude Code" in any commit or PR), docs/HANDOFF.md
(current state), the Phase 3 entry at the top of docs/LOG.md, then docs/adr/.

Phase 3 (the feed) is mostly built and committed. Ranking, MMR, masonry and the
Wander simulation are unit-verified; the feed UI (features/feed/*) passes
typecheck, lint and 249 tests but has NEVER been run in a real browser. Check
`git status` and `git log --oneline -6` first.

Finish Phase 3, in this order, verifying each step and telling me what actually
passed:

  1. Write scripts/check-feed.mjs (npm run check:feed), modelled on
     scripts/check-worker.mjs: drive Chromium over the DevTools protocol, no
     Playwright. Run it against the PRODUCTION build (vite `preview`), not dev.
     - Emulate a phone: 412×915, DPR 2.625, touch, CPU throttle 4×. Say plainly
       that this approximates a mid-tier Android; it is not one.
     - First load to create the schema and let the SW take control, then seed
       2,000 cards with raw indexedDB (not Dexie): ~60% image cards whose grid
       variants are real WebP blobs put in the Cache API under
       /_kindling/blob/{key} (ThumbHash strings computed in Node with the
       `thumbhash` package), ~40% quote cards. Fix localStorage
       kindling:sessionSeed and kindling:sessionActiveAt so runs are repeatable.
     - Install observers before app code (Page.addScriptToEvaluateOnNewDocument)
       for layout-shift, longtask and LCP. Report CLS as the largest session
       window, and fail over 0.05.
     - Report the `kindling:rank` performance.measure duration.
     - Scroll with Input.synthesizeScrollGesture (touch, ~20,000px). Record rAF
       frame deltas: median, p95, share over 25ms. Record DOM node count and
       mounted .feed-tile count at the top and at their maximum during the
       scroll; the DOM must stay bounded.
     - No <img> with complete && naturalWidth === 0; a card whose cache entry
       was deleted must fall back to a typeset card (F-5).
     - After resting ~6s, raw IndexedDB shows viewCount > 0 on the cards on
       screen and rows in `shown`.
     - Keyboard: Tab into the grid lands on a visible tile with :focus-visible
       and a non-none ::after box-shadow; arrows move within and across
       columns; Enter opens /card/{id} with dialog[open]; Escape returns to /
       with focus back on the same tile.
     - Touch: a tap opens the card; a 600ms press shows .feed-title
       [data-visible=true] and does not navigate; a pull from the top changes
       kindling:sessionSeed and the order.
     - Modes: clicking Build sets aria-pressed and --mode-accent; the view
       sheet saves a view as a new mode that becomes active.
     - F-6: on a visualLocked image card, "Replace picture" shows the
       confirmation with "Keep it" focused; Keep it changes nothing.
     - prefers-reduced-motion: reduce makes .feed-image transitions ~0.
     - Fail on any page exception or console error.
     Fix whatever it finds. Expect bugs: Phase 2 had three that only a real
     browser showed. Record each in LOG.md.
  2. If ranking is too slow under throttling, fix it (smaller MMR pool, or
     ranking in a worker) and re-measure.
  3. Decide whether check:feed joins CI. Deterministic checks (CLS, DOM
     bound, keyboard, F-5) should; frame timing in headless CI may be too noisy
     to gate. Say which you chose and why.
  4. Write ADR 0008 (ranking: the PRD deviations in the Phase 3 LOG entry, the
     simulation, rank-once-per-epoch) and ADR 0009 (the feed as home per §12.1,
     no §12.4 gate, the 1:2 tile clamp, freezing on-screen tiles on a late
     ratio change, native <dialog>). Keep check:docs green.
  5. Complete the Phase 3 LOG entry with verified numbers, then update
     HANDOFF.md, CLAUDE.md (feed invariants: rank once per epoch; heights
     only from stored ratios; Dexie rows are raw so Zod defaults do not apply
     on read; never re-pack a tile at or above the viewport) and README.md.
     Commit with Conventional Commits that state why.

Keep the 180KB initial-JS budget (currently 134.7KB) and grep the entry chunk to
confirm lazy modules stay lazy.
````
