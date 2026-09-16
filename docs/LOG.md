# Engineering log

Chronological record of what was built, what broke, and what was decided.
Newest entries at the top. Decisions that outlive a single session graduate to
an [ADR](./adr/); this file is the narrative and the handoff surface.

Conventions for entries: state what changed, what was *verified* (with numbers),
what was deliberately deferred, and any deviation from
[the PRD](../kindling-prd%20%281%29.md).

---

## 2026-09-16 — Phase 5, part 2: mode editing (F-19, F-20) and boards (§5)

**Status** complete; `check:modes` 23/23, and `check:feed` 30/30,
`check:search` 35/35 and `check:backup` 20/20 re-run on this build; 373 tests
(+1 skipped), both typecheck projects, biome and `check:docs` clean · **ADR**
[0012](./adr/0012-mode-editing-and-boards.md) (seed lineage, album semantics
for boards, what a restore does to an edited seed)

### Agreed before building

The decisions in ADR 0012 were taken while building and confirmed afterwards,
one by one: album semantics for deleting a board, an edited seeded mode in a
backup tombstoning this device's untouched copy of that seed, and the stale
board id after a restore recorded as a known gap rather than fixed now.

### Problems found in the PRD

1. **F-19 gives four modes and no way to change one.** Renaming, retuning and
   deleting are unspecified, and Phase 3 shipped modes that could only be
   created. The editor is the answer; what it does to a *seeded* mode is ADR
   0012's first decision.
2. **Seeding matched modes by name.** Nothing in the PRD says what a rename
   means, and the answer could not be "nothing": the next boot seeded a second
   Wander beside the renamed one. `Mode.seedName` carries the lineage.
3. **§5 names boards and says nothing about deleting one.** Album semantics
   (the cards stay) follows Google Photos and Apple Photos, and makes a delete
   unable to lose content.
4. **A mode filtered by a board the user then deletes** is unspecified. It
   widens to the whole library: an empty feed is indistinguishable from a
   broken one.
5. **§9.4 says nothing about a backup meeting a device whose seeds differ.**
   Ids differ per device, so merge-by-id alone leaves "Drift" beside "Wander".

### Built

| Area | Files |
|---|---|
| Lineage | `core/db/models.ts` (`Mode.seedName`, `BUNDLE_VERSION = 2`), `core/db/seed.ts` (`seedNameOf`, seeding and upgrades by lineage) |
| Repository | `core/db/repo.ts` — `setCardBoards`, `deleteBoard`, `deleteMode`; `putMode`/`putBoard` now parse and queue the outbox |
| Rules | `features/feed/modes.ts` — `checkName` with `except`, `editMode`, `canDeleteMode`; `features/boards/boards.ts` — naming, `newBoard`, `renameBoard` |
| Merge | `features/backup/merge.ts` — an edited seeded mode replaces this device's untouched copy of the same seed |
| Screens | `features/feed/ModeEditor.tsx` (rename, five sliders, filters, delete), `features/boards/BoardsScreen.tsx` at `/boards`, `features/feed/sheetParts.tsx` (shared chips and tri-states), and boards in `ViewSheet.tsx` and `CardView.tsx` |
| Browser check | `scripts/check-modes.mjs`, `npm run check:modes`, and a CI step after backup |

### Verified

- **373 tests across 20 suites** (+1 skipped): 19 new in `tests/modes.test.ts`
  covering editing, seeding after an edit, deleting modes and boards, and the
  restore of an edited seeded mode. `tests/backup.test.ts` asserts against
  `BUNDLE_VERSION` and holds a version 1 bundle still restoring.
- **`check:modes` 23/23** in Chrome 152 on the emulated phone, over the feed
  check's 2,000-card library: the editor replacing the view sheet as the one
  open modal, a rename and retune reaching IndexedDB with `isSeeded` cleared
  and `seedName` kept, exactly one new epoch, a reload seeding no second
  Wander, a board made from the card view narrowing the feed to its two cards,
  a mode saved from that view filtering by the board, a rename keeping the
  palette, and a delete leaving both cards in the library and both the mode's
  filters and the feed working.
- **The three existing browser checks re-run on this build**: `check:feed`
  30/30, `check:search` 35/35, `check:backup` 20/20 — the last one matters
  because the bundle is now version 2 and every mode carries `seedName`.
- **Initial JS** 140,159 bytes gzipped (+1,110) against the 180KB budget. The
  editor, the Boards screen and the shared sheet parts are lazy chunks, and
  `check:modes` asserts none of them loads with the feed.

### Bugs found

1. **`check:modes` tapped empty space below Save, on its first ever run.** The
   editor reads keyword suggestions from the library after it opens, so the
   chips landed *after* the rect was measured and pushed the button 160px down
   the sheet; the tap hit nothing, and four checks failed with the mode
   unedited. `tapOn` now measures until two measurements agree and the point is
   on screen, and scrolls with `block: 'center'` rather than `'nearest'`, which
   left the button flush with the viewport edge. This is the class of bug the
   browser checks exist for: 373 unit tests all passed with it present.
