# Handoff

Where the project stands, and a prompt to continue in a fresh session.

Keep this file current at the end of each phase: update **State**, swap the
**Continuation prompt** for the next piece of work, and append to
[`LOG.md`](./LOG.md).

---

## State as of 2026-09-16 — Phase 5 complete but for the phone

| | |
|---|---|
| Phases done | 0, 1, 2, 3 (the feed), 4 (search) |
| In progress | **Phase 5 — PWA**: export and import (§9.4), mode editing (F-19, F-20) and boards (§5) are done and verified; the manifest icons are checked. **Only the run on a real phone remains** |
| Repository | `github.com/pranikaK17/kindling` (private), CI on every push to `main` |
| Tests | 373 passing across 20 suites (+1 skipped: the `TUNE=1` table) |
| Typecheck / lint / docs | clean |
| Feed in Chromium | `check:feed` 30/30 |
| Worker in Chromium | `check:worker` 21/21 (last run in Phase 4) |
| Search in Chromium | `check:search` 35/35 |
| Backup in Chromium | `check:backup` 20/20 |
| **Modes and boards in Chromium** | **`check:modes` 23/23** — new in this phase, with a CI step after backup |
| Initial JS | 140,159 bytes gzipped / 180KB budget; the mode editor, the Boards screen, the shared sheet parts and the backup screen are all lazy chunks |

Read [`CLAUDE.md`](../CLAUDE.md), then the two Phase 5 entries at the top of
[`LOG.md`](./LOG.md), then
[ADR 0011](./adr/0011-backup-is-one-zip-merged-by-id.md) and
[ADR 0012](./adr/0012-mode-editing-and-boards.md).

### What Phase 5 shipped

| Step | Result |
|---|---|
| 1. Export and import | One ZIP, `kindling.json` beside `images/`; restore merges by id and refuses a bad archive whole. `core/algo/zip.ts`, `features/backup/`, `Repository.importRows` |
| 2. Backup screen | `/backup`, linked from the view sheet beside Diagnostics |
| 3. Icons | Verified, not redrawn: the maskable mark sits inside the safe zone (192.5px against 204.8px at 512) |
| 4. Mode editing | Rename, retune and delete. `features/feed/ModeEditor.tsx`, `features/feed/modes.ts`, `Mode.seedName` and `seedNameOf` in `core/db/seed.ts` |
| 5. Boards | `/boards` (create, rename, delete), boards on a card in the card view, a board as a feed filter in the view sheet. `features/boards/`, `Repository.setCardBoards`/`deleteBoard` |
| 6. Verification | 86 new unit tests across the phase; 13/13 deliberate bugs caught in the backup code; `check:backup` 20/20 and `check:modes` 23/23 in Chromium |

### Decisions taken without asking, since confirmed

Backup (ADR 0011): a backup is one ZIP, not a loose JSON file and folder — the
one deviation from §9.4's wording, since a phone cannot save a folder; backups
carry derived variants as well as originals (139.6MB for the seeded 2,000
cards), so a restored card draws offline from the same bytes; restore merges and
never replaces; restore never queues enrichment; settings are not backed up; no
ZIP64, so a backup must be under 4GB; `Card.url` and `remoteUrl` must be
http(s) on every write path; saving is a second tap, and the screen shows no
counts (F-18).

Modes and boards (ADR 0012): a mode is found by its seed lineage, never by its
name, and any edit clears `isSeeded` while keeping `seedName`; an unchanged save
is not an edit, so it neither un-seeds a mode nor re-ranks the feed; a retune is
exactly one new epoch; the default surface is Wander's lineage, whatever it is
now called; the last live mode cannot be deleted; deleting a board keeps its
cards and strips its id from every card and mode in one transaction; a mode left
with no filters widens to the whole library; names are unique ignoring case and
capped; on restore, an edited seeded mode replaces this device's untouched copy
of the same seed; `BUNDLE_VERSION` is 2, because `Mode` gained a field.

### Not yet done or not yet verified

