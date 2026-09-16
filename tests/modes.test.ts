import { db } from '@/core/db/db';
import { newId } from '@/core/db/ids';
import { Card, type Id, LIVE, Mode, TEMPLATE_RATIO } from '@/core/db/models';
import { DexieRepository } from '@/core/db/repo';
import { SEED_REVISION, seedModes, seedNameOf } from '@/core/db/seed';
import { planMerge } from '@/features/backup/merge';
import { MAX_BOARD_NAME, checkBoardName, newBoard, renameBoard } from '@/features/boards/boards';
import { type ModeEdit, canDeleteMode, checkModeName, editMode } from '@/features/feed/modes';
import { matchesFilters } from '@/features/feed/order';
import { contrastRatio } from '@/features/visual/contrast';
import fc from 'fast-check';
import { beforeEach, describe, expect, it } from 'vitest';

/** Mode editing and boards (F-19, F-20, §5; ADR 0012). */

const repo = new DexieRepository(db);
const T0 = Date.UTC(2026, 6, 1);

function must<T>(value: T | null | undefined): T {
  if (value === null || value === undefined) throw new Error('expected a value');
  return value;
}

function card(over: Partial<Card> = {}): Card {
  return Card.parse({
    id: newId(),
    createdAt: T0,
    updatedAt: T0,
    deletedAt: LIVE,
    title: 'On caching',
    url: null,
    note: null,
    keywords: ['octopus'],
    boardIds: [],
    visual: {
      kind: 'quote',
      template: 'field',
      text: 'Cache invalidation is the hard part.',
      ratio: TEMPLATE_RATIO.field,
      ground: '#101014',
      ink: '#f0ece4',
    },
    visualLocked: false,
    lastSeenAt: null,
    viewCount: 0,
    openCount: 0,
    stability: 1,
    dhash: null,
    ...over,
  });
}

const mode = (over: Partial<Mode>): Mode =>
  Mode.parse({
    id: newId(),
    createdAt: T0,
    updatedAt: T0,
    deletedAt: LIVE,
    name: 'Weekend',
    palette: { ground: '#0b0b0f', ink: '#f0ece4', accent: '#f2c14e' },
    tagWeights: {},
    filters: { boardIds: [], anyKeywords: [], hasNote: null, hasUrl: null },
    weights: { affinity: 0, staleness: 1, quality: 0, jitter: 0.05, lambda: 0.65 },
    isSeeded: false,
    seedRevision: 0,
    ...over,
  });

const editOf = (m: Mode, over: Partial<ModeEdit> = {}): ModeEdit => ({
  name: m.name,
  weights: m.weights,
  filters: m.filters,
  ...over,
});

const live = async (): Promise<Mode[]> => repo.allModes();
const named = async (name: string): Promise<Mode> =>
  must((await live()).find((m) => m.name === name));

beforeEach(async () => {
  await db.open();
  await Promise.all(db.tables.map((table) => table.clear()));
});

// ─── Editing ─────────────────────────────────────────────────────────────────

describe('editing a mode (F-19, F-20)', () => {
  it('clears isSeeded and keeps the seed it began as', async () => {
    await seedModes();
    const wander = await named('Wander');
    const weights = { ...wander.weights, jitter: 0.2 };
    const edited = editMode(wander, editOf(wander, { name: '  Drift ', weights }), T0);

    expect(edited).toMatchObject({ id: wander.id, name: 'Drift', weights, isSeeded: false });
    expect(edited.seedName).toBe('Wander');
    expect(edited.palette).toEqual(wander.palette);
    expect(edited.updatedAt).toBeGreaterThan(wander.updatedAt);
  });

  it('returns the mode itself when nothing changed, so an unchanged save clears no seed', async () => {
    await seedModes();
    const wander = await named('Wander');
    expect(editMode(wander, editOf(wander, { name: ' Wander ' }), T0)).toBe(wander);
  });

  it('always yields a valid mode of the same lineage, for any tuning', () => {
    const unit = fc.double({ min: 0, max: 1, noNaN: true });
    fc.assert(
      fc.property(
        fc.constantFrom(
          mode({ name: 'Wander', isSeeded: true }),
          mode({ name: 'Drift', seedName: 'Wander' }),
          mode({}),
        ),
        fc.record({ affinity: unit, staleness: unit, quality: unit, jitter: unit, lambda: unit }),
        fc.constantFrom(true, false, null),
        (m, weights, hasUrl) => {
          const edited = editMode(m, editOf(m, { weights, filters: { ...m.filters, hasUrl } }), T0);
          expect(Mode.safeParse(edited).success).toBe(true);
          expect(seedNameOf(edited)).toBe(seedNameOf(m));
          if (edited !== m) expect(edited.isSeeded).toBe(false);
        },
      ),
    );
  });

  it('lets a mode keep its own name, and no other', async () => {
    await seedModes();
    const modes = await live();
    const wander = await named('Wander');
    expect(checkModeName('WANDER', modes, wander.id)).toBeNull();
    expect(checkModeName('build', modes, wander.id)).toBe('taken');
    expect(checkModeName('build', modes)).toBe('taken');
  });

  it('reads a seeded row from before editing existed as its own seed', () => {
    const raw = { name: 'Learn', isSeeded: true } as Mode;
    expect(seedNameOf(raw)).toBe('Learn');
    expect(seedNameOf({ name: 'Weekend', isSeeded: false } as Mode)).toBeNull();
  });
});

