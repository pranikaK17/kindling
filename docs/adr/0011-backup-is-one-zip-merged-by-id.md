# ADR 0011 — A backup is one ZIP, restored by merging rows by id

- **Status** Accepted
- **Date** 2026-09-13
- **Deviates from** §9.4 ("a single JSON bundle plus an image folder"): the
  bundle and the folder travel inside one ZIP archive. Refines CLAUDE.md's
  storage table, which listed OPFS as the candidate tier for export staging:
  nothing is staged.

## Context

§9.4 makes export the backup story: there is no sync, so a copy leaving the
device is the only protection against a lost phone or a cleared browser. It
asks for "a single JSON bundle plus an image folder, importable on any device"
and says nothing else. Building it raised questions the PRD does not answer:

1. **How does a folder leave a browser?** A web page cannot write a directory on
   Android, and the File System Access API's directory picker is desktop
   Chromium only.
2. **What goes in?** Rows, but which: tombstones, jobs, the §7.2 shown list,
   the outbox, settings? Pictures, but which: originals, variants, or both?
3. **Where is it assembled?** CLAUDE.md flagged OPFS as the candidate staging
   tier for a large export.
4. **What happens when a backup meets a library?** A new device is empty; a
   restore after a reinstall, or onto a second device, is not.
5. **What must a restore refuse?** An archive is untrusted input from anywhere,
   and its pictures are served from this origin.
6. **How is "a visual's appearance survives the round trip" guaranteed**, given
   that enrichment can change a card's picture?

## Decision

### 1. One ZIP: `kindling.json` beside `images/`

The bundle and the folder are the entries of one archive. A ZIP is one file a
phone can download, pass to the share sheet, keep in Drive, and open on a
laptop, where unzipping it gives exactly the bundle and folder §9.4 describes.
This is the shape of the exports people already keep: Google Takeout's archives
and Day One's JSON export are both a ZIP of JSON beside a media folder.

- `kindling.json` comes first, pretty-printed, so a person can read their
  library without the app.
- Pictures are at `images/{key}.{ext}`, where `key` is the storage key the card
  already names. A restored visual needs no rewriting.
- Entries are STORE, not DEFLATE: the pictures are already WebP, JPEG or PNG.
- An archive is a pure function of the library and the export time, which the
  tests hold it to (`writes the same bytes for the same library`).

The container is hand-rolled in `core/algo/zip.ts`, about 300 lines, like the
router and the search index: the writer is a list of headers, and a reader
used on untrusted archives is worth owning. It reads DEFLATE through the
platform's `DecompressionStream`, so a backup a person unzipped and zipped
again still restores (tested against Info-ZIP's streamed output, with data
descriptors). It does not write ZIP64: an archive is capped below 4GB and at
65,534 entries, and a larger library is refused with a message rather than
written corrupt. The seeded 2,000-card library produces 139.6MB with 1,227
synthetic pictures; ZIP64 is the upgrade path if a real library approaches the
cap.

### 2. Live rows, and every stored picture

The bundle holds every live card, board and mode, each run through its schema
on the way out, so fields added later with a default are present rather than
left to the reader.

