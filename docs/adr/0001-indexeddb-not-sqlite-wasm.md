# ADR 0001 — IndexedDB (via Dexie) rather than SQLite-WASM

- **Status** Accepted
- **Date** 2026-09-11
- **Supersedes** —

## Context

Kindling is local-first and single-user, with no sync in v1 (§3). Everything the
product does has to work against on-device storage. Three families of option
were considered.

1. **IndexedDB + a wrapper.** IndexedDB is the only durable, large-capacity,
   universally-available structured store in browsers. Nobody uses it raw — the
   API is callback-driven with an awkward transaction model — so in practice
   this means Dexie or `idb`.
2. **SQLite compiled to WASM, backed by OPFS.** Real SQL, real transactions, and
   FTS5 would give us BM25 ranking (§7.5) for free. Production-proven; several
   large web apps ship it for exactly this reason.
3. **A sync engine** — Replicache/Zero, PowerSync, ElectricSQL, Triplit. This is
   where the industry has actually moved for collaborative local-first apps.

## Decision

**Dexie 4 over IndexedDB.** All feature code reaches it through the narrow
`Repository` interface in `core/db/repo.ts`; nothing above that seam imports
Dexie.

## Rationale

The expected library is on the order of 10³ cards, and the feed ranker reads
**every** live card on every reshuffle — retrievability decay and MMR are global
operations over the candidate set (§7.1). At that size and with that access
pattern, a query planner has nothing to plan. SQLite's advantages are real but
they are advantages for workloads we do not have.

Against that, SQLite-WASM costs:

- ~1MB of WASM competing with a 180KB initial-JS budget (§9.1).
- Worker-only access for OPFS `SyncAccessHandle`, so every read becomes a
  `postMessage` round trip — including on the scroll path.
- No reactivity primitive. Dexie's `liveQuery` gives us "re-render when the
  library changes" directly; with SQLite we would hand-roll invalidation.
- It removes the §7.5 exercise. The PRD is explicit that hand-rolling BM25 is
  one of the highest-value learning tasks in the project; FTS5 would delete it.

Sync engines were rejected on scope. They exist to solve conflict resolution,
auth, and hosting — all of which v1 explicitly does not have (§3). Adopting one
now pays the entire cost for none of the benefit.

## Consequences

- We hand-roll the inverted index and BM25 (§7.5) in a Web Worker. Accepted,
  and desired.
- Migrations are explicit `version(n).stores({...})` blocks. A shipped block is
  never edited, since users hold data at every previously shipped version.
- Blobs need their own strategy, because storing hundreds of megabytes of image
  data in the same store as the records is the wrong shape. See ADR 0003.
- If the library ever outgrows this — far past v1's expected scale — the
  `Repository` seam makes SQLite-WASM an adapter rather than a rewrite.

## Revisit when

Any of: library exceeds ~50k cards; a query needs multi-field joins or
aggregation that cannot be expressed as an indexed range plus an in-memory
pass; or measured feed-ranking time exceeds a frame budget at the p95 library
size.
