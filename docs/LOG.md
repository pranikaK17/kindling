# Engineering log

Chronological record of what was built, what broke, and what was decided.
Newest entries at the top. Decisions that outlive a single session graduate to
an [ADR](./adr/); this file is the narrative and the handoff surface.

Conventions for entries: state what changed, what was *verified* (with numbers),
what was deliberately deferred, and any deviation from
[the PRD](../kindling-prd%20%281%29.md).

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
| 2 | Image pipeline: search + picker, worker, ThumbHash, dHash dedup | next |
| 3 | The feed: masonry, virtualiser, ranking, seeded shuffle, MMR, modes | not started |
| 4 | Retrieval: inverted index, BM25, worker indexing, search UI | not started |
| 5 | PWA hardening: offline, quota, export/import | partly done in 0 |
| 6 | v2 candidates: embeddings, OCR, sync | not started |

Phase 5's share target, service worker and quota management landed early in
Phase 0 because the storage architecture depended on them. What remains there is
**export/import (§9.4)**, which the PRD says must exist before v1 ships — with
no sync, export *is* the backup story.