2. **`putMode` and `putBoard` wrote unparsed rows and queued no outbox entry**,
   unlike every other write. Both now parse and enqueue inside a transaction.

### Not verified, or deferred

- **Nothing has run on a real phone**, including the two new items in the
  checklist (a renamed Wander surviving a reinstall; a board made, filtered by
  and deleted).
- Tag weights are not editable.
- A restore can still bring back a card naming a board deleted here; ranking's
  `board:` tag and the `boardCount` prior count the stale id. Recorded, not
  fixed (ADR 0012).
- A restored board whose name collides with a different board is not renamed.
- No undo for deleting a mode or a board.
- Carried over: OCR, on-device embeddings and the sync scheme (Phase 6, ADR
  0002); Openverse credentials, Upstash in production, F-4 title enrichment.

---

## 2026-09-13 — Phase 5, part 1: backup (export and import, §9.4)

**Status** export and import complete; `check:backup` 20/20 on two consecutive
runs; `check:feed` 30/30 and `check:search` 35/35 on the new build; 353 tests,
both typecheck projects, biome and `check:docs` clean · **ADRs**
[0011](./adr/0011-backup-is-one-zip-merged-by-id.md) (the format, the merge,
what a restore refuses)

### Agreed before building

Asked at the start of the phase: export and import first, as §9.4 makes them
the backup story; the manifest icons checked rather than redrawn; and the run
on a real Android phone left to the user, since there is no device here.

### Problems found in the PRD

1. **"A single JSON bundle plus an image folder" cannot leave a browser as a
   folder on a phone.** Android has no directory picker. One ZIP holds both;
   unzipped, it is exactly the bundle and folder §9.4 describes (ADR 0011).
2. **What a backup holds is unspecified.** Live cards, boards and modes, and
   every stored picture from both tiers. Not tombstones, jobs, the §7.2 shown
   list, the outbox or localStorage settings. Variants go in because for a
   remote image they are the only copy of the picture the card was drawn with.
3. **What a restore does to an existing library is unspecified.** Merge by id:
   the later `updatedAt` wins inside the write transaction, a tie keeps the
   stored copy, nothing is deleted, and seeded modes match by name too, since
   every device seeds its own under its own ids.
4. **§9.3 names the scraper as the only attack surface; "importable on any
   device" adds a second.** A restore refuses an archive whole on its container,
   CRCs, declared sizes, schema, key scoping, derived paths and sniffed types,
   before writing anything.
5. **Enrichment can change a restored card's picture**, against "appearance
   survives the round trip". A restore never queues `enrich`.
6. **F-13's "rasterise via satori only on export"** is a different export,
   sharing a card as an image. Not built.
7. **`ExportBundle` existed in `models.ts` with no writer**, mapping key to path.
   It now maps key to path, type and size; no bundle had ever been written.
8. **CLAUDE.md flagged OPFS as the staging tier.** Nothing needs staging: the
   export composes one Blob from the stored Blobs, and restore slices the File.

### Built

| Area | Files |
|---|---|
| ZIP container | `core/algo/zip.ts` — CRC-32, a STORE writer that plans headers around Blobs it never reads, a STORE and DEFLATE reader that trusts the central directory; no ZIP64 |
| Bundle rules | `features/backup/bundle.ts` — keys a card names, key scoping, the tier predicate, derived paths, type sniffing, consistency |
| Merge policy | `features/backup/merge.ts` — pure, run inside `Repository.importRows` |
| Export, restore | `features/backup/export.ts`, `restore.ts` |
| Screen | `features/backup/BackupScreen.tsx` at `/backup`, linked from the view sheet beside Diagnostics; two taps to save, Web Share offered where files can be shared |
| Schema | `HttpUrl` for `Card.url` and `remoteUrl`; `BackupImageMime`; `ExportBundle.images` |
| Browser check | `scripts/check-backup.mjs`, `npm run check:backup`, and a CI step after search |

### Verified

- **353 tests across 19 suites** (+1 skipped): 21 new in `zip.test.ts`, 46 in
  `backup.test.ts`. The ZIP reader and writer round-trip arbitrary entries;
  Info-ZIP's `unzip -t` verifies an archive the writer produced; the reader
  reads what `zip` streams to a pipe — DEFLATE, with data descriptors. The merge
  policy is property-tested to write exactly the newer rows, to find nothing
  the second time, and to converge when two devices restore each other's
  backups.
- **Mutation testing.** Thirteen deliberate bugs in the backup code, each run
  against the tests. The first pass caught eleven. One survivor was an
  equivalent mutant: export parsed every row and then parsed the bundle, which
  parses the rows again, so the first parse was deleted. The other was a real
  gap: nothing tested that a replaced copy's original survives when the newer
  copy no longer names it, so a test was added. Second pass: 13/13. One
  mutation in the browser — every restored picture stored as durable — failed
  three checks of `check:backup`, which is the tier split Node cannot see.
