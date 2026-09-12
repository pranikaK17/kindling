# Engineering log

Chronological record of what was built, what broke, and what was decided.
Newest entries at the top. Decisions that outlive a single session graduate to
an [ADR](./adr/); this file is the narrative and the handoff surface.

Conventions for entries: state what changed, what was *verified* (with numbers),
what was deliberately deferred, and any deviation from
[the PRD](../kindling-prd%20%281%29.md).

---

## 2026-09-11 — Phase 2: the image pipeline

**Commit** uncommitted · **Status** complete · 194 tests passing

Saving text with two keywords opens a picker of distinct, CC-licensed images.
One tap gives the card its picture. Links are upgraded in the background to
their YouTube thumbnail, GitHub card or OG image, and shared screenshots get
real variants. `npm run dev` now serves `/api/*`, so all of it works locally.

### Built

| Area | Files | Notes |
|---|---|---|
| Pure algorithms | `core/algo/*` | dHash, k-means, ThumbHash, variant geometry, backoff, F-9 selection, mulberry32, FNV-1a. 31 property/example tests |
| Job queue | `core/db/jobs.ts` | Leases, not a boot sweep → [ADR 0006](./adr/0006-persistent-job-queue-with-leases.md) |
| Job runner | `core/jobs/runner.ts` | Web Lock leader election, BroadcastChannel wake, transient/permanent/deferred |
| Image worker | `core/workers/image.worker.ts`, `image-client.ts`, `image-types.ts` | OffscreenCanvas, AVIF → WebP → JPEG by probe, Comlink, outcome unions |
| Visual write path | `Repository.setVisual` in `core/db/repo.ts` | `user` / `auto` / `derive` modes; the lock is checked inside the transaction |
| Pipeline handlers | `features/visual/pipeline.ts` | Rung 1 derive; rung 2 16:9 fallback chain; rung 3; rung 4 OG; the pick |
| Keyword search | `features/visual/search.ts`, `api/images.ts`, `api/_lib/imagesearch.ts`, `api/_lib/openverse.ts` | Intersection, then widening; ≤ 3 upstream calls |
| Candidate picker | `features/visual/CandidatePicker.tsx` | F-8, lazy-loaded from the save sheet |
| Quality bar | `features/visual/quality.ts` | Answers §12.5 |
| Worker check | `scripts/check-worker.mjs`, `tests/browser/worker-check.html` | Real Chromium over the DevTools protocol, zero dependencies; runs in CI |
| Dev API | `devApi()` in `vite.config.ts` | Serves the real handlers in `npm run dev` |

### Decisions

- **Rung 5 is a picker, never a job.** §6.2 reads as automatic, F-8 forbids it.
  → [ADR 0007](./adr/0007-keyword-search-is-a-picker.md).
- **The queue uses leases, and the runner stays on the main thread** with the
  compute in the worker. → [ADR 0006](./adr/0006-persistent-job-queue-with-leases.md).
- **One derive pass, not three jobs.** Phase 1 queued `derive-variants`,
  `thumbhash` and `dhash` separately — three decodes of the same bytes. ThumbHash,
  k-means and dHash now all read one ≤100px bitmap. The old kinds stay in the
  enum as aliases so queued Phase 1 rows still parse.
- **Variant keys are unique per image** (`{cardId}/grid-{tag}`). With fixed
  keys, an enrichment job refused for a locked card would already have
  overwritten the bytes of the user's picked image.
- **dHash compares two uint32 halves, not a BigInt.** Measured on a 2,000-hash
  scan: 0.011ms against 1.58ms for BigInt XOR plus popcount — 143× slower, which
  would miss §7.4's own sub-millisecond claim. The record still stores 16 hex
  characters.
- **The final 9×8 reduction is an area average in pure code**, not a single
  `drawImage`. Canvas downscaling samples only a few source pixels per target
  pixel on a large reduction, so one image at two sizes can alias to different
  grids. The pure version is exact under integer scaling, which is
  property-tested.