- **Nothing has run on a real phone** (checklist below). This is all that
  stands between Phase 5 and done.
- Export and restore on real pictures, and memory use beyond a 140MB archive.
- The Share button: headless Chrome does not exercise `navigator.share`.
- Tag weights are not editable in the mode editor — only the five composite
  weights and the filters.
- A restore can still bring back a card naming a board deleted here; the card
  view hides it, but ranking's `board:` tag and the `boardCount` prior count the
  stale id. Recorded in ADR 0012, not fixed: the real fix is v2 sync.
- A restored board whose name collides with a different board is not renamed, as
  a mode would be.
- No undo for deleting a mode or a board; both ask first.
- A board's palette colours a dot and nothing else — PRD open question 2.
- The manifest has no `id` (it defaults to `start_url`) and no `screenshots`,
  which Chrome on Android shows in its richer install sheet.
- Carried over: OCR (its text will be a fourth `SearchDoc` field), on-device
  embeddings and the sync scheme (Phase 6, ADR 0002); Openverse credentials,
  Upstash in production, F-4 title enrichment.
- Carried from Phase 4: the local branch `backup/pre-trailer-rewrite` still
  holds the history from before the trailer rewrite; delete it once satisfied.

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
6. **Modes.** Rename Wander and retune it, then close and reopen the installed
   app. Is there still only one Wander-like mode, first in the bar?
7. **Boards.** Make a board from a card, filter the feed by it, delete it from
   the Boards screen. Are the cards still in the feed?

### How to run

Requires Node 22+ and Chrome or Chromium (set `CHROME_PATH` if it is not found).

```bash
npm ci                 # install
npm run dev            # dev server at http://localhost:5173, with the SW and /api/*
npm run build          # production build into dist/
npm run preview        # serve dist/

npm run typecheck      # app and api/ projects
npm run lint           # biome;  npm run lint:fix  to format
npm test               # all unit tests
npm run check:docs

npm run check:worker   # image and search workers in Chromium
npm run check:feed     # builds first; add -- --no-build to reuse dist/
npm run check:search
npm run check:backup
npm run check:modes
# any browser check: -- --headed to watch it
```

The initial JS budget, which CI enforces:

```bash
npm run build && cat dist/assets/index-*.js | gzip -9 | wc -c   # must be under 184320
```

---

## Continuation prompt

Paste this into a new session, from the repo root.

````text
I'm building Kindling, a local-first visual bookmarking PWA. The spec is
`kindling-prd (1).md`; code cites it by section (§9.4) and requirement (F-1).

Read, in order: CLAUDE.md (binding invariants, including: no Claude co-author
or "Generated with Claude Code" in any commit or PR), docs/HANDOFF.md (current
state — Phases 0-4 are complete, Phase 5 is complete but for a run on a real
phone), the two Phase 5 entries at the top of docs/LOG.md, and ADRs 0011 and
0012. Check `git status` and `git log --oneline -8` first, and confirm the last
CI run on main passed (`gh run list --limit 3`), including the "Backup and
restore in Chromium" and "Modes and boards in Chromium" steps.

Then, in order:

  1. The real-phone run. HANDOFF.md has the seven-item checklist; I will run it
     and bring you what it found. Fix what it found, and record it.
  2. Only after that: the PRD's Phase 6, deferred by ADR 0002 — on-device
     embeddings; OCR (search's `SearchDoc` already has a reserved slot for its
     text); and a sync scheme, CRDT or outbox-and-LWW. The backup's merge
     already uses outbox-and-LWW's rule (ADR 0011), and `Repository` writes
     already queue an outbox entry, so start by reading ADR 0002 and
     `core/db/repo.ts` before choosing.

Verify each step the way this codebase already does — unit tests for pure
logic, a browser check driven over CDP where the DOM or a worker is
load-bearing — tell me what actually passed with numbers, and say plainly what
you did not run. Follow the same Conventional Commits and ADR/LOG/HANDOFF
discipline as Phases 0-5.
````
