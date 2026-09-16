# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

Kindling — a local-first, single-user PWA that gives every saved item a
user-chosen visual identity and presents the library as a shuffled, mood-filtered
feed rather than a list. `kindling-prd (1).md` is the specification and is
referenced throughout the code by section (`§7.1`) and requirement (`F-9`) tags.
When a comment cites a tag, that tag is the source of truth for intent.

Phases 0–4 are complete: foundations, storage, the PWA platform layer, capture,
the image pipeline, the feed, and search. Phase 5 (PWA) is under way: export
and import (§9.4), mode editing (F-19, F-20) and boards (§5) have landed; a run
on a real phone has not.

## Commands

```bash
npm run dev              # Vite dev server; SW enabled, and /api/* served from the real handlers
npm run build            # tsc -b && vite build (also emits dist/sw.js)
npm run typecheck        # BOTH projects — see "Two TypeScript projects" below
npm run lint             # biome check
npm run lint:fix         # biome check --write
npm test                 # vitest run — all suites
npm run test:watch
npm run check:docs       # links resolve, every ADR referenced, numbering gapless
npm run check:worker     # the image and search workers in real Chromium (add -- --network for /api/image)
npm run check:feed       # the feed in real Chromium against the production build (builds first; -- --no-build to reuse dist/)
npm run check:search     # search in real Chromium, same library and phone as check:feed (same flags)
npm run check:backup     # back up, clear the origin, restore, compare, in real Chromium (same flags)
npm run check:modes      # mode editing and boards in real Chromium (same library and flags)
```

Single test file or single test:

```bash
npx vitest run tests/pipeline.test.ts
npx vitest run -t 'refuses to fetch loopback by IP'
```

Verify the CI performance gate locally (§9.1 caps initial JS at 180KB gzipped,
and CI fails the build on it):

```bash
npm run build && cat dist/assets/index-*.js | gzip -9 | wc -c
```

Anything heavy — the job runner, the image worker, Comlink, the picker, image
search, the search screen with its index and worker — is reached only through
dynamic `import()`. After adding a feature,
grep the entry chunk to confirm a lazy module has not been pulled in by a
static import (the Phase 2 LOG entry shows how).

## Two TypeScript projects

`npm run typecheck` runs `tsc -b` (app) **and** `tsc -p tsconfig.api.json`.

- `tsconfig.app.json` — `src`, `tests`, `api`. Has DOM lib.
- `tsconfig.api.json` — `api` only, **no DOM lib at all**. This is a deliberate
  boundary check: `api/` deploys as serverless functions, so a stray `window`,
  `document` or `localStorage` in a route handler must be a type error rather
  than a production crash. Never add DOM to this project to make an error go
  away — fix the handler.

`api/_lib/imagesearch.ts` and `ogparse.ts` are imported by the client too (the
wire contracts are shared). Keep them free of Node and DOM APIs.

Both projects run `strict`, `noUncheckedIndexedAccess` and
`exactOptionalPropertyTypes`. The last one means an optional property must be
*absent*, not `undefined`, so build objects with a conditional spread:

```ts
resolveVisual({ ...base, ...(image ? { image } : {}) });
```

## Architecture

Feature-sliced, not layer-sliced. The parts that need reading across files:

### Storage is four tiers, split by what loss costs

| Tier | Holds | Loss means |
|---|---|---|
| `localStorage` | theme, active mode, session seed | a preference resets |
| IndexedDB (Dexie) | all records + **irreplaceable** image originals | data loss |
| Cache API | derived variants, refetchable remotes, app shell | a cache miss |
| OPFS | unused; export needs no staging (ADR 0011) | — |

`core/storage/settings.ts` is `localStorage` and is **only** for values read
before first paint (the theme is read by an inline script in `index.html`).
Nothing whose loss matters, and never user content.

### Blobs tier by recoverability, behind one synthetic URL

One predicate decides the tier: `isReplaceable(source)` in `core/db/models.ts`.
A shared screenshot or upload exists nowhere else → durable IndexedDB. A
YouTube thumbnail, OG image, Openverse result, or any *derived* variant can be
refetched or recomputed → evictable Cache API. Do not add a second place that
makes this decision.

