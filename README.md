# Kindling

A browsable, visual memory for the things you save. Local-first, single-user,
offline-capable. See [`kindling-prd (1).md`](./kindling-prd%20%281%29.md) for the
product spec; this README covers how the code is put together.

**Status: Phase 4 complete; Phase 5 under way** — foundations, storage, the PWA
platform layer, capture, the image pipeline, the feed, search, backup, and
modes and boards. You can save things, give them pictures, browse them, find
them again by the words you gave them, gather them onto boards, tune the mood
you browse them in, and take the whole library to another device.

## Run it

```bash
npm install
npm run dev        # SW enabled, and /api/* served from the real handlers
```

```bash
npm run typecheck     # both projects: app (DOM) and api (server-only, no DOM)
npm run lint          # biome
npm test              # vitest: 353 tests, against fake-indexeddb
npm run build         # tsc -b && vite build
npm run check:worker  # the image and search workers in real Chromium
npm run check:feed    # the feed in real Chromium: 2,000 cards on an emulated phone
npm run check:search  # search in real Chromium, over the same library and phone
npm run check:backup  # back up that library, clear the origin, restore it, compare
npm run check:docs    # links resolve, every ADR referenced
```

Home is the feed. `/backup` and `/diagnostics` are linked from the view sheet.
`/diagnostics` shows which storage
tier is live, whether a persistence grant was given, whether the share target is
actually registered, and how many pipeline jobs are pending or failed — all
invisible in normal operation, and kept off home because counts there are what
F-18 forbids.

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
save. Without OffscreenCanvas the image pipeline waits, and every card keeps the
valid visual it was saved with.

## Storage

Four tiers, each chosen for what happens when it is lost.

| Tier | Holds | Loss means |
|---|---|---|
| `localStorage` | theme, active mode, session seed | a preference resets |
| IndexedDB (Dexie) | cards, boards, modes, jobs, **irreplaceable** image originals | data loss — must not happen |
| Cache API | derived variants, refetchable remote images, app shell | a cache miss, recomputed |
| OPFS | *(unused: a backup is assembled from the stored Blobs, with nothing staged; [ADR 0011](./docs/adr/0011-backup-is-one-zip-merged-by-id.md))* | — |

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
    db/         Dexie schema + migrations, Zod models, repository + job-queue seams
    storage/    blob tiering, quota/eviction, localStorage tier
    platform/   capability detection, install prompt, boot sequence
    algo/       pure functions — ranking, MMR, masonry, dHash, k-means, ThumbHash, F-9 selection, tokenizer, BM25F index
    jobs/       the persistent job runner
    workers/    the image and search workers and their Comlink clients
  features/
    capture/    share-target + paste parsing, type inference, optimistic save
    visual/     ladder, quote cards, pipeline handlers, image search, the picker
    feed/       home: epochs, virtualised masonry, tiles, card view, modes, views
    search/     the search screen, its results grid, and the index's link to the library
    boards/                                               (later)
  ui/
  sw.ts         service worker — share target + blob resolution
api/
  metadata.ts   OG scraper (F-4)
  image.ts      image proxy (§9.3)
  images.ts     keyword image search (§6.3)
  _lib/         SSRF guard, IP classifier, OG parser, rate limiter, search providers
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
- [0006 — A persistent job queue with leases](./docs/adr/0006-persistent-job-queue-with-leases.md)
- [0007 — Keyword search is a picker, not an automatic rung](./docs/adr/0007-keyword-search-is-a-picker.md) *(deviates from PRD §6.2, §6.3, F-8; answers §12.5)*
- [0008 — Ranking: §7.1 corrected by simulation, ranked once per epoch](./docs/adr/0008-ranking-deviations-and-epochs.md) *(deviates from PRD §7.1, §6.6, §7.2)*
- [0009 — The feed is home, ungated, laid out from stored geometry](./docs/adr/0009-feed-as-home-and-layout-rules.md) *(deviates from F-14, §7.3; answers §12.1, §12.4)*
- [0010 — The search index is rebuilt in a worker on first use, and synced by diff](./docs/adr/0010-search-index-rebuilt-in-a-worker.md) *(deviates from PRD §7.5)*
- [0011 — A backup is one ZIP, restored by merging rows by id](./docs/adr/0011-backup-is-one-zip-merged-by-id.md) *(deviates from PRD §9.4)*
- [0012 — A mode keeps its seed lineage, and a board is an album](./docs/adr/0012-mode-editing-and-boards.md) *(answers §5, F-19, F-20)*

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

`canonicalUrl` gives duplicate detection before any image is fetched: it strips
tracking parameters and collapses every YouTube surface (`youtu.be`,
`/shorts/`, `m.`, `?si=`) to one identity. It is property-tested for
idempotence, which caught two real bugs.

## The visual ladder

F-5 says a card without a visual cannot exist, so `resolveVisual` is total. The
card is saved on whatever rung is available without the network — a held image,
YouTube, GitHub, or a typeset quote card — so it is visible within the 300ms
budget. Everything better happens afterwards:

| Rung | How it is reached |
|---|---|
| 1, 7 — shared image, upload | `derive-variants` job: variants, ThumbHash, colours, dHash |
| 2 — YouTube | `enrich` job verifies `maxresdefault`, stepping down the 16:9 sizes |
| 3 — GitHub | `enrich` job fetches the social card |
| 4 — OG image | `enrich` job, if it clears the quality bar and is not already in the library |
| 5 — keyword search | **the picker**, opened after saving with keywords — never a job |
| 6 — typeset quote card | terminal; cannot fail |

