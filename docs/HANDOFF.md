# Handoff

Where the project stands, and a prompt to continue in a fresh session.

Keep this file current at the end of each phase: update **State**, swap the
**Continuation prompt** for the next phase, and append to
[`LOG.md`](./LOG.md).

---

## State as of 2026-09-11

| | |
|---|---|
| Last commit | `f4dcc34` — docs. **Phase 2 is complete but uncommitted.** |
| Phases done | 0 (foundations, storage, PWA layer), 1 (capture), 2 (image pipeline) |
| Next | Phase 3 — the feed |
| Tests | 194 passing across 10 suites |
| Typecheck | clean, both projects |
| Lint | clean |
| Worker in Chromium | 17/17 (`npm run check:worker -- --network`, Chrome 152) |
| Initial JS | 125.7KB gzipped / 180KB budget (51.3KB headroom) |

Read [`CLAUDE.md`](../CLAUDE.md) first — it holds the invariants that are not
discoverable from any single file. Then [`LOG.md`](./LOG.md) for how the code got
this way, and [`docs/adr/`](./adr/) for the seven recorded decisions.

### What works

- **Capture**, end to end: share target, paste, screenshot, optimistic save.
- **Keyword-to-image.** Save text with one or two keywords and a picker offers
  up to nine CC-licensed images that are not already in the library. One tap
  gives the card its picture and locks it.
- **Background enrichment.** YouTube links derive their real thumbnail, stepping
  down the 16:9 sizes if one is missing. GitHub links get the social card. Other
  links are upgraded to their OG image if it clears the quality bar and is not a
  near-duplicate of a library image.
- **Shared screenshots** get 600px grid and 1600px detail variants, ThumbHash,
  dominant colours and a dHash, all in the worker.
- **Durable jobs.** Closing the tab mid-job loses nothing: the lease expires and
  the job is reclaimed on next boot. With two tabs open, one runs the queue.
- **`npm run dev` serves `/api/*`** from the real handlers, so all of this works
  locally.

### What is stubbed or missing

- **Openverse is anonymous: 200 searches/day per IP**, shared by every user of a
  deployment. Register client credentials before real use.
- **Rate limiting is in-memory** without `UPSTASH_REDIS_REST_URL` and
  `UPSTASH_REDIS_REST_TOKEN`, so it is per serverless instance. Set both before
  deploying.
- **ThumbHash is stored but never rendered.** The feed is its consumer.
- **No card view**, so the picker is reachable only straight after a save. There
  is no way to pick for an existing card, and no F-6 "replace image" with
  confirmation.
- **Duplicate saves are fingerprinted but not surfaced** anywhere in the UI.
- **Attribution is stored but not displayed.**
- **No OCR handler.** `ocr` jobs are parked for a day at a time without charge.
- **Title enrichment (F-4)** — only the OG image is used from `/api/metadata`.
- **No export/import** (§9.4). With no sync, export *is* the backup story and
  the PRD requires it before v1 ships.
- **No Playwright E2E.** A CDP smoke test of the picker and enrichment passed
  9/9 during Phase 2 but lives outside the repo, because it depends on third-party
  hosts. The share-target and offline flows still need Playwright.
- **Icons are generated placeholders.**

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
  4. docs/adr/          — the seven recorded decisions

Phases 0–2 are complete: foundations, the four-tier storage layer, the PWA
platform layer, capture, and the image pipeline (durable job queue, image
worker, ThumbHash, dHash with the F-9 guard, Openverse search and the candidate
picker). 194 tests pass, both typecheck projects are clean, the worker passes
17/17 checks in Chromium, and the build is 125.7KB gzipped against the 180KB
§9.1 budget. Phase 2 may still be uncommitted — check `git status` first.