- **Worker verification without Playwright.** Driving Chrome over CDP with
  Node's built-in `fetch` and `WebSocket` costs no dependency and covers exactly
  what Node cannot. Playwright is still the answer for share-target and offline
  E2E.

### Deviations from the PRD

1. **§6.2 rung 5 is not automatic.** Search results reach a card only by a tap
   (ADR 0007).
2. **F-8's "exactly 6–9"** is enforced as an upper bound and as the trigger for
   widening. If fewer than six distinct candidates survive, the picker shows
   them rather than hiding usable images to satisfy a count.
3. **F-9 goes further than written.** Candidates are also deduplicated against
   each other, and the guard applies to rung 4, where a site's default OG image
   would otherwise make identical tiles.
4. **§6.3 "no attribution friction"** is not true of CC BY / BY-SA. The credit
   line is stored on the visual at pick time.
5. **§7.7 sizes variants by width only.** A 1080×20000 scrolling screenshot
   (F-3) would get a 600×11000 "grid" variant. Variants now fit a box capped at
   3:1 tall (600×1800 and 1600×4800).
6. **§7.4 BigInt comparison** replaced by uint32 halves (benchmarked above).
7. **§12.5 answered:** at least 300×150, aspect ratio within 3:1.

### Bugs found

In Phase 1 code, found while building on it:

1. **Interrupted jobs never resumed.** The claim looked only at `pending`, so a
   job running when the tab closed stayed `running` forever and §7.7's
   resume-on-next-boot did not hold. Fixed with leases. Regression test: *reclaims
   a job whose runner vanished mid-run*.
2. **The rate limiter never limited anything.** Every handler constructed it
   per request, so the in-memory fallback started each call with an empty
   counter. Now module-scoped. The test sends 21 requests and expects a 429.
3. **The image proxy served upstream error bodies as `200 immutable`.** That
   would have pinned YouTube's 404 placeholder into every cache and hidden the
   404 that rung 2 steps down on.
4. **The scraper read error pages' `<head>`** — whose `og:image` is typically
   the site-wide default. It now returns 502 for a non-2xx upstream.
5. **A service-worker route matched `/api/image` by prefix**, which would also
   match `/api/images` and cache search results forever once the destination
   filter was removed. It is now an exact match, and worker fetches share the
   image cache.
6. **Eviction deleted a reconstructed `cardId/detail` key**, which names nothing
   once keys are per-image. It now uses the stored key.

In Phase 2's own code:

7. **Dropped Dexie's inclusive-bound flags.** `between()` excludes the upper
   bound by default, so a job due at exactly `now` was unclaimable. This failed
   six runner tests.
8. **Openverse's `/thumb/` answers an image-only `Accept` with 406** and a JSON
   body. Every picker tile was blank. *Found by the end-to-end run*; unit tests
   with a faked network could not see it. The proxy now sends a browser-style
   `Accept`, and the content-type allowlist remains the gate.
9. **An uncached Openverse search takes 7–9s** to first byte (curl-timed), and
   the guard's 6s deadline failed it. *Found end-to-end.* `/api/images` now gets
   15s.
10. **Fixing bug 2 exposed a limit sized for the wrong route.** At 20/min the
    working limiter throttled the picker's own thumbnails. Worse, a 429 was
    retried with 5–20s backoff inside the same one-minute window, so the OG
    enrichment for the next save burned all five attempts and was lost.
    *Found end-to-end.* The proxy limit is now 150/min, and a 429 defers
    without charging an attempt.
11. **The picker's empty state blamed the library** when thumbnails had failed
    to load.
12. **`check:worker` exited non-zero after all checks passed.** It deleted the
    Chrome profile before Chrome had exited (`ENOTEMPTY`).

In my own verification:

13. **The first worker check used a smooth gradient**, which hashes to
    `fdffffffffffffff`. Near-constant bits are trivially scale-invariant, so
    "distance 0 after downscaling" proved nothing. It now uses a textured scene
    with a mixed-bits assertion (36 of 64 bits set).
14. **A capture test asserted a hard-coded array** rather than behaviour. It
    was removed: Node has no `createImageBitmap`, so a shared image cannot reach
    the derive path through `saveCard` in a unit test.