A visual changes only through `Repository.setVisual`, which checks the card's
lock inside the write transaction. Background work can upgrade a placeholder,
but never a picture the user chose (F-6) — including one they chose while that
work was in flight.

All three YouTube thumbnail candidates are 16:9. The PRD's `hqdefault` fallback
is 4:3, and swapping ratios after the grid is packed is a layout shift against
a CLS budget of 0.05.

## The image pipeline

Saved work lives in a persistent job queue, so closing the tab loses nothing: a
claimed job holds a two-minute lease, and a lease that expires with no result is
reclaimed on the next boot. The runner stays on the main thread and hands decode,
resize, encode and hashing to a worker. With several tabs open, a Web Lock
elects one to run the queue. See
[ADR 0006](./docs/adr/0006-persistent-job-queue-with-leases.md).

Keyword search intersects two keywords first, because that is where the strange,
specific images are (F-7). Candidates are fingerprinted with dHash in the worker,
and anything already in the library, or already offered, is excluded (F-9) —
the rule that keeps "octopus" from producing the same picture on every card. See
[ADR 0007](./docs/adr/0007-keyword-search-is-a-picker.md).

## Security

The scraper is the only meaningful attack surface (§9.3), and the control that
actually stops SSRF is a custom socket `lookup` hook that validates at **connect
time** — validate-then-fetch re-resolves the hostname and is defeated by DNS
rebinding. See [ADR 0005](./docs/adr/0005-ssrf-defence-at-connect-time.md).
Image search goes through the same guard, even though its host is fixed.

`tests/ssrf.test.ts` reads as an attacker's checklist; the integration suite
stands up a real server on loopback and asserts we refuse to connect to it.

## The feed

Home is a ranked masonry grid (§6.5). Each epoch — a mode, a session seed and
the view's filters — is ranked once from a snapshot of the library and packed
once from stored aspect ratios, so nothing on screen moves while it is being
looked at and no card appears twice. Wander's weights come from simulating 90
days of browsing rather than from the PRD's formula, which as written surfaced
27% of a 2,000-card library; the shipped weights surface 76%. See
[ADR 0008](./docs/adr/0008-ranking-deviations-and-epochs.md) and
[ADR 0009](./docs/adr/0009-feed-as-home-and-layout-rules.md).

`npm run check:feed` drives the production build in Chromium with 2,000 cards on
an emulated phone: CLS 0, at most 150 elements through a 20,000px scroll,
keyboard and touch, and the typeset fallback F-5 requires.

## Search

Search (§6.7) finds a card by the words you gave it — its keywords, title and
note. A hand-rolled inverted index, ranked by BM25F, matches prefixes as you
type and falls back to trigrams for a typo, in a Web Worker. It is built the
first time a session searches, kept current by diffing the library, and never
persisted; see [ADR 0010](./docs/adr/0010-search-index-rebuilt-in-a-worker.md).
Results use the feed's own grid, in a dialog over the feed, which keeps its
place; a result opened and closed returns to the same results and the same
tile. Nothing on the screen counts anything (F-18).

`npm run check:search` drives it in Chromium over the feed check's 2,000 cards:
results in the order the app's own `search.ts` computes in Node, keyboard and
touch, one Escape closing one dialog, results that do not count as views, a new
save found by the next search, and no layout shift.

## Backup

There is no sync, so a backup is the only copy of the library that leaves the
device (§9.4). The Backup screen, linked from the view sheet, writes every card,
board, mode and stored picture to one ZIP: `kindling.json`, readable without the
app, beside an `images/` folder. Restoring it on any device merges it by card
id: the more recently changed copy of a card wins, nothing is deleted, and every
card looks exactly as it did. A restore checks the whole archive before writing
anything, and refuses it whole if any part is wrong. See
[ADR 0011](./docs/adr/0011-backup-is-one-zip-merged-by-id.md).

`npm run check:backup` backs up the feed check's 2,000-card library through that
screen in Chromium, clears the origin, restores the download, and compares every
row, the bytes of every picture in each storage tier, and nine cards as drawn.

## Modes and boards

A mode is a mood to browse in (F-19), and any view can be saved as one (F-20).
Modes can now be renamed, retuned — five sliders, no numbers on screen (F-18) —
and deleted, except the last one. An edit never costs the user their tuning: the
row keeps its identity through `seedName`, so a renamed Wander is still the
default surface and is never seeded a second time.

A board is an album (§5). Cards go on one from the card view, a board narrows
the feed from the view sheet, and the Boards screen at `/boards` creates,
renames and deletes them. Deleting a board keeps its cards: in one transaction
the board is tombstoned and its id taken off every card and out of every mode's
filters. See [ADR 0012](./docs/adr/0012-mode-editing-and-boards.md).

`npm run check:modes` drives all of it in Chromium over the feed check's 2,000
cards: a rename and retune reaching IndexedDB, exactly one new epoch, a reload
that seeds no second Wander, a board made from a card and used as a filter, and
a delete that leaves its cards in the feed.

## Next

A first run on a real phone, which neither the feed, search, backup, modes nor
boards has had — the checklist is in
[docs/HANDOFF.md](./docs/HANDOFF.md). Then the PRD's Phase 6, deferred by
[ADR 0002](./docs/adr/0002-sync-ready-schema-without-sync.md): on-device
embeddings, OCR, and a sync scheme.
