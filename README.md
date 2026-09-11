# Kindling

A browsable, visual memory for the things you save. Local-first, single-user,
offline-capable. See [`kindling-prd (1).md`](./kindling-prd%20(1).md) for the
product spec; this README covers how the code is put together.

**Status: Phase 0 complete** — foundations, storage layer, and the PWA platform
layer. No capture or feed yet.

## Run it

```bash
npm install
npm run dev        # service worker is enabled in dev, so the SW paths are testable
```

```bash
npm run typecheck  # tsc, strict + noUncheckedIndexedAccess + exactOptionalPropertyTypes
npm run lint       # biome
npm test           # vitest, against fake-indexeddb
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
  features/     capture · visual · feed · search · boards · modes
  ui/
  sw.ts         service worker — share target + blob resolution
```

`core/algo/` holds no I/O and no framework imports. Everything in it is a pure
function with a property test, which is what makes the interesting parts of this
codebase reviewable.

Nothing above `core/db/repo.ts` imports Dexie. That seam is why a v2 sync is a
migration rather than a rewrite — see
[ADR 0002](./docs/adr/0002-sync-ready-schema-without-sync.md).

## Decisions

- [0001 — IndexedDB, not SQLite-WASM](./docs/adr/0001-indexeddb-not-sqlite-wasm.md)
- [0002 — A sync-ready schema, with no sync in v1](./docs/adr/0002-sync-ready-schema-without-sync.md)
- [0003 — Two-tier blob storage behind one synthetic URL](./docs/adr/0003-two-tier-blob-storage.md)
- [0004 — Vite SPA, not Next.js](./docs/adr/0004-vite-spa-not-nextjs.md) *(deviates from PRD §8)*

## Next

Phase 1 — paste capture, URL type inference, the SSRF-guarded `/api/metadata`
route, and turning drained inbox items into cards.