describe('seeding after an edit', () => {
  it('never overwrites a retuned seeded mode, and never seeds a renamed one again', async () => {
    await seedModes();
    const wander = await named('Wander');
    const build = await named('Build');
    const drift = editMode(wander, editOf(wander, { name: 'Drift' }), T0);
    const tuned = editMode(
      build,
      editOf(build, { weights: { ...build.weights, affinity: 0.1 } }),
      T0,
    );
    await repo.putMode(drift);
    await repo.putMode(tuned);
    // As if both were written under an older seed revision.
    await db.modes.bulkUpdate([
      { key: drift.id, changes: { seedRevision: SEED_REVISION - 1 } },
      { key: tuned.id, changes: { seedRevision: SEED_REVISION - 1 } },
    ]);

    await seedModes();
    const after = await live();
    expect(after.map((m) => m.name).sort()).toEqual(['Build', 'Drift', 'Learn', 'Skim']);
    expect((await named('Build')).weights.affinity).toBe(0.1);
    expect(await db.modes.count()).toBe(4);

    const rows = await db.modes.toArray();
    await seedModes();
    expect(await db.modes.toArray()).toEqual(rows);
  });

  it('does not seed again a mode that was edited and then deleted', async () => {
    await seedModes();
    const skim = await named('Skim');
    await repo.putMode(editMode(skim, editOf(skim, { name: 'Glance' }), T0));
    expect(await repo.deleteMode(skim.id)).toBe(true);
    await seedModes();
    expect((await live()).map((m) => m.name).sort()).toEqual(['Build', 'Learn', 'Wander']);
  });
});

describe('deleting a mode', () => {
  it('tombstones it, queues the delete, and refuses the last live mode', async () => {
    await seedModes();
    const [a, b, c, d] = await live();
    for (const m of [a, b, c]) expect(await repo.deleteMode(must(m).id)).toBe(true);
    expect(await repo.deleteMode(must(d).id)).toBe(false);
    expect((await live()).map((m) => m.id)).toEqual([must(d).id]);
    expect((await db.modes.get(must(a).id))?.deletedAt).toBeGreaterThan(0);

    const deletes = (await db.outbox.toArray()).filter(
      (e) => e.table === 'modes' && e.op === 'delete',
    );
    expect(deletes).toHaveLength(3);
    expect(canDeleteMode([must(d)])).toBe(false);
    expect(canDeleteMode([must(c), must(d)])).toBe(true);
  });
});

// ─── Boards ──────────────────────────────────────────────────────────────────

