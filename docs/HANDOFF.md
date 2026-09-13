# Handoff

Where the project stands, and a prompt to continue in a fresh session.

Keep this file current at the end of each phase: update **State**, swap the
**Continuation prompt** for the next piece of work, and append to
[`LOG.md`](./LOG.md).

---

## State as of 2026-09-13 — Phase 5 in progress: backup done

| | |
|---|---|
| Phases done | 0, 1, 2, 3 (the feed), 4 (search) |
| In progress | **Phase 5 — PWA**: export and import (§9.4) done and verified, manifest icons checked. Mode editing, the boards UI and a run on a real phone remain |
| Repository | `github.com/pranikaK17/kindling` (private), CI on every push to `main` |
| Tests | 353 passing across 19 suites (+1 skipped: the `TUNE=1` table) |
| Typecheck / lint / docs | clean |
| Feed in Chromium | `check:feed` 30/30 locally, on the build with the Backup link |
| Worker in Chromium | `check:worker` 21/21 locally |
| Search in Chromium | `check:search` 35/35 locally, on the same build |
| **Backup in Chromium** | **`check:backup` 20/20**, locally on two consecutive runs. Its CI step is in `ci.yml`, but these commits have not been pushed, so **CI has not run it** |
| Initial JS | 139,049 bytes gzipped / 180KB budget; the backup screen, ZIP code and merge are a 6.5KB lazy chunk |

Read [`CLAUDE.md`](../CLAUDE.md), then the Phase 5 entry at the top of
[`LOG.md`](./LOG.md), then
[ADR 0011](./adr/0011-backup-is-one-zip-merged-by-id.md).

### What Phase 5 has shipped so far

| Step | Result |
|---|---|
| 1. Export and import | One ZIP, `kindling.json` beside `images/`; restore merges by id and refuses a bad archive whole. `core/algo/zip.ts`, `features/backup/`, `Repository.importRows` |
| 2. Screen | `/backup`, linked from the view sheet beside Diagnostics |
| 3. Verification | 67 new unit tests; 13/13 deliberate bugs caught (after one test gap found and closed); `check:backup` 20/20, plus a browser mutation it caught |
| 4. Icons | Verified, not redrawn: the maskable mark sits inside the safe zone (192.5px against 204.8px at 512) |

### Decisions taken without asking, to confirm

- **A backup is one ZIP**, not a loose JSON file and folder — the one deviation
  from §9.4's wording, since a phone cannot save a folder (ADR 0011).
- **Backups carry derived variants as well as originals.** Archives are larger
  (139.6MB for the seeded 2,000 cards), and a restored card draws offline from
  the same bytes, including remote images whose URLs may since have died.
- **Restore merges; it never replaces.** The later `updatedAt` wins, a tie
  keeps this device's copy, nothing is deleted. A restored mode whose name is
  taken here becomes "Name 2"; this device's seeded modes are kept over a
  backup's.
- **Restore never queues enrichment**, so a card saved before its enrichment
  ran stays as it was saved.
- **Settings are not backed up**: theme, active mode and session seed.
- **No ZIP64**: a backup must be under 4GB. A library of ~1MB screenshots hits
  that near 3,500 cards; the refusal says why.
- **`Card.url` and `remoteUrl` must now be http(s)** at the schema, for every
  write path, not only restore.
- **Saving is a second tap** after the archive is ready, and the screen shows
  no counts or sizes (F-18).
- Carried from Phase 4: the local branch `backup/pre-trailer-rewrite` still
  holds the history from before the trailer rewrite; delete it once satisfied.

### Not yet done or not yet verified

- **CI has not run `check:backup`** — nothing from this phase is pushed.
- **Nothing has run on a real phone** (checklist below).
- **Mode editing and the boards UI**: not started. The schema has both
  (`Mode`, `Board`, `Card.boardIds`), backups already carry both, and the
  seeding comment in `core/db/seed.ts` says an edit must clear `isSeeded`.
- Export and restore on real pictures, and memory use beyond a 140MB archive.
- The manifest has no `id` (it defaults to `start_url`) and no `screenshots`,
  which Chrome on Android shows in its richer install sheet.
- Carried over: OCR (its text will be a fourth `SearchDoc` field), Openverse
  credentials, Upstash in production, F-4 title enrichment.

### The real-phone run

The checks emulate a phone; only a device answers these. Serve the production
build over HTTPS (a Vercel preview deployment), or run `npm run dev` and
`adb reverse tcp:5173 tcp:5173`, which makes `http://localhost:5173` on the
phone a secure origin.

1. **Install** from Chrome's menu. Is the home-screen icon the whole mark,
   uncropped, in the launcher's mask?
2. **Share target (F-1).** Share a link from another app to Kindling: does it
   open the save sheet with the link? Share a screenshot: is it saved with the
   picture?
3. **Back and the dialog stack.** Search, open a result, then press Back once:
   only the card closes, onto the same results. Back again closes search.
4. **Backup.** Make a backup and save it: does it land in Downloads? Try Share
   to Drive. Then clear the site's data, open the app, and restore: does
   Android's file picker offer the `.zip`? Do the cards and pictures come back?
5. **Against the emulation.** Scrolling the feed, opening a card, and search as
   you type: noticeably slower or smoother than `check:feed` and
   `check:search` imply?

---

## Continuation prompt

Paste this into a new session, from the repo root.

````text
I'm building Kindling, a local-first visual bookmarking PWA. The spec is
`kindling-prd (1).md`; code cites it by section (§9.4) and requirement (F-1).

Read, in order: CLAUDE.md (binding invariants, including: no Claude
co-author or "Generated with Claude Code" in any commit or PR), docs/HANDOFF.md
(current state — Phases 0-4 are complete, Phase 5 is in progress), the Phase 5
entry at the top of docs/LOG.md, ADR 0011, then the README's "Backup" section.
Check `git status` and `git log --oneline -8` first, and confirm the last CI
run on main passed (`gh run list --limit 3`), including the "Backup and
restore in Chromium" step.

Phase 5 continues. Export and import (§9.4) have landed and are verified;
the manifest icons were checked. What remains, per HANDOFF.md:

  1. Mode editing (F-19, F-20): rename, retune and delete modes. Read
     `core/db/seed.ts` first — an edited seeded mode must clear `isSeeded`,
     or the next seed revision overwrites the user's tuning — and
     `features/feed/modes.ts` for the naming rules the merge in
     `features/backup/merge.ts` also relies on.
  2. The boards UI: create, rename and delete boards, and put cards on them.
     The schema (`Board`, `Card.boardIds`, `ModeFilters.boardIds`) and backups
     already carry boards. Decide how deleting a board treats its cards and
     the modes that filter by it, and record it.
  3. The results of the real-phone run, if I have done it (HANDOFF.md lists
     the checklist): fix what it found.
  4. Only after the above: the deferred items in the PRD's Phase 6 —
     on-device embeddings, OCR (already has a reserved slot in search's
     `SearchDoc`), and a sync scheme (CRDT or outbox-and-LWW) — per ADR 0002.
     The backup's merge already uses outbox-and-LWW's rule (ADR 0011).

Verify each step in the way this codebase already does (unit tests for pure
logic, a browser check driven over CDP for anything the DOM or a worker is
load-bearing to), tell me what actually passed, and follow the same
Conventional Commits and ADR/LOG/HANDOFF discipline as Phases 0-5.
````