- **`check:backup` 20/20, twice**, in Chrome 152 on an emulated phone: the
  2,000-card library with 2 boards, a mode of the user's and 1,227 pictures
  (26 originals, 1,201 variants) backed up through the screen, downloaded,
  the origin cleared, the file restored through the file input. Every card row
  identical, every picture's SHA-256 identical in its own tier, the service
  worker serving a restored variant, nine cards drawn identically, and a second
  restore changing nothing. Archive 139.6MB, bundle 2.16MB. Export 6.9s and
  7.2s, restore 9.8s and 10.5s, at 4× CPU throttle on synthetic pictures with a
  median of 110KB; reported, not gated.
- **Initial JS** 139,049 bytes gzipped (+404); the backup screen, ZIP code and
  merge are a 6.5KB lazy chunk, and `check:backup` confirms none of it loads
  with the feed.
- **Icons.** `maskable-512.png` is byte-identical to `icon-512.png`. Decoded,
  the mark's farthest pixel is 192.5px from centre against the maskable safe
  zone's 204.8px radius, and 72.5px against 76.8px at 192. The ground is
  #0b0b0f, the manifest's background and theme colour. The icons stand.

### Bugs found

1. **The equivalent mutant above**: a redundant parse on the export path.
2. **The untested original above.**
3. **TypeScript 5.9 types `Uint8Array` over `ArrayBufferLike`**, which is not a
   `BlobPart`. The archive planner types its headers `Uint8Array<ArrayBuffer>`.
4. **`Card.url` accepted `javascript:`.** Unreachable before now: every URL
   came through `parseUrl`. A backup is the first input that could carry one
   into an `href`.

### Not verified, or deferred

- Nothing has run on a real phone: not the share target, not the Back gesture,
  not a download or a restore of a backup there.
- Export and restore times on real pictures, and memory use beyond a 140MB
  archive.
- The Share button: headless Chrome does not exercise `navigator.share`.
- ZIP64. A library of ~1MB screenshots reaches 4GB near 3,500 cards; the
  refusal says why.
- A restored card saved before its enrichment ran stays unenriched.
- The manifest has no `id` (it defaults to `start_url`) and no `screenshots`,
  which Chrome on Android uses for its richer install sheet. Unchanged.
- Mode editing and the boards UI: not started.

## 2026-09-12 — Phase 4: search