Every image is addressed `/_kindling/blob/{key}` and resolved by the service
worker, so components render `<img src>` and nothing else — no
`createObjectURL` lifecycle in a virtualised grid. **The service worker
deliberately does not read IndexedDB**: a second Dexie connection competes for
`versionchange` transactions and blocks schema upgrades. The SW serves the Cache
API tier only; the page falls back to a tracked `blob:` URL for durable bytes
(`displayUrl` in `core/storage/blobs.ts`). Full reasoning in ADR 0003.

**Variant keys are unique per image** — `{cardId}/grid-{tag}`, where the tag
hashes the image's identity. Never reconstruct a key from a card id; read it
from `visual.variants`. Fixed keys let a refused enrichment overwrite the bytes
of an image the user had just picked, and they break the Cache API rule that a
key's bytes never change. Pipeline cleanup must never delete `originalKey`.

Eviction reuses the feed's own `lastSeenAt` rather than tracking blob access —
which would mean a write per grid image on the hot scroll path.

### The repository seam

Nothing above `core/db/repo.ts` or `core/db/jobs.ts` imports Dexie. Feature code
uses the `Repository` and `JobQueue` interfaces. This is what makes the deferred
v2 sync a migration rather than a rewrite, and they are narrow on purpose —
exposing Dexie's query builder would leak the engine straight back.

### Schema invariants

These are easy to break and expensive to discover:

1. **`deletedAt` is `number`, `0` (`LIVE`) means live — never `null`.**
   IndexedDB omits a record from an index entirely when the indexed field is
   `null`, so a nullable tombstone makes every live row invisible to
   `where('deletedAt')` — the hottest query in the app. `tests/db.test.ts` has a
   regression test named for this trap.
2. **`Id` uses a custom regex, not `z.string().uuid()`.** Zod's built-in rejects
   version nibble 7, and UUIDv7 is the point (time-sortable, client-generated).
   Do not "fix" this back to `.uuid()`.
3. **A shipped `db.version(n).stores({...})` block is never edited.** Users hold
   data at every previously shipped version. Add a new `version(n+1)` block.
   Adding a *non-indexed* field needs no version bump, but give it a Zod
   `.default()` so old rows still parse (`visualLocked`, `attribution`).
4. **Enum values are never removed.** `JobKind` still carries `thumbhash` and
   `dhash`, which Phase 2 made aliases of `derive-variants`; rows queued by
   Phase 1 must still parse.
5. **Dexie's `between()` excludes its upper bound by default.** Pass
   `true, true` when "due at or before now" is meant.

### Visual resolution

`features/visual/ladder.ts` implements §6.2. F-5 makes it **total** — every path
terminates in a valid visual, and rung 6 (a typeset quote card) cannot fail.
Rules that hold it together:

- **Dimensions are mandatory and known before paint.** Masonry heights come
  from stored aspect ratios (§7.3); a visual without real `width`/`height`
  means cumulative layout shift against a CLS budget of 0.05. That is why
  rungs needing a decode never resolve on the save path.
- **`Repository.setVisual` is the only way to change a visual**, and it takes a
  mode: `user` (the picker, or an explicit replace — always applies, locks the
  card), `auto` (enrichment choosing a *different* image — refused on a locked
  card), or `derive` (variants and hashes for the *same* image — allowed on a
  locked card, refused if the image changed). **The lock is checked inside the
  write transaction.** Enrichment reads a card, spends seconds on the network,
  then writes; a check made before that would let it overwrite a pick made in
  between. Never write `card.visual` through `putCard` from pipeline code.
- **Rung 5 is a picker, never a job.** F-8 forbids assigning a search result
  without the user's tap. Enrichment covers rungs 2–4; the save sheet opens the
  picker over a typeset placeholder when keywords exist (`offersPicker`). See
  ADR 0007.
- **Rung 4 and search candidates must clear the §12.5 quality bar**
  (`features/visual/quality.ts`) and the F-9 guard. A rung 4 image near a
  library image is declined — sites reuse one default OG image everywhere.

Visual selection must be **deterministic** — template, ground colour and seed
all derive from a stable `hashString` of the content, never `Math.random()`.
A card whose appearance changes between renders has no identity, and it must
survive an export/import round trip.