The new tests passing first time was checked, not assumed. Disabling F-9's
within-results exclusion fails both guard tests, with fast-check shrinking to a
pair of identical hashes.

### Friction worth remembering

- A doc comment containing `` `*/*` `` closed the block comment early.
- Control-character regexes were twice written as literal bytes rather than
  `\u` escapes. The fix copies the escaped form from `ogparse.ts` by script and
  checks the bytes with `od`.

### Verified

- **194 tests across 10 suites** (was 96 across 5): algo 31, pipeline 25, api
  19, jobs 16, visual-lock 7, plus the existing capture 37, ssrf 26, db 14,
  ssrf-integration 11 and storage 8.
- Both typecheck projects clean; biome clean.
- **Initial JS 128,732 bytes gzipped (125.7KB)** against 180KB, up 1.4KB from
  Phase 1, leaving 51.3KB of headroom. `comlink`, `rgbaToThumbHash`,
  `selectDistinct`, `startJobRunner` and the picker are absent from the entry
  chunk. Lazy chunks, gzipped: `live` 4.0KB, picker 2.1KB, Comlink 1.9KB; the
  worker is 10.9KB raw.
- **`npm run check:worker -- --network`: 17/17 in Chrome 152.**
  - dHash distance: 1 after a 4× downscale, 0 after a non-integer rescale to
    517×345, 1 after JPEG q=0.4; a different image is 36 away.
  - A 1080×6000 screenshot produces 324×1800 and 864×4800 variants.
  - Chrome encodes WebP; it has no AVIF canvas encoder.
  - `/api/image` decodes a real thumbnail, and a missing one surfaces as HTTP
    404.
- **End-to-end in headless Chrome: 9/9.** Network-dependent, so kept outside
  the repo.
  - The picker opened with 9 tiles, all decoded, in 5.2s uncached and 1.5s
    cached.
  - The pick locked the card at 1024×876 with ThumbHash, dHash and credit
    stored. Its 52,782-byte WebP grid variant was in the Cache API with the
    byte count on the record.
  - An MDN article was upgraded to its OG image by a job.
  - A YouTube link derived `maxresdefault` at 1280×720.
  - No failed jobs.

### Deferred

- **Register Openverse client credentials before deploying.** Anonymous access
  is 200 searches/day per IP, shared by every user of a deployment.
- **Upstash is still required in production.** Limits are now per route, but
  the in-memory fallback is still per instance.
- No OCR handler. `ocr` jobs are parked daily without charge.
- ThumbHash is stored but not yet rendered; the feed (Phase 3) is its consumer.
- The picker opens only after a save. Picking for an existing card, and F-6's
  explicit "replace image" with confirmation, need a card view.
- Duplicate saves are fingerprinted but not surfaced in any UI.
- Attribution is stored but not displayed.
- Title enrichment from `/api/metadata` (F-4) is not wired — only the image is
  used.
- A lease heartbeat for jobs that can outlive two minutes (likely OCR).
- Playwright E2E for share-target and offline flows.

---

## 2026-09-11 — Phase 1: capture

**Commit** `99cf628` · **Status** complete · 96 tests passing

Capture works end to end. `npm run dev`, open `/save`, paste a link, get a card.

### Built

| Area | Files | Notes |
|---|---|---|
| Type inference | `features/capture/infer.ts` | Hostname → type, YouTube/GitHub refs, `canonicalUrl` for dedup |
| Draft parsing | `features/capture/draft.ts` | Share target, paste and screenshot converge on one `CaptureDraft` |
| Visual ladder | `features/visual/ladder.ts` | §6.2 rungs 1–3, 6–7; 4–5 deferred to a job |
| Quote cards | `features/visual/quote.ts`, `QuoteCard.tsx` | F-11/F-12/F-13, six templates, DOM-rendered |
| Contrast | `features/visual/contrast.ts` | WCAG luminance + ratio; §9.2 requires it validated, not assumed |
| Optimistic save | `features/capture/save.ts` | Dedup → store bytes → write card → queue jobs |
| Scraper | `api/metadata.ts`, `api/_lib/*` | F-4, with the §9.3 control set |
| Image proxy | `api/image.ts` | §9.3 proxy-not-hotlink |
| Save UI | `features/capture/SaveScreen.tsx` | Live ladder preview; keyword field is the focus |
| Router | `ui/router.tsx` | ~30 lines instead of a dependency |

