# Kindling

A browsable, visual memory for the things you save. Local-first, single-user,
offline-capable. See [`kindling-prd (1).md`](./kindling-prd%20%281%29.md) for the
product spec; this README covers how the code is put together.

**Status: Phase 1 complete** — foundations, storage layer, the PWA platform
layer, and capture. You can save things; there is no feed yet.

## Run it

```bash
npm install
npm run dev        # service worker is enabled in dev, so the SW paths are testable
```

```bash
npm run typecheck  # both projects: app (DOM) and api (server-only, no DOM)
npm run lint       # biome
npm test           # vitest: 96 tests, against fake-indexeddb
npm run build      # tsc -b && vite build
```

The dev shell renders a diagnostic panel rather than the feed: which storage
tier is live, whether a persistence grant was given, whether the share target is
actually registered. All of that is invisible in normal operation and expensive
to debug after the fact.

## One codebase, two delivery contexts

A PWA is not a separate app — it is this same build plus a manifest and a
service worker. What differs is which platform capabilities exist:

| Capability | Website (tab) | Installed PWA |
|---|---|---|
| Share **target** (F-1) | no | yes (Android/Chromium) |
| `persist()` grant | usually denied | usually granted, silently |
| Standalone chrome | no | yes |
| Service worker | yes, after first load | yes |

`core/platform/capabilities.ts` detects all of this by **feature test, never by
user agent** — the same Chrome on the same phone has a share target when
installed and none when browsing, so a UA string cannot answer the question.

The rule the code enforces: **degrade the path, not the product.** No capability
gap removes a job-to-be-done. Without a share target the user pastes instead of
tapping (F-2 exists precisely as that fallback); they never lose the ability to
save.

## Storage

Four tiers, each chosen for what happens when it is lost.

| Tier | Holds | Loss means |
|---|---|---|
| `localStorage` | theme, active mode, session seed | a preference resets |
| IndexedDB (Dexie) | cards, boards, modes, jobs, **irreplaceable** image originals | data loss — must not happen |
| Cache API | derived variants, refetchable remote images, app shell | a cache miss, recomputed |
| OPFS | *(unused; candidate for export staging)* | — |

Two things are worth understanding before changing any of it:

**Blobs are tiered by recoverability, not by size.** A shared screenshot exists
nowhere else, so it is durable. A YouTube thumbnail or any derived variant can
be refetched or recomputed, so it is evictable. One predicate —
`isReplaceable(source)` — decides, and it is unit tested.

**Every image is one synthetic URL:** `/_kindling/blob/{key}`, resolved by the
service worker. Components render `<img src>` and nothing else — no
`createObjectURL` lifecycle in a virtualised grid that mounts hundreds of
images, and the browser's own image cache and `loading="lazy"` keep working. See
[ADR 0003](./docs/adr/0003-two-tier-blob-storage.md).

## Layout

Feature-sliced, not layer-sliced.

```
src/
  core/
    db/         Dexie schema + migrations, Zod models, repository seam
    storage/    blob tiering, quota/eviction, localStorage tier
    platform/   capability detection, install prompt, boot sequence
    algo/       pure functions — ranking, MMR, dHash, BM25   (Phase 3–4)
    workers/    image, OCR, index                            (Phase 2)
  features/
    capture/    share-target + paste parsing, type inference, optimistic save
    visual/     resolution ladder, quote-card templates, WCAG contrast
    feed/ search/ boards/ modes/                          (Phase 3–4)
  ui/
  sw.ts         service worker — share target + blob resolution
api/
  metadata.ts   OG scraper (F-4)
  image.ts      image proxy (§9.3)
  _lib/         SSRF guard, IP classifier, OG parser, rate limiter
```

`core/algo/` holds no I/O and no framework imports. Everything in it is a pure
function with a property test, which is what makes the interesting parts of this
codebase reviewable.