It leaves out tombstones (a backup is the library, not its history), jobs (the
pipeline re-derives what it needs), the §7.2 shown list and the session seed
(the feed is meant to reshuffle), the outbox (a v2 sync concern), and
localStorage settings (preferences, not data; CLAUDE.md's rule for that tier).

Pictures: every blob a card's visual names that is actually stored — originals
from the durable tier *and* derived variants from the evictable one. Variants
could be recomputed from originals, but only for shared and uploaded images;
for a remote image they are the only copy of the picture the card was drawn
with, and a URL can die. Carrying them is what lets a restored card draw
offline, from the same bytes. A variant the browser has already evicted is
simply absent, and its card restores anyway (F-5's fallback chain).

### 3. No staging tier; OPFS stays unused

The export composes one `Blob` from the stored Blobs themselves — headers
interleaved with the Cache API and IndexedDB Blobs — so the pictures are never
copied into the JavaScript heap. Only the CRC reads them, 4MB at a time. A
restore reads the chosen `File` by slicing: the central directory from its
end, then each entry. Staging in OPFS would write every byte a second time for
no gain. Whether Chrome's blob storage keeps a very large export off the heap
was not measured beyond the 140MB check.

Saving is a second tap. Assembling a large archive takes seconds, and a
download started after that wait no longer carries the user's activation; the
second tap is fresh, and is where the share sheet is offered.

### 4. Merge by id; the later `updatedAt` wins; never delete

Ids are UUIDv7, minted by the device that created the row, so the same card
from two devices is one row. Of two copies, the later `updatedAt` wins, the
last-writer-wins rule ADR 0002 reserves for sync; a tie keeps the stored copy,
so restoring the same backup twice writes nothing (property-tested, with
convergence: two devices restoring each other's backups agree on every row's
version). The comparison runs inside the write transaction, through
`Repository.importRows`, the rule `setVisual`'s lock check follows.

A restore never deletes. A stored tombstone newer than the backup's copy keeps
its card deleted; an older one is overwritten, as LWW says.

Modes also match by name when seeded. Every device seeds its own Build, Learn,
Skim and Wander under its own ids, so the device's seeded modes stand, deleted
or not, and a backup's are skipped. A mode the user made keeps its id; if a
different mode here has its name, it becomes "Name 2".

### 5. Refuse whole, before writing anything

In order: the container (signatures, sizes inside the file, no duplicate names,
no encryption, no ZIP64, local header agreeing with the directory); each entry
against its declared size and CRC, while it inflates, under ceilings of 64MB
for the bundle and 256MB per picture; the bundle's schema; and consistency —
every picture belongs to a card that names it, under that card's own key
prefix, at the path its key derives, with bytes whose leading signature is the
declared type from a raster allowlist that excludes SVG.

Two schema changes follow from treating a backup as input. `Card.url` and a
visual's `remoteUrl` must be http(s): `z.string().url()` accepts `javascript:`,
and a card's link is an `href`. Every URL the app mints already was.

Pictures are written before the rows that name them, as the save path orders
it, and deleted again if the rows are not written. After the rows commit,
pictures stored for a card this device held in a newer copy are removed, as are
derived variants only an overwritten copy named. An original is never deleted,
the pipeline's rule.

### 6. Appearance: data, not re-resolution

A quote card's template, text, ratio and colours are stored fields, and an
image card's dimensions, ThumbHash and dominant colours are too; restoring the
row restores the look, and restoring the bytes restores the picture. So a
restore queues only what cannot change it: `derive-variants`, whose writes are
refused if the image changed, and `ocr`, for cards holding originals. It never
queues `enrich`, which may choose a different picture. A card saved on another
device before its enrichment ran stays as it was saved.

F-13's "rasterise via satori only on export" concerns sharing a card as an
image, not this backup, and is not built.

## Consequences

- `check:backup` drives the real screens in Chromium: back up the 2,000-card
  library, download it, clear the origin, restore through the file input, then
  compare every row, the SHA-256 of every picture in each tier, and nine cards
  as drawn. First run: 20/20. Export took 7.2s and restore 10.5s at 4× CPU
  throttle, on synthetic pictures; both are reported, not gated.
- The bundle for 2,000 cards is 2.16MB, far under the 64MB ceiling.
- The backup screen, the ZIP code and the merge are a 6.5KB lazy chunk.
- No ZIP64 means a hard ceiling. A library of phone screenshots at ~1MB each
  reaches 4GB near 3,500 cards with originals and variants; the refusal names
  the cause.
- Restoring does not upgrade unenriched cards. If that proves wrong in use, the
  fix is to queue `enrich` only for unlocked cards still on a placeholder.