### Decisions

- **Built the quote-card rung now, ahead of Phase 2.** F-5 says a card without
  a visual cannot exist, but the image pipeline is Phase 2 — so Phase 1 would
  have been unshippable. Rung 6 renders as DOM (F-13), costs nothing at save
  time, and is the ladder's terminal case, so implementing it early makes the
  phase self-contained rather than blocked.
- **Added `Card.visualLocked`.** F-6 makes visuals immutable, but §9.1 wants the
  card visible in 300ms with enrichment async, so the first visual is often a
  fallback the user never saw. The flag distinguishes "auto-resolved, may be
  upgraded" from "the user chose this, never touch it". Non-indexed field with a
  Zod `.default(false)`, so no schema version bump was needed.
- **Split the ladder by network cost, not by preference.** Rungs with a priori
  known dimensions resolve inside the save transaction; rungs needing a decode
  are deferred. This is what makes the 300ms budget real rather than aspirational.
- **SSRF validated at connect time.** → [ADR 0005](./adr/0005-ssrf-defence-at-connect-time.md).
- **Added `tsconfig.api.json`** with no DOM lib, so a stray `window` in a
  serverless handler is a type error. `npm run typecheck` now runs both projects.

### Deviations from the PRD

- **§6.2 rung 2 YouTube fallback changed.** The PRD falls back from
  `maxresdefault` to `hqdefault`. `hqdefault` is 4:3 (480×360) with letterboxing
  baked in, and swapping a 16:9 placeholder for 4:3 after the grid is packed is
  a layout shift against a CLS budget of 0.05. Now `maxresdefault` → `hq720` →
  `mqdefault`, all 16:9, so the fallback is invisible.
- **SVG excluded from the image proxy.** Not discussed in the PRD. Proxying
  makes content same-origin and SVG can carry `<script>` — that is stored XSS
  against the origin holding the entire library in IndexedDB.

### Bugs found

Both by property tests, both non-idempotent canonicalisation. Since
`canonicalUrl` is the dedup key, either would have silently split duplicate
groups rather than failing loudly.

1. **Repeated trailing slashes.** Stripped one slash per call, so
   `http://a.aa///` needed three applications to settle.
   Counterexample from `fast-check`: `["http://a.aa///"]`.
2. **`baseHost` stripped one `m.`/`www.` label per pass**, so `m.m.aa` → `m.aa`
   → `aa`. Fixed by collapsing the whole leading run in one pass, making it a
   fixed point. Counterexample: `["http://m.m.aa"]`.

Also fixed: an object-URL leak in the save preview
(`URL.createObjectURL` in the render body mints a fresh URL and leaks a decoded
bitmap on every keystroke).

Two test assertions of mine were wrong, not the code: the `URL` constructor
normalises a default port to `''`, and the blocked-literal log message did not
name the rejected address — the second was worth fixing in the *code*, since a
"blocked request" log line that cannot tell you what was blocked is not useful.

### Verified

- 96 tests pass across 5 suites, including 11 integration tests that stand up a
  real HTTP server on loopback and assert the guard refuses to connect —
  confirmed by a hit counter, so it proves no connection was opened rather than
  just that an error was thrown.
- Both typecheck projects clean; biome clean.
- Build 127.9KB gzipped initial JS against the 180KB §9.1 budget (55KB headroom).
- Dev server serves `/`, `/save`, `/save?shared=…`, the manifest and every
  module.

### Deferred

- Rate limiting uses the in-memory limiter until `UPSTASH_REDIS_REST_URL` and
  `UPSTASH_REDIS_REST_TOKEN` are set. Across horizontally-scaled serverless
  instances this limits nothing — **wire Upstash before deploying**.