The same rule applies to the feed: §7.1 specifies deterministic
`jitter(seed, cardId)` and §7.2 a seeded `mulberry32` PRNG, because pagination
over a reshuffled list duplicates items across pages. Do not reach for
`Math.random()` anywhere in ranking or visual resolution. The one exception is
`reseed()`, which mints the seed itself.

### The feed (§6.5, §7.1–§7.3)

ADR 0008 has the ranking decisions and the simulation behind them; ADR 0009 has
the layout rules. What holds `features/feed/Feed.tsx` together:

- **Rank once per epoch.** An epoch is (mode, session seed, filters). Entering
  one flushes pending views, snapshots the library, ranks and packs once, and
  pages are slices of that order. Nothing inside an epoch reorders it — not the
  views it records, not enrichment, not a pick. Do not re-rank on a card
  change: §7.2's "no card twice, none skipped" depends on it. `check:feed`
  asserts one `kindling:rank` measure per load.
- **Heights come only from stored ratios** (`visualRatio`), never from a decoded
  image. Each tile is `contain: strict`, which is correct only because its size
  is known before paint. A tile that waits for its image shifts its column.
- **Never re-pack a tile at or above the viewport.** A late ratio change
  (enrichment, a pick) is applied only to a card wholly below it, which
  `tests/masonry.test.ts` proves moves nothing above. A tile on screen keeps its
  box until the next epoch.
- **Dexie rows are raw, so Zod defaults do not apply on read.** A field added
  later with `.default()` — `openCount`, `visualLocked`, `seedRevision`,
  `attribution` — is *absent* on rows written before it existed. Read it as
  `card.openCount ?? 0`; the type says `number` and the row says `undefined`.
- **Visibility is geometry, not observers.** The virtualiser, dwell-based views
  (`seen.ts`) and arrow-key neighbours all query the packed layout. Do not add
  an `IntersectionObserver` per tile.
- **Views never write on the scroll path.** A view is ≥60% of a tile resting for
  1s; views batch into one transaction every 4s and on `pagehide`.
- **A focus request is honoured once.** Closing the card view returns focus to
  its tile. When that effect re-ran on each new layout, every pull-to-refresh
  scrolled the page ~240,000px back to a card closed earlier. A mounted tile is
  focused directly, because re-activating the active tile causes no render.
- **MMR's cache must not change its output.** `core/algo/mmr.ts` caches
  similarities, and `tests/ranking.test.ts` holds it to an uncached reference.
  Change MMR's order only on purpose, and re-run the Wander simulation
  (`TUNE=1 npx vitest run tests/wander.test.ts`) when you do.

### Search (§6.7, §7.5)

ADR 0010 has the index's lifetime and the measurements; the Phase 4 LOG entry
lists the PRD gaps it answers. What holds `core/algo/search.ts`,
`core/workers/search-*` and `features/search/` together:

- **The index is rebuilt per session, on first use, and never persisted.**
  `LibrarySearch` starts the worker when search opens, not at boot. Cloning a
  built index costs more than building it, so a stored one would load slower
  and need invalidating on every tokenizer change. Do not add a postings table.
