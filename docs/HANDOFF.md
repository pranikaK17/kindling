# Handoff

Where the project stands, and a prompt to continue in a fresh session.

Keep this file current at the end of each phase: update **State**, swap the
**Continuation prompt** for the next phase, and append to
[`LOG.md`](./LOG.md).

---

## State as of 2026-09-11

| | |
|---|---|
| Last commit | `99cf628` — Phase 1 capture |
| Phases done | 0 (foundations, storage, PWA layer), 1 (capture) |
| Next | Phase 2 — the image pipeline |
| Tests | 96 passing across 5 suites |
| Typecheck | clean, both projects |
| Lint | clean |
| Initial JS | 127.9KB gzipped / 180KB budget (55KB headroom) |

Read [`CLAUDE.md`](../CLAUDE.md) first — it holds the invariants that are not
discoverable from any single file. Then [`LOG.md`](./LOG.md) for how the code got
this way, and [`docs/adr/`](./adr/) for the five recorded decisions.

### What works

Capture, end to end. `npm run dev` → `/save` → paste a link → a card is written
with a visual, keywords become tags, enrichment jobs are queued.

### What is stubbed or missing

- **No job worker.** `claimNextJob` is implemented and tested, but nothing
  consumes it, so queued jobs sit in `pending` forever. Phase 2's first task.
- **Ladder rungs 4 and 5 are unreachable.** `/api/metadata` exists and is
  guarded, but nothing calls it yet; keyword image search does not exist.
- **`PENDING_THUMBHASH` / `PENDING_DOMINANT`** in `features/visual/ladder.ts`
  are placeholders. Real values need a decoded bitmap, so they need the worker.
- **`Variant.bytes` is always `0`** until the worker creates real variants.
- **Rate limiting is in-memory.** Set `UPSTASH_REDIS_REST_URL` and
  `UPSTASH_REDIS_REST_TOKEN` before deploying, or it limits nothing across
  serverless instances.
- **Icons are generated placeholders** — right dimensions, no design.
- **No export/import** (§9.4). With no sync, export *is* the backup story and
  the PRD requires it before v1 ships.
- **No E2E tests.** The share-target and offline flows are what need Playwright.

---

## Continuation prompt

Paste this into a new session, from the repo root.

````text
I'm building Kindling, a local-first visual bookmarking PWA. The spec is
`kindling-prd (1).md` in the repo root; code cites it by section (§7.1) and
requirement (F-9) tags.

Before writing anything, read in this order:
  1. CLAUDE.md          — invariants that span files; treat these as binding
  2. docs/LOG.md        — what was built, what broke, what was decided
  3. docs/HANDOFF.md    — current state and what is stubbed
  4. docs/adr/          — the five recorded decisions

Phases 0 and 1 are complete: foundations, the four-tier storage layer, the PWA
platform layer, and capture (share target, paste, screenshot, optimistic save,
SSRF-guarded scraper). 96 tests pass, both typecheck projects are clean, and the
build is 127.9KB gzipped against the 180KB §9.1 budget.

Please build **Phase 2 — the image pipeline** (PRD §6.3, §7.3, §7.4, §7.7).
Scope, roughly in dependency order:

  1. A durable job worker that consumes `claimNextJob` from
     `features/capture/save.ts`. Jobs must survive a tab close and resume on
     next boot (§7.7), with exponential backoff via `runAfter` and a retry cap.
     Use Comlink so worker calls are typed rather than postMessage plumbing.
  2. The image worker (§7.7), all off the main thread: decode with
     `createImageBitmap`, resize to a 600px grid variant and a 1600px detail
     variant with `OffscreenCanvas`, encode WebP at quality 0.82 with AVIF
     behind a capability check, and store each variant through the existing
     tiered blob layer.
  3. ThumbHash generation (§7.3) and k-means (k=3) dominant colour, replacing
     the `PENDING_THUMBHASH` / `PENDING_DOMINANT` placeholders. Fill in the real
     `Variant.bytes`.
  4. dHash, 64-bit, as specified in §7.4 — 9x8 greyscale, row-wise adjacent
     pixel comparison, Hamming distance < 10 for a near-duplicate. Note that
     the record stores 16 hex chars, not a BigInt (see LOG.md for why);
     widen to BigInt only inside the comparison loop.
  5. Keyword image search (§6.3): an `/api/images` route proxying Openverse,
     behind a provider interface so Unsplash/Pexels can slot in for v2. Reuse
     the existing SSRF guard and rate limiter in `api/_lib/`.
  6. The candidate picker: exactly 6-9 candidates, one tap to choose, never
     auto-assigned (F-8). Choosing sets `visualLocked: true`.
  7. The F-9 convergence guard — exclude candidates already visually present in
     the library, by perceptual hash. This is the requirement that keeps the
     grid from degrading into wallpaper, so it matters more than it looks.
  8. Wire ladder rungs 4 (OG image via the existing `/api/metadata`) and 5
     (keyword search) so enrichment actually upgrades placeholder visuals.

Constraints, all of which CLAUDE.md explains:
  - Put the pure functions (dHash, Hamming, k-means, ThumbHash encode) in
    `src/core/algo/` with no I/O and no framework imports, and property-test
    them with fast-check.
  - Any automatic enrichment must refuse to touch a card with
    `visualLocked: true`.
  - A visual must never be stored without real intrinsic dimensions.
  - Nothing above `core/db/repo.ts` may import Dexie.
  - Stay under the 180KB gzipped initial-JS budget — the worker and tesseract.js
    must be lazily loaded, not in the entry chunk.

Work in small verified steps: typecheck, lint and test after each piece, and
tell me what actually passed rather than assuming. When you find a problem with
the PRD's specification — Phase 0 and 1 turned up four — say so and record it.

Please keep the documentation practice going: append a dated entry to
docs/LOG.md as work lands, write an ADR for any non-obvious decision, and update
docs/HANDOFF.md and CLAUDE.md at the end of the phase. Use Conventional Commits
and state *why* in the message.

Open questions from PRD §12 you may need to decide (ask me if it changes the
work materially): whether the photographic and typographic registers can share
one grid (§12.3), and the minimum quality bar for image-search results before
falling through to a quote card (§12.5).
````

---

## Shorter version

If the full prompt is more than needed:

````text
Read CLAUDE.md, docs/LOG.md, docs/HANDOFF.md and docs/adr/ in the Kindling repo,
then build Phase 2 (the image pipeline) per PRD §6.3/§7.3/§7.4/§7.7: job worker,
image worker with OffscreenCanvas variants, ThumbHash, dHash dedup with the F-9
convergence guard, Openverse keyword search with the candidate picker, and wire
ladder rungs 4-5. Pure functions go in src/core/algo/ with property tests. Keep
under the 180KB gzipped budget. Verify each step and keep LOG.md, HANDOFF.md and
the ADRs current.
````