**Status** complete 2026-09-13: algorithms, worker and UI built; `check:search`
35/35 locally on three consecutive runs and in CI on the Ubuntu runner;
`check:feed` 30/30; `check:worker` 21/21; 286 tests, both typecheck projects
and biome clean · **ADRs**
[0010](./adr/0010-search-index-rebuilt-in-a-worker.md) (the index's lifetime)

### CI ran for the first time

The repository had no remote, so no commit had ever been through CI. It is now
the private repository `pranikaK17/kindling`.

Before the first push, the Claude co-author trailers on the first three commits
were removed, as CLAUDE.md requires; the file trees are byte-identical to the
originals and the hashes this log cites were updated.

The first run passed everything but one check of `check:feed`, 29/30: **the
20,000px scroll moved 0px**. A probe on the Ubuntu runner found why. Chrome
152's `Input.synthesizeScrollGesture` with a touch source sends a `touchstart`
and no `touchmove` there, at any device scale factor and start point, with or
without touch emulation; mouse and default sources scroll 2,880px, as on macOS.
A drag dispatched move by move does scroll on the runner (2,435px) and is still
touch. `check-feed.mjs` now tries one synthesized stroke and falls back to the
drag when the page did not move, and reports which input it used;
`--touch-drag` forces the fallback locally. 30/30 on both paths on macOS, and
30/30 in CI, where the runner ranked in 84.8, 84.4 and 116.6ms — against 68.6,
57 and 81.6ms one run earlier on the same kind of runner, which is why CI
reports timing rather than gating it.

### Problems found in the PRD

1. **§7.5 gives no IDF, and the textbook one goes negative.**
   Robertson–Spärck Jones IDF is below zero for a term on more than half the
   cards, which in a small library ranks a matching card below one that does
   not match. Lucene's `ln(1 + (N − df + 0.5)/(df + 0.5))` is used.
2. **"Keywords > title > note" names no method.** A BM25 score summed per field
   saturates each field apart, so a term once in every field beats a term
   repeated in the keywords. BM25F is used: weights 3, 2, 1, and no length
   normalisation for keywords, which are one or two words by design.
3. **The typo fallback is unspecified**: when, against what, with what
   threshold. Trigrams are over the vocabulary, with pg_trgm's padding and
   default threshold of 0.3, and only for a term with no exact or prefix match.
4. **Prefix matching is not mentioned** and matters more than typos: typing
   "octo" must find "octopus". The last term is a prefix while the query ends
   inside a word. No stemming — an English stemmer mangles every other language.
5. **Tokenising is unspecified.** NFKD, accents stripped from Latin, Greek and
   Cyrillic only, case folded, possessives dropped, a word being a letter or
   digit followed by letters, marks and digits so an abugida word is not cut at
   each vowel sign. Scripts written without spaces come out a run at a time.
6. **"Build at boot" leaves updates undefined**, and competes with the feed's
   first epoch. ADR 0010: rebuilt on first use, synced by diff.
7. **OCR text is promised to the index (F-3, §7.7)** but OCR does not exist; the
   projection has room for it. URLs are not indexed: their tokens are tracking
   parameters and ids.
8. **Search against the active mode is undefined.** To decide: whole library.
9. **Whether a result counts as a view is undefined.** To decide: it does not;
   opening one does, through `markOpened`.
10. **F-18 applies to search**: no result count.
11. **Ties need an order.** `hashString(id)`, not recency, so search does not
    become F-16's reverse-chronological list. To confirm.
12. **Multiple terms: any, ranked**, not all. F-7's intersection is for image
    search; for recall, a half-remembered second word must not lose the card.
13. **"Index build is O(total tokens)" is true and not the cost that matters.**
    Reading the library and starting a worker are.

### Built so far

| Area | Files |
|---|---|
| Tokenizer | `core/algo/tokenize.ts` |
| Index, BM25F, prefix, trigram fallback | `core/algo/search.ts` — plain Maps and arrays, integer lengths and document frequencies |
| Engine | `core/workers/search-engine.ts` — `sync` by diff, `query`; `inlineEngine()` fallback |
| Worker and client | `core/workers/search.worker.ts`, `search-client.ts` — Comlink, calls race the worker's `error` event |
| Library glue | `features/search/library.ts` — `LibrarySearch`: dirty flag, one shared sync, fallback once |
| Change signal | `Repository.observeLibraryChanges`, on Dexie's `storagemutated` |
| Browser check | `tests/browser/search-check.html`, driven by `check:worker` |

### Verified

- **285 tests across 17 suites** (+1 skipped), both typecheck projects and biome
  clean. New: 24 in `search.test.ts`, 10 in `search-library.test.ts`, 1 in
  `db.test.ts`.
- The index agrees with a brute-force BM25F computed from the cards; random
  sequences of saves, edits and deletions answer every probe query exactly as a
  rebuild does; the index survives structured clone.
- **Eight deliberate bugs were each caught by at least one test**: lengths not
  subtracted on delete, the negative IDF, stale trigrams, no tie-break, summed
  expansions, fuzzy matching despite an exact one, no accent folding, and an
  edit that keeps the old entry.
- `check:worker` 21/21 in Chrome 152: the worker answers 120 queries exactly as
  the main thread does, an unchanged re-sync changes nothing, and after a save,
  edits and deletions it agrees with a fresh build. Numbers are in ADR 0010:
  219ms to build 2,000 cards on a 4×-throttled main thread, queries p95 4.4ms
  round trip.

### Bugs found

1. **CDP's CPU throttle does not reach a worker** (measured 4.06× on the main
   thread against 1.01× in a worker; the worker target refuses the command). A
   worker build "under 4× throttle" would have been an unthrottled number
   reported as a throttled one. The build is also timed on the throttled main
   thread.
2. **The synthesized touch scroll does nothing on the Ubuntu runner** (above).
3. **My first test of "a term counts once per card" could not tell max from
   sum.** It was rewritten, then failed against correct code: my hand arithmetic
   assumed a term on one card that was on two, so its IDF was 0.18, not 0.69.
   With every term on one card it separates the two, and the summing mutant
   fails it.
4. **Destructuring `releaseProxy` from a dynamic `import('comlink')` widens its
   unique symbol type to `symbol`**, which cannot index the proxy. Read from the
   module namespace instead.
5. **On a direct load of `/card/{id}?from=search`, one Escape closed the card
   and search together** and landed on `/`. The checkpoint's hypothesis, that
   lazy chunks decide which dialog is on top, was wrong. Probed in Chromium,
   unthrottled and at 4×, three runs and two: search called `showModal()`
   first, the card second, the card won the hit test and held focus, every
   time. The cause is the HTML close-watcher rule: a modal dialog shown
   without user activation joins the previous close-watcher group, and a close
   request (Escape, or Back on Android) closes a whole group. Both dialogs
   were shown during page load, so one Escape fired a non-cancelable `cancel`
   on the card, then on search, whose `onClose` left to `/`. Opened from a
   result, the card follows Enter or a tap and gets a group of its own, which
   is why the in-session path always passed. `SearchScreen` now defers
   `showModal()` while a card is above it. `check:search` records every
   `showModal()` and asserts that none shown over another modal lacked user
   activation; against the unfixed build it failed on exactly this show
   (32/35, with the two direct-load checks).
6. **`check:search`'s Event Timing figures were Chrome's phantoms, and the
   metric is gone.** Dumped: 9,566 entries over 16ms on the last document,
   9,354 of them `keydown` for about 50 keys sent. 9,307 had `startTime` 0,
   processing start and end in the same millisecond at 20.49s, a distinct
   `interactionId` each, and a duration of 74,172,968ms — the machine's
   uptime, which is why the figure grew between sessions (65.5M at the
   checkpoint). Passing `timestamp` to `Input.dispatchKeyEvent` changed
   nothing, and two standalone probes with the check's emulation and throttle
   produced no phantoms, so the trigger is not identified. Filtering them out
   would still report numbers from a path shown to misbehave. Search latency
   stays measured, from the input event's own `timeStamp` to results painted,
   by `kindling:search-render`.