Please build **Phase 3 — the feed** (PRD §6.5, §6.6, §7.1, §7.2, §7.3).
Scope, roughly in dependency order:

  1. Ranking as pure functions in `src/core/algo/`: retrievability
     R(t) = exp(-t/S) and staleness; sparse cosine affinity against a mode's tag
     weights; the §7.1 composite with deterministic jitter(seed, cardId); and
     windowed MMR (k=8, Jaccard over tags). `mulberry32` and `hashString` already
     exist in core/algo — reuse them.
  2. §7.2 stable shuffle and repeat suppression: order is a pure function of
     (sessionSeed, filters), so page 3 is reproducible; the last ~40 shown cards
     are a score penalty, never a hard filter (`repo.recentlyShown` /
     `pushShown` exist).
  3. §7.3 shortest-column-first masonry packing as a pure function of card
     aspect ratios and column width — `visualRatio` gives every card a ratio
     before paint.
  4. A virtualiser: absolute positioning, a position cache, only
     viewport-intersecting cards mounted. Hand-roll it; there is 51KB of budget.
  5. Card rendering: image cards via `displayUrl` and `/_kindling/blob/`, with
     the ThumbHash placeholder decoded before the image loads (`thumbhash`'s
     `thumbHashToDataURL`); quote cards via the existing `QuoteCard`.
     Image-only by default, title on tap or long-press (F-15). No counts,
     timestamps or badges (F-18).
  6. Modes (F-19, F-20): the four are seeded; Wander is the default and must
     be the best-tuned. "Save this view as a mode".
  7. Pull-to-refresh reseeds (F-17); `reseed()` exists in core/storage/settings.
  8. `markSeen` when a card is actually viewed. It feeds R(t) and eviction.
  9. A card view: open the existing candidate picker for a card, and F-6's
     explicit "replace image" with confirmation (setVisual in 'user' mode).

Constraints, all of which CLAUDE.md explains:
  - Pure functions in `src/core/algo/`, property-tested with fast-check. No
    Math.random() in ranking — pagination over a reshuffled list duplicates
    cards.
  - CLS < 0.05: heights come from stored ratios, never from a loaded image.
  - §9.2: keyboard-navigable grid with roving tabindex, visible focus rings,
    prefers-reduced-motion, alt text from the record.
  - 60fps scroll at 2,000 cards on a mid-tier Android — measure it, do not
    assume it.
  - Stay under the 180KB initial-JS budget, and check that lazy modules stay
    out of the entry chunk.

Work in small verified steps: typecheck, lint and test after each piece, and
tell me what actually passed rather than assuming. Unit tests against fakes
missed three of Phase 2's bugs that a real-browser run caught, so drive the
real app in Chromium before calling a piece done. When you find a problem with
the PRD's specification, say so and record it.

Keep the documentation practice going: append a dated entry to docs/LOG.md as
work lands, write an ADR for any non-obvious decision, and update
docs/HANDOFF.md, CLAUDE.md and README.md at the end of the phase. Use
Conventional Commits and state *why* in the message.

Open questions from PRD §12 you may need to decide (ask me if it changes the
work materially): whether the feed replaces the board grid as home (§12.1), and
whether to gate the feed behind a library-size threshold (§12.4).
````

---

## Shorter version

If the full prompt is more than needed:

````text
Read CLAUDE.md, docs/LOG.md, docs/HANDOFF.md and docs/adr/ in the Kindling repo,
then build Phase 3 (the feed) per PRD §6.5/§6.6/§7.1–7.3: ranking with R(t),
affinity, deterministic jitter and windowed MMR; seeded shuffle with repeat
suppression; shortest-column masonry; a hand-rolled virtualiser rendering
ThumbHash placeholders; modes with Wander as default; pull-to-refresh; and a
card view that opens the existing picker. Pure functions go in src/core/algo/
with property tests. Keep under the 180KB gzipped budget and verify in Chromium,
not only in Node. Keep LOG.md, HANDOFF.md, CLAUDE.md, README.md and the ADRs
current.
````