- **It is kept current by diffing the whole library, not a change list.**
  `Repository.observeLibraryChanges` (Dexie's `storagemutated`) only marks it
  dirty; the next query reads every live card's projection and `sync` upserts
  what changed and drops what is gone. Not an `updatedAt` watermark: `saveCard`
  stamps before its awaits, so a concurrent write moves the watermark past a
  save that has not committed, and that card is never indexed.
- **The worker never opens Dexie** (the SW and image worker rule). The page
  reads and sends projections. Every worker call races the worker's `error`
  event, and `LibrarySearch` falls back to `inlineEngine()` once per session.
- **Ranking is exact, and tests hold it to references.** BM25F with weights
  3/2/1 (keywords, title, note), Lucene's non-negative IDF, the last term a
  prefix while the query ends inside a word, and a trigram fallback only for a
  term with no exact or prefix match. Ties break on `hashString(id)`, never
  recency — search must not become F-16's reverse-chronological list.
  `tests/search.test.ts` compares against a brute-force BM25F and a rebuild.
- **Search spans the whole library** and ignores the active mode's filters.
  **A result is not a view**; opening one is, through `markOpened`.
- **A result set replaces the grid; it never rearranges it.** `ResultsGrid` is
  keyed by result generation. Tiles are placed with `transform`, which the
  Layout Instability API does not count, so a sliding tile is a jump CLS never
  records.
- **The query reaches the URL through `replaceState`, not the router**, so a
  keystroke does not re-render the feed underneath.
- **Never show a modal dialog over another without a user action.** A modal
  `<dialog>` is a close watcher; one shown without user activation joins the
  previous group, and one Escape or Android Back closes the whole group. On a
  direct load of `/card/{id}?from=search` that closed the card and search
  together, so `SearchScreen` defers `showModal()` while a card is above it.
  `check:search` asserts the rule for every `showModal()` in its run.
- **F-18 holds here:** no result count, on screen or announced.

`check:search` measures latency from the input event's `timeStamp` to results
painted (`kindling:search-render`). It has no Event Timing: under CDP input,
Chrome reported thousands of phantom keydown entries with `startTime` 0.

### Backup (§9.4)

ADR 0011 has the format, the merge and what a restore refuses. What holds
`core/algo/zip.ts`, `features/backup/` and `Repository.importRows` together:

- **A backup is one ZIP: `kindling.json` first, then `images/{key}.{ext}`.**
  Keys are the storage keys cards already name, so a restored visual is never
  rewritten. `zip.ts` writes STORE only and reads STORE and DEFLATE. There is
  no ZIP64: an archive over 4GB or 65,534 entries is refused, never written.
- **Nothing is staged.** Export composes one Blob from the stored Blobs and
  reads them only for the CRC; restore slices the chosen File. Do not copy the
  pictures into an ArrayBuffer to build an archive.
- **A restore refuses whole, before writing anything**: the container, each
  entry's CRC and declared size (under ceilings, checked while inflating), the
  schema, then consistency — every picture belongs to a card that names it,
  under that card's own key prefix, at the path its key derives, with bytes
  that sniff as the declared raster type. SVG is not a backup type. Pictures
  are written before rows, and deleted if the rows are not.
- **Rows merge by id inside `importRows`' transaction.** The later `updatedAt`
  wins, a tie keeps the stored copy, nothing is deleted, and seeded modes also
  match by name. The policy is `features/backup/merge.ts`, pure and synchronous
  because it runs inside the transaction; `tests/backup.test.ts` property-tests
  that it is idempotent and converges.
- **A restore never queues `enrich`.** A restored card must look as it did, so
  only `derive-variants` and `ocr` are queued, for cards holding originals.
- **Tiers on restore follow the save path**: an original from a source
  `isReplaceable` rejects is durable, every variant evictable (`isDurableKey`).
  Cleanup never deletes an original.
- **Card links and remote-image URLs are `HttpUrl`.** `z.string().url()`
  accepts `javascript:`, and a backup is untrusted input that reaches an `href`.
- **Bump `ExportBundle.version` when the bundle gains a field or a table**, and
  keep restore accepting every earlier version: a user's oldest backup must
  still restore. Zod strips unknown keys, so without the bump an older app would
  restore a newer backup and silently drop what it cannot parse. A new table of
  user data is in no backup until it is added to the bundle.

`npm run check:backup` drives the Backup screen in Chromium over the feed
check's library, and compares every row and every picture's SHA-256 per tier.
Extend it when the bundle gains a table.

### Modes and boards (§5, F-19, F-20)

ADR 0012 has the decisions. What holds `features/feed/modes.ts`,
`features/feed/ModeEditor.tsx`, `features/boards/` and `core/db/seed.ts`
together:

- **A mode is found by its seed lineage, never by its name.**
  `seedNameOf(mode)` — `seedName`, else the name while the row is still seeded
  — is what seeding, the default-mode lookup, the `?mode=wander` shortcut and
  the backup merge all match on. Matching on the name alone makes the next boot
  seed a second Wander beside a renamed one.
- **Any edit clears `isSeeded` and stamps `seedName`.** `seedModes()` upgrades
  a seeded row in place when `SEED_REVISION` moves, which would overwrite the
  user's tuning. The row keeps its id, palette and tag weights.
- **An unchanged save is not an edit.** `editMode` returns *the same object*, so
  the feed's epoch (ADR 0008) does not change and nothing re-ranks. A real
  retune is one new object and so exactly one new epoch.
- **`deleteBoard` strips in one transaction.** The board is tombstoned and its
  id taken off every card and out of every mode's filters, each row stamped
  later than the copy it replaces so ADR 0011's last-writer-wins merge carries
  the removal. The cards stay: a board is an album, not a container.
- **A mode with no filters left widens to the whole library**, never an empty
  feed.
- **The last live mode cannot be deleted**, checked *inside* the transaction,
  like `setVisual`'s lock.
- **Names are unique ignoring case and capped** (`checkName`, with `except` for
  the row being renamed); renaming a board keeps its palette.
- **Bump `BUNDLE_VERSION` when a table gains a field** — `Mode.seedName` took
  it to 2 — and keep restore accepting every earlier version.

### The image pipeline (§7.7)

ADR 0006 has the full reasoning. The load-bearing rules:

- **The queue uses leases.** A claimed job is `running` with `runAfter` as its
  lease expiry, and an expired lease is claimable again. There is no boot-time
  recovery sweep: with two tabs open, a sweep resets a job another tab is
  running. Consequently **every handler must be idempotent.**
- **The runner is on the main thread; the compute is in the worker.** Do not
  open Dexie inside a worker, for the same reason the SW does not.
- **The worker returns outcome unions, never throws** across the boundary.
  Error classes do not survive structured clone.
- **Classify failures by what a retry would achieve:** network and 5xx retry
  with backoff; 4xx and undecodable bytes fail; offline, HTTP 429 and
  not-yet-handled kinds are *deferred* with the attempt refunded. A 429 retried
  with backoff lands inside the same rate-limit window and burns every attempt.
- **The runner is started by a dynamic import after boot** (`features/visual/
  start.ts`). Without OffscreenCanvas it does not start; jobs wait, and every
  card already has a valid visual.

### `core/algo/`

Pure functions: dHash, k-means, ThumbHash encoding, variant geometry, retry
backoff, the F-9 selector, `mulberry32`, `hashString`, ranking, MMR, masonry
geometry, and search's tokenizer and BM25F index. No I/O, no framework imports, property-tested with
`fast-check` in `tests/algo.test.ts`. Keep it that way; it is what makes the
interesting parts of this codebase reviewable.

dHash is compared as two uint32 halves, not a BigInt — measured 143× faster on
a 2,000-hash scan. The final 9×8 reduction is an exact area average in pure
code; do not replace it with a single canvas `drawImage`, which aliases.

### Testing what Node cannot run

Pipeline decisions are tested in Node against a fake worker
(`tests/pipeline.test.ts`). The worker itself — OffscreenCanvas, encoder
support, whether dHash survives real resampling — runs only in a browser, so
`npm run check:worker` drives Chromium over the DevTools protocol, and CI runs
it. Three Phase 2 bugs were invisible to the faked tests and caught only by
driving the real app in Chrome: a 406 from Openverse, a search timeout, and the
limiter throttling the picker. Do the same before calling a network-facing
feature done.

`npm run check:feed` does this for the feed, against the production build. It
seeds 2,000 cards through raw IndexedDB and the Cache API, emulates a phone
(412×915, DPR 2.625, touch, 4× CPU — an approximation of a mid-tier Android, not
one) and drives it over the DevTools protocol. It loads the app's own schema and
ranker through Vite's SSR loader, so seeded rows parse like saved ones and the
expected order is computed in Node; Chromium must match it. Its first runs found
two focus bugs and a missing favicon that 249 unit tests had passed. CI gates its
deterministic checks and only reports frame timing, which a shared runner cannot
measure. Extend it when you add an interaction to the feed.

`npm run check:search` does the same for search, over the same library and
phone, sharing `scripts/lib/library.mjs` and the CDP session in
`scripts/lib/cdp.mjs`. Expected results come from the app's own `search.ts` run
in Node. Its first runs found a close-watcher bug that closed two dialogs with
one Escape. The 4× throttle does not reach a worker (ADR 0010), so worker
timings in either check are unthrottled.

## Security — `api/`

`api/` holds three routes — `metadata.ts` (the scraper), `image.ts` (the proxy)
and `images.ts` (keyword search) — and **no user data**, which §8 makes an
architectural guarantee rather than a policy. Do not add storage there.

The metadata scraper is the only meaningful attack surface (§9.3). The control
that actually stops SSRF is the custom socket `lookup` hook in
`api/_lib/ssrf.ts`, which validates **at connect time**. Validate-then-fetch
re-resolves the hostname and is defeated by DNS rebinding, so:

- Never replace the `node:http` + `lookup` approach with `fetch`/`undici` —
  they do not expose the hook, and the hook is the control. The search route
  uses it too, even though its host is fixed: one outbound path to audit.
- All routes must stay on the **Node runtime**. Edge has no DNS.
- Redirects are followed manually and re-validated per hop. Automatic following
  redirects straight to the cloud metadata endpoint.
- `BlockedRequestError` has two messages. `reason` is for server logs and may
  name the address; `publicMessage` must never leak one, or the endpoint becomes
  a port scanner. A blind SSRF is still an SSRF.
- SVG is excluded from the image proxy allowlist. It can carry `<script>`, and
  proxying makes it same-origin — stored XSS against the origin holding the
  whole library.
- **The content-type allowlist is the gate; `Accept` is only a preference.** The
  proxy sends a browser-style `Accept` because Openverse answers an image-only
  list with 406.
- **A non-2xx upstream is never served as a success.** An error body cached as
  `immutable` is permanent.
- Per-call `timeoutMs` exists for known-slow upstreams only (search: 15s).

Everything scraped or searched is Zod-parsed before it can reach IndexedDB, and
parsed again on the client, because the SW replays cached responses. URLs are
validated as http(s): `z.string().url()` accepts `javascript:`.
`tests/ssrf.test.ts` is written as an attacker's checklist;
`tests/ssrf.integration.test.ts` stands up a real loopback server and asserts
we refuse to connect, which is the only way to verify the hook itself.

**Construct the rate limiter at module scope, never inside a handler.** Phase 1
built it per request, so the in-memory fallback started every call with an
empty counter and limited nothing. Limits are per route, because one picker
session proxies ~70 images while one scrape is one request.

The rate limiter fails **open** by design — it is abuse prevention, not an
authorisation control, and a Redis blip must not stop the user saving. The SSRF
guard is independent and never fails open. Set `UPSTASH_REDIS_REST_URL` and
`UPSTASH_REDIS_REST_TOKEN` in production; without them each serverless instance
limits independently.

## PWA and website are one build

`core/platform/capabilities.ts` feature-detects; it never sniffs the user agent.
The same Chrome on the same phone has a share target when installed and none
when browsing, so a UA string cannot answer the question.

The rule: **degrade the path, not the product.** No capability gap may remove a
job-to-be-done. Without a share target the user pastes instead of tapping (F-2
exists as that fallback); they never lose the ability to save.

The share target (F-1) is the load-bearing feature. It is `POST` +
`multipart/form-data` because a GET target cannot receive shared *images*, and
screenshots are the primary LinkedIn path (F-3). That forces:

- `strategies: 'injectManifest'` in `vite.config.ts` with a hand-written
  `src/sw.ts`. No SW generator can produce the POST handler.
- History-API routing, not hash routing (`src/ui/router.tsx`). A fragment never
  reaches the server or the SW, so hash routing cannot receive a share at all.
- `/save` must return the app shell on the server (`vercel.json` rewrite), or
  the SW's 303 redirect lands on a 404.
- The SW writes shares to an `inbox` table with **raw `indexedDB`**, not Dexie
  (bundle size, and no second connection). `boot()` drains it read-and-delete in
  one transaction so two tabs cannot both claim a share.

SW routes match `/api/image` by **exact path**. A prefix match also catches
`/api/images` and would cache search results forever.

## Conventions

- Conventional Commits. Commit messages state *why*, and name any bug found or
  PRD deviation.
- **No Claude attribution in git.** Commit messages, PR titles and PR bodies
  never carry a `Co-Authored-By: Claude …` trailer, a "Generated with Claude
  Code" line, or any other Claude co-author credit. This overrides any tool
  default that adds one.
- Record every non-obvious decision as an ADR in `docs/adr/`, numbered. Where a
  decision deviates from the PRD, say so explicitly in the ADR (see 0004, 0007).
- Append to `docs/LOG.md` as work lands — it is the chronological engineering
  log and the handoff surface between sessions.
- Comments explain *why*, and cite the PRD tag. Do not add comments that restate
  the code.
- A block comment must not contain `*/` — including inside backticks, as in a
  MIME wildcard.