### The search UI

| Area | Files |
|---|---|
| Entry | `FeedScreen.tsx` — a Search button and the `/` shortcut in the header; no counts (F-18) |
| Screen | `features/search/SearchScreen.tsx` — a modal `<dialog>` over the inert feed, at `/search?q=…`; the query is mirrored with `replaceState`, so typing does not re-render the feed |
| Results | `features/search/ResultsGrid.tsx` — the feed's `Tile` and masonry geometry in the dialog's scroll container; remounted per result set; no views |
| Card | the feed's `CardView`, at `/card/{id}?from=search&q=…`, so Back returns to the same results |
| Shared | `pageFrom` moved from `Feed.tsx` into `core/algo/masonry.ts`; `LibrarySearch.cardFor` |

Designed in from reading the code rather than found by the browser, and then
verified by it:

- **The feed's focus return would have fired for a card opened from search**,
  focusing a tile hidden behind the dialog and scrolling the page to it — the
  Phase 3 bug in a new place. `FeedScreen` routes the return by where the card
  was opened.
- **Tiles are placed with `transform`, which the Layout Instability API does not
  count.** A result that slid between result sets would be a jump CLS never
  records, so the grid remounts per result set and `check:search` compares
  tile rectangles as well as CLS.
- **A focus-return request that outlived the grid** would pull focus off the
  search field on the next keystroke; the grid reports it used, and the parent
  clears it.

### `check:search`

`scripts/check-search.mjs`: the production build, the same seeded 2,000 cards
and emulated phone as `check:feed` (the library moved to `scripts/lib/library.mjs`
byte for byte; `check:feed` 30/30 after the move), expected results computed in
Node by the app's own `search.ts`. First run, Chrome 152 on macOS, main thread
throttled 4× (the worker is not): **33/34**. After bugs 5 and 6 above:
**35/35 on three consecutive runs**, the new check being the close-watcher
assertion.

Passing: nothing search-related loads before search opens, and the
`SearchScreen` chunk and search worker do once it does; `/` opens search with
the field focused; results for exact, typo (`lighthose`), number (`seed 1234`,
all 2,000 cards) and prefix (`embe`) queries match Node's order; zero layout
shift including shifts that followed input, and tiles that do not move; F-18 on
home and search; the keyboard path — field to grid, arrows, Enter to
`/card/{id}` over the results, Escape back to the same tile, ArrowUp to the
field, Escape clears, Escape closes and focuses the Search button; the feed
underneath keeps its scroll position, order and single ranking; result cards
gain no views and an opened one gains exactly one open; touch; a card saved
through the save screen is found by the next search, the index re-syncing with
one changed card; reload on `/search?q=`; a direct load of a card opened from
search shows the card as the one modal dialog, and Escape lands on the results
focused on that card; every dialog shown over another in the run follows a
user action; no page errors.

| Measure | Checkpoint run (33/34) | Final, third consecutive 35/35 |
|---|---|---|
| First use: IndexedDB read and projection (throttled) | 45.6ms | 42.6ms |
| First use: index 2,000 cards in the worker (unthrottled) | 24.3ms | 23.1ms |
| First use: total sync | 80.5ms | 76ms |
| First keystroke to results painted | 40.3ms | 31.4ms |
| Later keystrokes to results painted | median 32.5ms, p95 129.2ms (57 renders) | median 34.7ms, p95 110.4ms (56 renders) |
| Re-sync after a save | 1 card changed, 5ms in the worker | 1 card changed, 3.7ms in the worker |
| Initial JS, gzipped | 138,632 bytes (135.3KB) | 138,645 bytes (135.4KB), +562 over Phase 3 |
| Lazy: `SearchScreen` chunk / search worker, gzipped | 5.6KB / — | 5,573 / 3,606 bytes |

The entry chunk contains none of "Search your library", `kindling:search`,
`kindling-search`, "search worker failed", `FUZZY` or "trigram". It names the
`SearchScreen` chunk once (the lazy import) and `observeLibraryChanges` once
(the repository, which is in the entry chunk already).

### Resolved from the checkpoint

1. **The direct-load Escape bug** (bug 5 above): fixed by deferring
   `SearchScreen`'s `showModal()` while a card is above it, and confirmed with
   a check that fails on the unfixed build.
2. **The Event Timing figures** (bug 6 above): the metric is gone, not fixed —
   the trigger was never identified. Latency stays measured from the input
   event's own `timeStamp`.