- No job worker yet, so queued jobs accumulate in `pending`. `claimNextJob` is
  implemented and tested; the loop that consumes it is Phase 2.
- `changesets` (PRD §8 tooling) not set up.
- Playwright E2E (PRD §8) not set up — the share-target and offline flows are
  the cases that need it.

---

## 2026-09-11 — Phase 0: foundations, storage, PWA platform layer

**Commit** `6228524` · **Status** complete · 22 tests passing

### Built

Repo, TS strict config, Dexie schema v1 with Zod models, the tiered storage
layer, capability detection, the custom service worker, CI with a budget gate,
and ADRs 0001–0004.

### Decisions

- **Dexie over IndexedDB, not SQLite-WASM.** → [ADR 0001](./adr/0001-indexeddb-not-sqlite-wasm.md).
  Asked for the industry-standard answer; the short version is that IndexedDB is
  the substrate everyone builds on, sync engines (Replicache, PowerSync,
  ElectricSQL, Triplit) exist to solve sync which v1 explicitly defers, and
  SQLite-WASM's advantages are advantages for workloads this app does not have.
- **Sync-ready schema despite no sync in v1.** → [ADR 0002](./adr/0002-sync-ready-schema-without-sync.md).
  UUIDv7 keys, tombstones, `updatedAt`, and an outbox written per mutation.
  Nearly free now; turns v2 sync from a rewrite into a migration.
- **Two-tier blobs behind one synthetic URL.** → [ADR 0003](./adr/0003-two-tier-blob-storage.md).
- **Vite instead of Next.js.** → [ADR 0004](./adr/0004-vite-spa-not-nextjs.md).
  Deviates from PRD §8. Recorded rather than quietly dropped, including that it
  forfeits the RSC learning goal.

### Platform traps found in the PRD

1. **`deletedAt: Timestamp.nullable()` would have broken every read.**
   IndexedDB omits a record from an index entirely when the indexed field is
   `null`, so indexing a nullable tombstone makes every *live* row invisible to
   `where('deletedAt')` — the hottest query in the app. Changed to a `0`
   sentinel (`LIVE`) with a regression test named for the trap.
2. **§7.4 says store dHash "as a `BigInt`".** BigInt is not a valid IndexedDB
   key type and is not JSON-serialisable, which breaks the §9.4 export
   guarantee. Stored as 16 hex chars, widened to BigInt only inside the
   comparison hot loop where it is free.
3. **Zod's `.uuid()` rejects version nibble 7.** UUIDv7 ids failed to parse.
   Replaced with a version-agnostic shape regex.

### Friction worth remembering

`exactOptionalPropertyTypes` conflicts with Workbox's own plugin types (it
declares hooks as optional but its `WorkboxPlugin` interface requires them).
Kept the flag globally and contained the cast to one boundary in `src/sw.ts`
rather than weakening the config for one library.

### Verified

22 tests, typecheck clean under all three strict flags, biome clean, build
121KB gzipped, `share_target` confirmed present in the built manifest with
`POST` + `multipart/form-data`.

### Deferred

Icons are generated placeholder PNGs — correct dimensions so installability
passes, but they need real art.

---

## Phase map

From PRD §10. Each phase is meant to be shippable on its own.

| Phase | Scope | Status |
|---|---|---|
| 0 | Foundations, schema, CI, first ADR | done |
| 1 | Capture, type inference, metadata route, optimistic save | done |
| 2 | Image pipeline: search + picker, worker, ThumbHash, dHash dedup | done |
| 3 | The feed: masonry, virtualiser, ranking, seeded shuffle, MMR, modes | next |
| 4 | Retrieval: inverted index, BM25, worker indexing, search UI | not started |
| 5 | PWA hardening: offline, quota, export/import | partly done in 0 |
| 6 | v2 candidates: embeddings, OCR, sync | not started |

Phase 5's share target, service worker and quota management landed early in
Phase 0 because the storage architecture depended on them. What remains there is
**export/import (§9.4)**, which the PRD says must exist before v1 ships — with
no sync, export *is* the backup story.