describe('boards (§5)', () => {
  it('refuses an empty, overlong or already-used name, ignoring case, but not its own', () => {
    const kitchen = newBoard('Kitchen', T0);
    const existing = [kitchen, newBoard('Garden', T0)];
    expect(checkBoardName(' ', existing)).toBe('empty');
    expect(checkBoardName('x'.repeat(MAX_BOARD_NAME + 1), existing)).toBe('too-long');
    expect(checkBoardName(' kitchen', existing)).toBe('taken');
    expect(checkBoardName('KITCHEN', existing, kitchen.id)).toBeNull();
    expect(checkBoardName('garden', existing, kitchen.id)).toBe('taken');
  });

  it('gets a deterministic palette whose accent meets 3:1, and keeps it when renamed', () => {
    fc.assert(
      fc.property(
        fc.string({ minLength: 1, maxLength: MAX_BOARD_NAME }).filter((s) => s.trim() !== ''),
        (name) => {
          const board = newBoard(name, T0);
          expect(contrastRatio(board.palette.accent, board.palette.ground)).toBeGreaterThanOrEqual(
            3,
          );
          expect(newBoard(name, T0 + 1).palette).toEqual(board.palette);
          const renamed = renameBoard(board, 'Elsewhere', T0);
          expect(renamed).toMatchObject({
            id: board.id,
            palette: board.palette,
            name: 'Elsewhere',
          });
          expect(renamed.updatedAt).toBeGreaterThan(board.updatedAt);
        },
      ),
    );
  });

  it('puts a card on boards: deduplicated, live boards only, as a queued edit', async () => {
    const kitchen = newBoard('Kitchen', T0);
    const gone = newBoard('Gone', T0);
    await repo.putBoard(kitchen);
    await repo.putBoard(gone);
    await repo.deleteBoard(gone.id);
    const c = card();
    await repo.putCard(c);
    await db.outbox.clear();

    const updated = await repo.setCardBoards(c.id, [kitchen.id, kitchen.id, gone.id, newId()]);
    expect(updated?.boardIds).toEqual([kitchen.id]);
    expect(must(updated).updatedAt).toBeGreaterThan(c.updatedAt);
    expect((await repo.cardsByBoard(kitchen.id)).map((x) => x.id)).toEqual([c.id]);
    expect(await db.outbox.count()).toBe(1);

    await repo.deleteCard(c.id);
    expect(await repo.setCardBoards(c.id, [])).toBeUndefined();
  });

  describe('deleting a board', () => {
    async function library() {
      const a = newBoard('Kitchen', T0);
      const b = newBoard('Garden', T0);
      await repo.putBoard(a);
      await repo.putBoard(b);
      const both = card({ boardIds: [a.id, b.id] });
      const onlyA = card({ boardIds: [a.id] });
      const onlyB = card({ boardIds: [b.id] });
      for (const c of [both, onlyA, onlyB]) await repo.putCard(c);
      const byA = mode({
        name: 'Cooking',
        filters: { boardIds: [a.id], anyKeywords: [], hasNote: null, hasUrl: null },
      });
      const byBoth = mode({
        name: 'Outside',
        filters: { boardIds: [a.id, b.id], anyKeywords: ['moss'], hasNote: null, hasUrl: true },
      });
      const byNone = mode({ name: 'Any' });
      for (const m of [byA, byBoth, byNone]) await repo.putMode(m);
      await db.outbox.clear();
      return { a, b, both, onlyA, onlyB, byA, byBoth, byNone };
    }

    const get = async (id: Id) => must(await db.cards.get(id));
    const getMode = async (id: Id) => must(await db.modes.get(id));

    it('keeps its cards, takes it off them and out of every mode, in one queued edit', async () => {
      const { a, b, both, onlyA, onlyB, byA, byBoth, byNone } = await library();
      await repo.deleteBoard(a.id);

      expect((await repo.allBoards()).map((x) => x.id)).toEqual([b.id]);
      expect((await db.boards.get(a.id))?.deletedAt).toBeGreaterThan(0);

      expect((await repo.allCards()).map((c) => c.id).sort()).toEqual(
        [both.id, onlyA.id, onlyB.id].sort(),
      );
      expect((await get(both.id)).boardIds).toEqual([b.id]);
      expect((await get(onlyA.id)).boardIds).toEqual([]);
      expect(await get(onlyB.id)).toEqual(onlyB);
      for (const c of [both, onlyA])
        expect((await get(c.id)).updatedAt).toBeGreaterThan(c.updatedAt);

      expect((await getMode(byA.id)).filters.boardIds).toEqual([]);
      expect((await getMode(byBoth.id)).filters).toEqual({ ...byBoth.filters, boardIds: [b.id] });
      expect(await getMode(byNone.id)).toEqual(byNone);
      expect(matchesFilters(await get(onlyA.id), (await getMode(byBoth.id)).filters)).toBe(false);

      const outbox = await db.outbox.toArray();
      expect(outbox.map((e) => `${e.table}:${e.op}:${e.rowId}`).sort()).toEqual(
        [
          `boards:delete:${a.id}`,
          `cards:put:${both.id}`,
          `cards:put:${onlyA.id}`,
          `modes:put:${byA.id}`,
          `modes:put:${byBoth.id}`,
        ].sort(),
      );
    });

    it('writes nothing the second time', async () => {
      const { a } = await library();
      await repo.deleteBoard(a.id);
      const snapshot = await Promise.all([
        db.cards.toArray(),
        db.modes.toArray(),
        db.boards.toArray(),
        db.outbox.count(),
      ]);
      await repo.deleteBoard(a.id);
      expect(
        await Promise.all([
          db.cards.toArray(),
          db.modes.toArray(),
          db.boards.toArray(),
          db.outbox.count(),
        ]),
      ).toEqual(snapshot);
    });

    it('is not undone by restoring a backup made before it', async () => {
      const { a, both, byA } = await library();
      const board = must(await db.boards.get(a.id));
      await repo.deleteBoard(a.id);
      const stored = {
        cards: new Map((await db.cards.toArray()).map((c) => [c.id, c])),
        boards: new Map((await db.boards.toArray()).map((x) => [x.id, x])),
        modes: await db.modes.toArray(),
      };
      const older = { cards: [both], boards: [board], modes: [byA] };
      expect(planMerge(older, stored)).toEqual({ cards: [], boards: [], modes: [] });
    });
  });
});

