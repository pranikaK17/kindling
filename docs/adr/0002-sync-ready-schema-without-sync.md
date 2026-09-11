# ADR 0002 — A sync-ready schema, with no sync in v1

- **Status** Accepted
- **Date** 2026-09-11

## Context

§3 defers multi-device sync to v2 "with a documented migration path". The
cheapest way to honour that is not to build sync, and not to ignore it either —
it is to avoid the schema decisions that would make sync a rewrite.

Three v1 choices would each independently force a full data migration later:

- **Autoincrement primary keys.** Two devices offline both mint `id: 47`. There
  is no recovery from this except reissuing every id and rewriting every
  reference.
- **Hard deletes.** A deletion that leaves no trace cannot be propagated. On
  first sync the row simply comes back from the other device, and the user
  watches deleted cards resurrect.
- **No mutation log.** Last-write-wins needs per-row timestamps; anything better
  needs an ordered record of operations. Neither can be reconstructed after the
  fact.

## Decision

Pay the (small) cost of all three now:

- **UUIDv7 primary keys** (`core/db/ids.ts`). Client-generated, collision-free
  across devices, and time-sortable — so we keep the creation ordering an
  autoincrement key would have given us.
- **Tombstones.** `deletedAt` on `cards`, `boards`, `modes`; every read path
  filters to live rows. Deletion is an update, never a `delete`.
- **`updatedAt` on every mutable row**, which is the minimum viable LWW input.
- **An `outbox` table**, written inside the same transaction as each mutation.
  It is unread in v1 and that is the point: on the day sync arrives, the log
  already exists and already has correct causal ordering.

## Note on the tombstone encoding

`deletedAt` is `number` with `0` meaning live — **not** `number | null`.

This is not a style preference. IndexedDB omits a record from an index entirely
when the indexed field is `null`. With a nullable tombstone, `deletedAt` is
indexed but every live row — that is, every row anyone ever queries — is
invisible to it, so `where('deletedAt')` silently returns nothing and the
fallback is a full scan on the hottest read path in the app. A sentinel keeps it
an index range. `tests/db.test.ts` has a regression test named for this trap.

## Consequences

- Ids are 36-char strings rather than integers: larger keys, negligible at this
  scale.
- Tombstones accumulate. Acceptable for a single-user library; a compaction pass
  can drop tombstones older than the sync horizon once there is a sync horizon.
- The outbox grows unbounded in v1. It is truncated on export and is the one
  table safe to clear.
