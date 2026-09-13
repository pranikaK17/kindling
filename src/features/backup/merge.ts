import { type Id, LIVE, type Mode } from '@/core/db/models';
import { type LibraryRows, type StoredRows, normalise } from '@/core/db/repo';
import { MAX_MODE_NAME } from '@/features/feed/modes';

/**
 * How a backup meets the library already on a device (§9.4, ADR 0011).
 *
 * Rows keep their ids — UUIDv7, minted by the device that created them — so the
 * same card from two devices is one row, and of two copies the later
 * `updatedAt` wins: the last-writer-wins rule ADR 0002 reserves for sync. A tie
 * keeps the stored copy, so restoring one backup twice writes nothing.
 *
 * A restore never deletes. A backup holds live rows only, and a stored
 * tombstone newer than the backup's copy keeps its card deleted.
 *
 * Runs inside the import's transaction (`Repository.importRows`), so it must
 * stay pure and synchronous.
 */
export function planMerge(incoming: LibraryRows, stored: StoredRows): LibraryRows {
  return {
    cards: incoming.cards.filter((c) => newer(c, stored.cards)),
    boards: incoming.boards.filter((b) => newer(b, stored.boards)),
    modes: mergeModes(incoming.modes, stored.modes),
  };
}

function newer<T extends { id: Id; updatedAt: number }>(
  row: T,
  stored: ReadonlyMap<Id, T>,
): boolean {
  const current = stored.get(row.id);
  return current === undefined || row.updatedAt > current.updatedAt;
}

/**
 * Modes match by id, and seeded modes by name as well. Every device seeds its
 * own Build, Learn, Skim and Wander under ids of its own (core/db/seed.ts), so
 * a backup's Wander is not this device's Wander by id, and restoring it would
 * put two in the mode bar. The device's seeded mode stands, deleted or not, as
 * seeding itself leaves it.
 *
 * A mode the user made is restored under its own id. If a different mode here
 * already has its name, the restored one becomes "Name 2": names are how the
 * user tells modes apart, and how seeding finds its own.
 */
function mergeModes(incoming: readonly Mode[], stored: readonly Mode[]): Mode[] {
  const byId = new Map(stored.map((m) => [m.id, m]));
  const seeded = new Set(stored.filter((m) => m.isSeeded).map((m) => normalise(m.name)));
  const taken = new Map<string, Id>();
  for (const m of stored) {
    if (m.deletedAt === LIVE || m.isSeeded) taken.set(normalise(m.name), m.id);
  }

  const out: Mode[] = [];
  for (const mode of incoming) {
    const current = byId.get(mode.id);
    if (!newer(mode, byId)) continue;
    if (!current && mode.isSeeded && seeded.has(normalise(mode.name))) continue;

    if (current && taken.get(normalise(current.name)) === mode.id) {
      taken.delete(normalise(current.name));
    }
    const holder = taken.get(normalise(mode.name));
    const name =
      holder === undefined || holder === mode.id ? mode.name : freeName(mode.name, taken);
    taken.set(normalise(name), mode.id);
    out.push(name === mode.name ? mode : { ...mode, name });
  }
  return out;
}

/** "Name 2", "Name 3", …, cut to fit the mode name limit. */
function freeName(name: string, taken: ReadonlyMap<string, Id>): string {
  const candidate = (n: number): string => {
    const suffix = ` ${n}`;
    return `${name
      .trim()
      .slice(0, MAX_MODE_NAME - suffix.length)
      .trimEnd()}${suffix}`;
  };
  let n = 2;
  while (taken.has(normalise(candidate(n)))) n += 1;
  return candidate(n);
}