// ─── Restore meets an edited seeded mode ────────────────────────────────────

describe('restoring edited seeded modes (ADR 0012)', () => {
  const merge = (incoming: Mode[], here: Mode[]): Mode[] =>
    planMerge(
      { cards: [], boards: [], modes: incoming },
      { cards: new Map(), boards: new Map(), modes: here },
    ).modes;
  const apply = (here: Mode[], written: Mode[]): Mode[] => {
    const rows = new Map(here.map((m) => [m.id, m]));
    for (const m of written) rows.set(m.id, m);
    return [...rows.values()];
  };

  const pristine = mode({ name: 'Wander', isSeeded: true, seedName: 'Wander' });

  it("a backup's tuned Wander replaces this device's untouched one, keeping its name", () => {
    const tuned = mode({ name: 'Wander', seedName: 'Wander', updatedAt: T0 + 5 });
    const written = merge([tuned], [pristine]);
    expect(written).toHaveLength(2);
    expect(must(written.find((m) => m.id === pristine.id)).deletedAt).toBeGreaterThan(0);
    expect(must(written.find((m) => m.id === tuned.id)).name).toBe('Wander');

    const after = apply([pristine], written);
    expect(after.filter((m) => m.deletedAt === LIVE).map((m) => m.name)).toEqual(['Wander']);
    expect(merge([tuned], after)).toEqual([]);
  });

  it('…renamed, too', () => {
    const drift = mode({ name: 'Drift', seedName: 'Wander' });
    const written = merge([drift], [pristine]);
    expect(written.map((m) => [m.name, m.deletedAt > 0])).toEqual([
      ['Wander', true],
      ['Drift', false],
    ]);
  });

  it("never lets a backup's untouched copy replace one edited here", () => {
    const here = mode({ name: 'Drift', seedName: 'Wander', updatedAt: T0 });
    expect(merge([mode({ name: 'Wander', isSeeded: true, updatedAt: T0 + 9 })], [here])).toEqual(
      [],
    );
  });

  it('keeps both of two edited copies of one seed, under distinct names', () => {
    const here = mode({ name: 'Wander', seedName: 'Wander' });
    const written = merge([mode({ name: 'Wander', seedName: 'Wander' })], [here]);
    expect(written.map((m) => [m.name, m.deletedAt])).toEqual([['Wander 2', LIVE]]);
  });

  it('seeds nothing after such a restore', async () => {
    await seedModes();
    const tuned = mode({ name: 'Wander', seedName: 'Wander', updatedAt: Date.now() + 1 });
    await repo.importRows({ cards: [], boards: [], modes: [tuned] }, planMerge);
    await seedModes();
    const names = (await live()).map((m) => m.name).sort();
    expect(names).toEqual(['Build', 'Learn', 'Skim', 'Wander']);
    expect((await named('Wander')).id).toBe(tuned.id);
    expect(await db.modes.count()).toBe(5);
  });
});
