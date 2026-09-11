# ADR 0003 — Two-tier blob storage behind one synthetic URL

- **Status** Accepted
- **Date** 2026-09-11

## Context

Kindling is image-dominated. Every card has a mandatory visual (F-5), and the
worker derives two variants per image — a ~40KB 600px grid variant and a ~250KB
1600px detail variant (§7.7). At a few thousand cards that is comfortably into
the hundreds of megabytes, which is a different storage problem from the records
themselves.

The question that actually decides the design is not "which API is fastest" but
**what happens when the browser reclaims this**. Under storage pressure a
best-effort origin can be evicted, and the two kinds of image bytes have
completely different answers:

- A **shared screenshot** or user upload cannot be recovered. It exists nowhere
  else. Eviction is data loss, and this is the primary capture path for LinkedIn
  (F-3).
- A **YouTube thumbnail**, Openverse result, OG image, or any **derived variant**
  can be refetched or recomputed. Eviction is a cache miss.

Storing both in one tier means either treating recoverable bytes as precious
(and running out of room), or treating irreplaceable bytes as disposable (and
losing user data).

## Decision

**Split by recoverability, and hide the split behind one URL.**

| Tier | Store | Holds | On eviction |
|---|---|---|---|
| Durable | IndexedDB (`blobs`) | shared images, user uploads | never evicted by us |
| Evictable | Cache API (`kindling-blobs-v1`) | refetchable remotes, all derived variants | cache miss, recomputed |

The routing rule is one predicate — `isReplaceable(source)` in
`core/db/models.ts` — so the decision exists in exactly one place and is unit
tested.

Every byte is addressed as **`/_kindling/blob/{key}`**, resolved by the service
worker.

## Why the synthetic URL matters

This is the part that carries the most weight:

- Components render `<img src="/_kindling/blob/{key}">` and nothing more. In a
  virtualised masonry grid that mounts and unmounts hundreds of images while
  scrolling, `createObjectURL`/`revokeObjectURL` lifecycle management is a leak
  waiting to happen — and a leak of decoded bitmaps, which is the expensive
  kind.
- Because these are ordinary same-origin URLs to the document, the browser's own
  image cache, `loading="lazy"`, `decoding="async"`, and `fetchpriority` all
  work normally. A `blob:` URL defeats every one of them.
- Which tier a blob lives in becomes invisible to the UI, so eviction and
  rehydration need no React involvement at all.

## Consequences

- **The SW does not read IndexedDB.** Opening Dexie in the service worker means
  a second connection competing for `versionchange` transactions with the page,
  which is a well-known cause of indefinitely blocked schema upgrades. So
  `/_kindling/blob/` serves the Cache API tier only, and the page falls back to
  a tracked `blob:` URL for durable bytes (`displayUrl` in `storage/blobs.ts`).
  The cost is a narrow fallback path; the benefit is no cross-context DB
  coordination.
- A miss returns 404 rather than hitting the network: these URLs are synthetic
  and have no origin server, so a network attempt would be a guaranteed failure
  issued from the scroll path.
- **Eviction reuses ranking state.** Rather than tracking blob access times — a
  write per grid image on the hot scroll path — eviction orders candidates by
  the card's `lastSeenAt`, which the feed already maintains for retrievability
  decay (§7.1). A card the feed has not surfaced in months is exactly the card
  whose detail variant is dead weight. Only `detail` variants are evicted;
  `grid` variants are what the library *looks like* offline.
- Both tiers degrade to one. Where `caches` is unavailable (non-secure origin,
  some private modes, Node under test) non-durable puts fall through to
  IndexedDB. The default test run exercises this path, so it cannot rot.

## Rejected

- **All blobs in IndexedDB.** Simpler, but forfeits SW-native serving and makes
  the app's size indistinguishable from its irreplaceable data, so we could
  never evict safely.
- **All blobs in the Cache API.** Puts irreplaceable screenshots in an evictable
  store. This is a data-loss bug, not a tradeoff.
- **OPFS.** The right answer for streaming very large files, and worth revisiting
  for the §9.4 export bundle (building a zip without holding it in memory). It
  buys nothing for many small blobs that must be served over HTTP.