3. **`check:search` is now in CI**, after "Feed in Chromium" in
   `.github/workflows/ci.yml`. Passed 35/35 on the Ubuntu runner (run
   [34743608288](https://github.com/pranikaK17/kindling/actions/runs/34743608288)),
   after one more bug below.

### CI in production: the process-group cleanup race

`check:search`'s new CI step passed all 35 checks and then the job still
failed: `rmSync` on Chrome's temp profile directory hit `ENOTEMPTY` on the
Ubuntu runner. `chrome.kill()` only signals the top process; its renderer, GPU
and zygote children survive it and keep writing into the profile directory,
which the 3-second exit wait and `rmSync`'s built-in retries were not
consistently enough to outlast on that runner. `check-worker.mjs` carries an
identical, older instance of the same spawn-and-clean pattern, and hit the
same error on the very next CI run once `check:search`'s fix moved the timing
enough to expose it — 21/21 checks had already passed there too.

Both scripts (and `scripts/lib/cdp.mjs`, which `check-search.mjs` and the
newly-shared `check-feed.mjs` use) now spawn Chrome `detached: true`, its own
process group, and close it with `SIGKILL` to `-pid` so every child dies with
it, plus a short extra wait before deleting the profile. Cleanup failure is
no longer fatal in either script: a leftover `/tmp` directory does not
outweigh a check that already got its answer. Confirmed with two full CI
runs after the fix: `check:worker` 21/21, `check:feed` 30/30, `check:search`
35/35, all in the same job.

---

## 2026-09-12 — Phase 3: the feed

**Commits** `8fb4648` (algorithms), `9c07413` (UI) and the browser-verification
commits after them · **Status** complete: 30/30 checks in Chromium on three
consecutive runs · **ADRs** [0008](./adr/0008-ranking-deviations-and-epochs.md)
(ranking), [0009](./adr/0009-feed-as-home-and-layout-rules.md) (home and layout)

### Verified in Chromium

`npm run check:feed` is new: the production build under `vite preview`, driven
over the DevTools protocol in headless Chrome 152. It seeds 2,000 cards — 1,175
image cards whose grid variants are real WebP blobs in the Cache API (median
108KB) and 825 typeset — onto an emulated 412×915 phone at DPR 2.625, with touch
and a 4× CPU throttle. That approximates a mid-tier Android. It is not one.

| Measure | Run 1 | Run 2 | Run 3 | Budget |
|---|---|---|---|---|
| CLS, largest session window | 0 | 0 | 0 | ≤ 0.05 (§9.1) |
| LCP (a feed image) | 600ms | 544ms | 544ms | — |
| `kindling:rank`, Wander, first load | 56.9ms | 56.7ms | 54.8ms | — |
| `kindling:rank`, after pull-to-refresh | 51.6ms | 49.9ms | 50.3ms | — |
| `kindling:rank`, Build | 78.3ms | 79.9ms | 78.6ms | — |
| Longest task on load | 69ms | 67ms | 72ms | — |
| Scroll, ~20,900px touch: median / p95 frame | 16.7 / 16.8ms | 16.7 / 16.8ms | 16.7 / 16.7ms | 60fps (§9.1) |
| Frames over 25ms | 0.1% | 0% | 0% | — |
| Elements, at the top → most while scrolling | 102 → 150 | 101 → 148 | 101 → 148 | constant (§7.3) |
| Mounted tiles, at the top → most | 16 → 24 | 16 → 24 | 16 → 24 | — |

Also passing on every run: Chromium's order equals the order computed in Node
from the same source; one ranking per epoch; a card whose cached variant was
deleted renders typeset (F-5); no broken `<img>` at the top or 20,000px down;
views reach IndexedDB (the 8 cards resting on screen, 8 `shown` rows); Tab lands
on a visible tile showing the `::after` ring; arrows move within and across
columns; Enter opens `/card/{id}` in an open `<dialog>`; Escape returns focus to
the same tile; a tap opens a card, a 600ms press reveals the title without
navigating, and a pull reseeds, reorders and stays at the top; Build sets
`aria-pressed` and `--mode-accent`; the view sheet saves a view as a new, active
mode; F-6's confirmation focuses "Keep it", which changes nothing; reduced motion
takes `.feed-image` from 0.18s to 0.00001s; no exceptions or console errors.

The frame medians sit on 16.7ms because headless Chromium produces frames at
60Hz. They show the main thread kept up with every frame, not what a phone's GPU
would do.

### Bugs found in the browser

In the feed, all invisible to the 249 unit tests:

1. **Focus did not return when the card view closed** (§9.2). The tile was
   already active, so setting it active caused no render, and the focus waited
   for a render that never came. A mounted tile is now focused directly.
2. **Every new epoch scrolled the page back to a closed card.** The
   focus-return effect depended on the layout, so a pull-to-refresh or a mode
   switch re-ran it: `scrollY` 241,515 after a pull, 242,470 after choosing
   Build. The first version of the check missed it, because it asserted that the
   order changed and not where the page was. Each return request is now honoured
   once. Both reproduced against the unfixed build before the fix.
3. **Every load requested `/favicon.ico`**: a 404 under `vite preview`, and the
   SPA shell in production, where the rewrite catches it. `index.html` now
   declares the icon.
4. **Ranking was a 95ms long task at 2,000 cards**, 117ms for Build. The PRD's
   "well under a frame budget" (§7.1) does not survive a throttled CPU. MMR now
   caches each candidate's similarities and their maximum, and `toRankCard`
   parses a card's URL once rather than twice: 95.3 → 56.7ms (median of three),
   and 14 → 7ms in Node. The order is unchanged, which an uncached reference
   property test and the Chromium-matches-Node check both confirm. Not moved to
   a worker; ADR 0008 says why, and when to.

In my own work:

5. **An early exit from MMR's pool scan measured no faster** (11.1 → 10.9ms). It
   was exact, but every card carries a kind facet, so nearly every candidate
   resembles one in the window and the scan never stops early. Removed.
6. **The F-5 assertion read a stale snapshot.** Once ranking got faster, the
   feed settled before the deleted variant's 404 came back, and the snapshot
   still showed the `<img>`. It now waits for the fallback.
7. **The script's first run did not parse**: two variables named `target`.

### CI

`check:feed` runs in CI after the build, with `--no-build`. It gates what gives
the same answer on any machine — CLS, the DOM bound, keyboard and focus, touch,
F-5, F-6, views, console errors — and reports frame timing and ranking cost
without gating them. Locally, ranking agreed across three runs to within 2.1ms,
but a shared runner rasterising in software on an unknown CPU would make a
timing gate flaky, and a flaky gate gets ignored. `-- --gate-frames` gates p95
frame time at 25ms on a quiet machine.

### UI built

| Area | Files |
|---|---|
| Home | `features/feed/FeedScreen.tsx` — mode bar, pull-to-refresh (`pull.ts`), Shuffle without touch, Install, empty states |
| Feed | `features/feed/Feed.tsx` — rank once per epoch, hand-rolled virtualiser, late ratio changes re-pack only below the viewport |
| Tiles | `Tile.tsx`, `useImageChain.ts`, `sources.ts`, `placeholder.ts` — ThumbHash placeholder, fallback chain ending in a typeset card (F-5), long-press title (F-15) |
| Views | `seen.ts` — a view is ≥60% of a tile resting for 1s; batched writes every 4s and on pagehide |
| Card view | `CardView.tsx` — native modal `<dialog>`, picker for an existing card, F-6 replace with confirmation |
| Modes | `ViewSheet.tsx`, `modes.ts` — filters, save view as mode (F-20) |
| Diagnostics | `ui/Diagnostics.tsx` at `/diagnostics`; off home because of F-18 |

Decided without asking, as neither changed the work materially: **the feed
replaces the diagnostic home (§12.1)** and **there is no library-size gate
(§12.4)**. A gate would be a dead end for a new user, and the repeat penalty
already keeps a small library from starving.

Phase 2 was committed first, on its own, as `899538f`.

### Built so far

| Area | Files | Notes |
|---|---|---|
| Retrievability | `core/algo/retrievability.ts` | R(t) = exp(−t/S); growth scaled by (1 − R); 14-day floor after a view |
| Affinity | `core/algo/affinity.ts` | Sparse cosine against a binary card vector |
| Diversity | `core/algo/mmr.ts` | Windowed MMR, k = 8, over a bounded candidate pool |
| Composite + §7.2 | `core/algo/rank.ts` | Deterministic jitter, repeat penalty, input-order invariant |
| Geometry | `core/algo/masonry.ts` | Shortest-column packing, viewport query, spatial keyboard neighbour |
| Feed bridge | `features/feed/order.ts` | Facets, filters, `orderFeed` |
| Ranking-state writes | `core/db/repo.ts` | `markSeenMany`, `markOpened`, `setKeywords`, `observeCards` |
| Seeded modes, revision 2 | `core/db/seed.ts` | Facet tag weights; Wander tuned by measurement |
| Wander simulation | `tests/sim/wander.ts`, `tests/wander.test.ts` | 90 days of §11's user, deterministic |

### Problems found in the PRD

1. **§7.1 gives MMR as O(n·k). Greedy MMR is O(n²·k)**: each of n steps rescans
   every remaining candidate — four million scans at n = 2,000. The bound holds
   only if each step considers a bounded pool, so it does (32 best remaining).
2. **§7.1's `S ← S·1.4` on every view rewards massed exposure.** Five glances in
   an afternoon would count as five spaced reviews. Growth is now scaled by
   (1 − R) at the moment of the view, the shape FSRS uses; ×1.4 is the ceiling.
3. **A seed stability of one day recycles the library.** A card seen once is
   "forgotten" again in about three days and competes at staleness ≈ 1 with
   cards unseen for a year. A view now sets S to at least 14 days.
4. **§7.1's quality prior is a wall once staleness saturates.** In a library
   older than a few days almost every card scores staleness ≈ 1, so a constant
   bonus decides the order outright and the feed cycles through the same noted
   cards. Revision 1's Wander saw **27%** of a 2,000-card library in 90 days —
   worse than a plain shuffle. Wander now has no quality term.
5. **§6.6's seeded modes cannot match F-7's keywords.** Build weighted `repo`,
   `project`, `tool`; Learn weighted `article`, `paper`. F-7 asks for
   *associative* keywords ("octopus" for a caching article), so those weights
   matched almost nothing and three modes ranked like Wander. Cards now carry
   derived facets (`kind:repo`, `kind:video`, `has:note`), which the seeds
   weight first.
6. **§7.2's "order is a pure function of (sessionSeed, filters)" is not
   achievable as written.** The order also depends on every card's ranking
   state, which each view changes; and greedy MMR is sequential, so page 3
   cannot be computed without pages 1–2. The feed ranks once per epoch from a
   snapshot, and pages are slices of it.

### Wander, measured

A deterministic simulation of §11's user: three sessions and five saves a week,
40 cards looked at per session, 90 days. Coverage is §11's library-health
metric; the bound is what any ranker could reach with that many impressions.

| 2,000 cards | Coverage (bound 78%) | New saves surfaced | Adjacent cards sharing a keyword |
|---|---|---|---|
| Revision 1 seed (quality 0.2, jitter 0.2, S floor 1) | 27.0% | 29.6% | 3.1% |
| True shuffle (staleness 0) | 52.4% | 35.2% | 3.8% |
| Quality 0, jitter 0.05, floor 1 | 56.0% | 29.6% | 3.0% |
| Floor 7 | 68.8% | 38.9% | 3.9% |
| **Shipped: quality 0, jitter 0.05, λ 0.65, floor 14** | **76.3%** | **61.1%** | **4.3%** |
| Floor 30 | 76.3% | 61.1% | 4.3% |
| Shipped with λ = 1 (no MMR) | 76.6% | 50.0% | 8.3% |

At 600 cards the shipped weights see 100% of the library and surface every new
save (median 4.6 days); at 150, 100% with new saves shown within 1.5 days.
Even quality 0.02 dropped 2,000-card coverage back to 27.7%: any constant bonus
is a wall. MMR halves adjacent keyword sharing at a cost of 0.3 points of
coverage.

**Repeat suppression shows no measurable effect in this model**, because the
view floor already pushes a just-seen card down. It stays: the simulation marks
every shown card as seen, and the real feed counts a view only after a dwell, so
cards scrolled past are covered by suppression alone.

### Bugs found

In earlier phases' code:

1. **`overscroll-behavior-y` was set on `body`**, where it does nothing — the
   viewport takes it from the root element. Chrome's own pull-to-refresh would
   have fought F-17's.
2. **`displayUrl` returned the synthetic path for durable keys.** The service
   worker serves only the Cache API tier (ADR 0003), so a shared screenshot's
   original would have 404ed. Latent until now: nothing called it.
3. **The session seed was minted once, on first launch.** Every later visit
   replayed the same shuffle until the user pulled to refresh. A session now
   ends after 30 minutes idle.
4. **`tsconfig.app.json` set `baseUrl`, which TypeScript 6 deprecates** (TS5101,
   "will stop functioning in TypeScript 7.0"). The project pins 5.9.3, so CI
   was clean, but VS Code bundles 6.0.3 and flagged the file. Reproduced with
   the editor's own compiler API, then fixed by deleting `baseUrl` — `paths`
   has resolved relative to the tsconfig since TypeScript 4.1 — rather than by
   `ignoreDeprecations`, which only defers the break to 7.0.

In my own work:

4. **Affinity underflowed.** fast-check found weights whose squares underflow
   to zero, so a mode with real preferences scored as having none. The norm is
   now `Math.hypot`.
5. **An MMR example test asserted the wrong thing.** It expected cards 0.98
   apart in normalised score to be separated at λ = 0.65; correct MMR keeps
   them adjacent. Diversity trades against relevance, and the test now uses
   close scores — which is Wander's real case.
6. **The simulation's first new-save metric was broken**: saves made in the
   final session can never be shown, so it always read "never".
7. **My first shuffle baseline kept the quality prior**, the very wall being
   measured, and I claimed Wander beat a shuffle by 2×. Against a true shuffle
   the margin is 76.3% to 52.4%.

### Verified

- 250 tests across 15 suites, plus the tuning table behind `TUNE=1`. The one
  added in browser verification holds the cached MMR pass to an uncached
  reference. Both typecheck projects clean; biome clean.
- `check:feed` 30/30 on three consecutive runs (above). `check:worker` 15/15
  offline checks, re-run after these changes.
- Initial JS 138,083 bytes gzipped: 134.8KB of the 180KB budget (§9.1), 183
  bytes more than before browser verification. The card view, view sheet,
  diagnostics, picker, pipeline, runner and worker client stay out of the entry
  chunk: long string literals from each were searched for in it, and the only
  hits are CSS variable names and "Opening image search…", which the statically
  loaded save sheet contains too.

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

**Commit** `985f500` · **Status** complete · 96 tests passing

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

**Commit** `77a96fc` · **Status** complete · 22 tests passing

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