Nothing above `core/db/repo.ts` imports Dexie. That seam is why a v2 sync is a
migration rather than a rewrite — see
[ADR 0002](./docs/adr/0002-sync-ready-schema-without-sync.md).

## Documentation

| File | What it is |
|---|---|
| [CLAUDE.md](./CLAUDE.md) | Cross-file invariants and constraints. Read first. |
| [docs/LOG.md](./docs/LOG.md) | Chronological engineering log — what was built, what broke, what was decided. |
| [docs/HANDOFF.md](./docs/HANDOFF.md) | Current state, what is stubbed, and a prompt to continue in a fresh session. |
| [docs/adr/](./docs/adr/) | Numbered decision records. |
| [kindling-prd (1).md](./kindling-prd%20%281%29.md) | The specification. Code cites it by §section and F-tag. |

## Decisions

- [0001 — IndexedDB, not SQLite-WASM](./docs/adr/0001-indexeddb-not-sqlite-wasm.md)
- [0002 — A sync-ready schema, with no sync in v1](./docs/adr/0002-sync-ready-schema-without-sync.md)
- [0003 — Two-tier blob storage behind one synthetic URL](./docs/adr/0003-two-tier-blob-storage.md)
- [0004 — Vite SPA, not Next.js](./docs/adr/0004-vite-spa-not-nextjs.md) *(deviates from PRD §8)*
- [0005 — SSRF defence at connect time](./docs/adr/0005-ssrf-defence-at-connect-time.md)

## Capture

Three entry points converge on one `CaptureDraft`, so the save path and the UI
have exactly one shape to handle:

| Path | Requirement | Notes |
|---|---|---|
| Share target | F-1 | POST + multipart, handled in `src/sw.ts` |
| Paste | F-2 | Type inferred from the hostname, no mode switch |
| Screenshot | F-3 | Primary LinkedIn path, since it blocks scraping |

Android share sheets are inconsistent in a specific way — YouTube puts the link
in `text` and leaves `url` empty, others send `"Title https://link"` as one
blob — so the URL is taken from whichever field actually has one rather than
trusting the parameter names.

`canonicalUrl` gives duplicate detection before the image pipeline exists: it
strips tracking parameters and collapses every YouTube surface
(`youtu.be`, `/shorts/`, `m.`, `?si=`) to one identity. It is property-tested
for idempotence, which caught two real bugs.

## The visual ladder

F-5 says a card without a visual cannot exist, so `resolveVisual` is total. The
rungs split by whether they need the network, and that split is what makes the
300ms save budget achievable:

- **Synchronous** (1–3, 6–7): a held image, YouTube, GitHub, or a typeset quote
  card. Dimensions are known a priori or read locally, so these resolve inside
  the save transaction.
- **Deferred** (4–5): an OG image or keyword search needs a round trip *and* a
  decode before its aspect ratio is known, and a visual without real dimensions
  means layout shift (§7.3). The card saves on a synchronous rung and a job
  upgrades it — but only while `visualLocked` is false, which is how background
  enrichment never overwrites a choice the user actually made (F-6).

All three YouTube thumbnail candidates are 16:9. The PRD's `hqdefault` fallback
is 4:3, and swapping ratios after the grid is packed is a layout shift against
a CLS budget of 0.05.

## Security

The scraper is the only meaningful attack surface (§9.3), and the control that
actually stops SSRF is a custom socket `lookup` hook that validates at **connect
time** — validate-then-fetch re-resolves the hostname and is defeated by DNS
rebinding. See [ADR 0005](./docs/adr/0005-ssrf-defence-at-connect-time.md).

`tests/ssrf.test.ts` reads as an attacker's checklist; the integration suite
stands up a real server on loopback and asserts we refuse to connect to it.

## Next

Phase 2 — the image pipeline: keyword image search and the candidate picker
(F-7/F-8), the worker, ThumbHash, and dHash dedup with the convergence guard
(F-9).
