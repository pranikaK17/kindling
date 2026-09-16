# ADR 0012 — A mode keeps its seed lineage, and a board is an album

- **Status** Accepted
- **Date** 2026-09-16
- **Extends** [0008](./0008-ranking-deviations-and-epochs.md) (epochs),
  [0011](./0011-backup-is-one-zip-merged-by-id.md) (the merge rule this reuses)
- **Deviates from** nothing in the PRD. §5 and F-19/F-20 ask for modes and
  boards and leave every question below unanswered.

## Context

F-19 gives the app four seeded modes; F-20 asks that a view be savable as a
mode. Both shipped in Phase 3. What neither the PRD nor Phase 3 answers is what
happens *after*: renaming a mode, retuning it, deleting it, and the boards §5
names — which the schema, the ranker and the backup have all carried since
Phase 1 (`Board`, `Card.boardIds`, `ModeFilters.boardIds`) with no way for the
user to make one.

Building the editor and the Boards screen raised six questions:

1. **What does an edit do to a seeded mode?** `seedModes()` runs on every boot
   and upgrades a seeded row in place when `SEED_REVISION` moves, which would
   overwrite the user's tuning. Clearing `isSeeded` stops that — but seeding
   found its own rows *by name*, so a renamed Wander is missing, and the next
   boot seeds a second one beside it.
2. **Is opening the editor and saving it an edit?** The feed ranks once per
   epoch, and the mode object is part of the epoch (ADR 0008).
3. **Which mode is the default surface** once Wander may be called anything?
4. **What does deleting a board do to its cards**, and to the modes that filter
   by it?
5. **What does a mode with no filters left show?**
6. **What does a restore do when a backup's Wander was edited and this
   device's was not?** Every device seeds its own modes under its own ids, so
   merge-by-id cannot see that the two are the same mode.

## Decision

### 1. `seedName` is the lineage; an edit clears `isSeeded` and keeps it

`Mode` gains a nullable `seedName`, and `seedNameOf(mode)` — `seedName`, else
the name if the row is still seeded — is the only way anything asks "which seed
is this?". Seeding, the default-mode lookup, the manifest's `?mode=wander`
shortcut and the backup merge all use it; none matches on the name alone.

`editMode` clears `isSeeded` and stamps `seedName`, so a revision never
overwrites the user's tuning, and a renamed Wander is still found. The row keeps
its id, its palette and its tag weights: an edit is not a new mode.

### 2. An unchanged save is not an edit

`editMode` returns *the same object* when the name, weights and filters all
match. So opening the editor and saving it does not un-seed a mode, does not
stamp `updatedAt`, and — because the feed's epoch is keyed on the mode object —
does not re-rank. A real retune is a new object and so exactly one new epoch,
which is what §7.2 requires: the feed re-ranks under the new weights, once.

### 3. The default surface is found by lineage

F-19 makes Wander the default and the first chip. With lineage, that survives a
rename: the mode whose `seedNameOf` is `Wander` leads the bar and is where the
feed falls back when the active mode is deleted, whatever it is now called.

### 4. Deleting a board is album semantics

Google Photos and Apple Photos both delete an album without deleting its
pictures, and that is the expectation a board inherits: it is a way of looking
at the library, not a container that owns anything. So `deleteBoard` tombstones
the board and, **in the same transaction**, takes its id off every card that
names it and out of every mode's filters.

Stripping is a real edit: each row is stamped later than the copy it replaces,
so ADR 0011's last-writer-wins merge carries the removal to another device
rather than being overwritten by an older copy that still names the board. The
alternative — tombstone only, and filter by liveness on every read — puts a
board lookup on the ranking path and leaves ranking's `board:` tag counting a
board that no longer exists.

### 5. A mode with no filters widens

A mode whose only board filter has just been deleted shows the whole library,
not an empty feed. An empty feed is indistinguishable from a broken one, and
F-19's modes are lenses, not queries: `ModeFilters` with nothing set matches
everything, which is what the seeded modes already do.

### 6. A restore: an edited seed replaces an untouched one

Merge-by-id (ADR 0011) is still the rule, and seeded modes still match by
lineage so a device's own seeds are never duplicated. The new case is a backup
whose Wander was renamed and retuned meeting a device whose Wander was not.
Ids differ, so without a rule the user's phone shows "Drift" beside "Wander".

The edit is the user's intent and the untouched copy is a default, so the edited
mode is restored and this device's untouched copy of the *same seed* is
tombstoned. The converse never happens: an untouched copy in a backup never
replaces an edited one here. The tombstone is stamped from the rows, not the
clock, so `merge.ts` stays pure and synchronous — it runs inside `importRows`'
transaction.

### 7. Names, and the last mode

Board and mode names are unique ignoring case (`checkName`, with `except` for
the row being renamed) and capped at 40 characters: names are how the user tells
them apart, and how seeding and the merge find their own. Renaming a board keeps
its palette — the colour is part of how it is recognised.

The last live mode cannot be deleted, checked **inside** the transaction: two
tabs each deleting one of the last two modes must not empty the mode bar.

### 8. The bundle is version 2

`Mode` gained a field, so `BUNDLE_VERSION` moves to 2 (CLAUDE.md's rule).
Restore accepts 1 and 2 and refuses only versions above `BUNDLE_VERSION`, so a
backup taken before this change still restores.

## Consequences

- `npm run check:modes` drives all of it in Chromium over the seeded 2,000-card
  library: 23/23. The rules that only a browser shows are the reload (seeding
  adds no second Wander), the retune entering exactly one new epoch, the editor
  replacing the view sheet as the single open modal, and a deleted board
  leaving its cards in the feed. 19 unit tests hold the pure rules.
- The editor and the Boards screen print no counts or values (F-18); a slider's
  position is the setting.
- Tag weights are not editable. The editor changes the name, the five composite
  weights and the filters; §7.1.3's per-tag weights stay as seeded or as
  `modeFromView` derived them.
- **A restore can still bring back a card naming a board deleted here** — a
  newer card copy meeting an older board tombstone. The card view shows only
  live boards, but ranking's `board:` tag and the `boardCount` quality prior
  count the stale id. Left as it is: it is cosmetic, and the real fix is the v2
  sync story (ADR 0002).
- A restored board whose name collides with a *different* board is not renamed,
  as a mode would be.
- Neither delete has an undo. Both are tombstones, so one is possible later;
  both ask first, and the confirmation focuses the safe choice.
- A board's palette colours a dot and nothing else. PRD open question 2 — how
  far a board's colour should reach into the feed — is still open.
