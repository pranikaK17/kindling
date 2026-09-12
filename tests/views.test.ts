import { type GridSpec, packMasonry } from '@/core/algo/masonry';
import { newId } from '@/core/db/ids';
import { type Id, LIVE, Mode } from '@/core/db/models';
import { SEEDS } from '@/core/db/seed';
import { MAX_MODE_NAME, checkModeName, modeFromView, paletteFor } from '@/features/feed/modes';
import { NO_FILTERS } from '@/features/feed/order';
import { FLUSH_MS, SeenTracker, restingIndices } from '@/features/feed/seen';
import { contrastRatio } from '@/features/visual/contrast';
import fc from 'fast-check';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * What the feed records as a view, and how a view becomes a mode (F-20).
 */

const spec: GridSpec = { columns: 2, columnWidth: 200, gap: 8, offsetX: 0 };

describe('what counts as seen (§7.1 step 1)', () => {
  it('counts a tile that rests on screen, and not one that is mostly off it', () => {
    // Packed: tile 0 at 0–300 and tile 3 at 308–1108 in column 0; tile 1 at
    // 0–100 and tile 2 at 108–408 in column 1.
    const layout = packMasonry([300, 100, 300, 800], spec);
    const all = [0, 1, 2, 3];
    // Viewport 0–500: tiles 0, 1 and 2 wholly in; tile 3 shows 192 of 800px.
    expect(restingIndices(layout, all, 0, 500)).toEqual([0, 1, 2]);
    // Viewport 100–700: tile 0 shows 200 of 300px (counted); tile 1 is gone;
    // tile 2 is wholly in; tile 3 shows 392 of 800px (not counted).
    expect(restingIndices(layout, all, 100, 700)).toEqual([0, 2]);
  });

  it('never counts a tile outside the viewport, and always counts one wholly inside', () => {
    fc.assert(
      fc.property(
        fc.array(fc.integer({ min: 1, max: 900 }), { maxLength: 60 }),
        fc.integer({ min: 0, max: 6000 }),
        fc.integer({ min: 100, max: 1200 }),
        (heights, top, span) => {
          const layout = packMasonry(heights, spec);
          const all = heights.map((_, i) => i);
          const counted = new Set(restingIndices(layout, all, top, top + span));
          layout.placements.forEach((p, i) => {
            if (p.y + p.height <= top || p.y >= top + span) expect(counted.has(i)).toBe(false);
            if (p.y >= top && p.y + p.height <= top + span) expect(counted.has(i)).toBe(true);
          });
        },
      ),
    );
  });
});

describe('SeenTracker', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const ids = (n: number): Id[] => Array.from({ length: n }, newId);

  function fakeStore(fail = false) {
    const seen: Id[][] = [];
    const shown: Id[][] = [];
    return {
      seen,
      shown,
      store: {
        markSeenMany: async (batch: readonly Id[]) => {
          if (fail) throw new Error('IndexedDB is unavailable');
          seen.push([...batch]);
        },
        pushShown: async (batch: readonly Id[]) => {
          shown.push([...batch]);
        },
      },
    };
  }

  it('writes views in one batch per flush, counting each card once per epoch', async () => {
    const [a, b, c] = ids(3) as [Id, Id, Id];
    const { seen, shown, store } = fakeStore();
    const flushed: number[] = [];
    const tracker = new SeenTracker(store, (at) => flushed.push(at));

    tracker.record([a, b]);
    tracker.record([b, c]);
    expect(seen).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(FLUSH_MS);
    expect(seen).toEqual([[a, b, c]]);
    expect(shown).toEqual([[a, b, c]]);
    expect(flushed).toHaveLength(1);

    // Scrolling back over a card in the same epoch is not a second view.
    tracker.record([a]);
    await vi.advanceTimersByTimeAsync(FLUSH_MS);
    expect(seen).toHaveLength(1);

    // A new epoch — pull-to-refresh, a mode change — can see it again.
    tracker.reset();
    tracker.record([a]);
    await tracker.flush();
    expect(seen).toEqual([[a, b, c], [a]]);
  });

  it('flushes on demand without waiting, and survives a store that fails', async () => {
    const { seen, store } = fakeStore(true);
    const flushed: number[] = [];
    const tracker = new SeenTracker(store, (at) => flushed.push(at));
    tracker.record(ids(2));
    await expect(tracker.flush()).resolves.toBeUndefined();
    expect(seen).toHaveLength(0);
    expect(flushed).toHaveLength(0);
    // Nothing pending, so a later timer tick writes nothing twice.
    await vi.advanceTimersByTimeAsync(FLUSH_MS * 2);
    expect(seen).toHaveLength(0);
  });
});

describe('save this view as a mode (F-20)', () => {
  const wanderSpec = SEEDS.find((s) => s.name === 'Wander');
  if (!wanderSpec) throw new Error('Wander is not seeded');
  const wander = Mode.parse({
    ...wanderSpec,
    id: newId(),
    createdAt: 1,
    updatedAt: 1,
    deletedAt: LIVE,
    isSeeded: true,
    seedRevision: 2,
  });

  it('gives every new mode an accent that meets 3:1 against its ground, deterministically', () => {
    fc.assert(
      fc.property(
        fc.string({ minLength: 1, maxLength: MAX_MODE_NAME }),
        fc.constantFrom(...SEEDS),
        (name, seed) => {
          const palette = paletteFor(name, seed.palette);
          expect(contrastRatio(palette.accent, palette.ground)).toBeGreaterThanOrEqual(3);
          expect(paletteFor(name, seed.palette)).toEqual(palette);
          expect(palette.ground).toBe(seed.palette.ground);
        },
      ),
    );
  });

  it('refuses an empty, overlong or already-used name, ignoring case', () => {
    const existing = [{ name: 'Wander' }, { name: 'Build' }];
    expect(checkModeName('   ', existing)).toBe('empty');
    expect(checkModeName('x'.repeat(MAX_MODE_NAME + 1), existing)).toBe('too-long');
    expect(checkModeName(' wander ', existing)).toBe('taken');
    expect(checkModeName('Weekend', existing)).toBeNull();
  });

  it('stores exactly the filters on screen, and leans towards the filtered keywords', () => {
    const filters = { ...NO_FILTERS, anyKeywords: ['Octopus', 'moss'], hasUrl: true };
    const mode = modeFromView(wander, '  Weekend  ', filters, 1_760_000_000_000);

    expect(Mode.safeParse(mode).success).toBe(true);
    expect(mode.name).toBe('Weekend');
    expect(mode.filters).toEqual(filters);
    expect(mode.tagWeights).toEqual({ octopus: 1, moss: 1 });
    expect(mode.weights).toEqual(wander.weights);
    expect(mode.isSeeded).toBe(false);
    expect(mode.id).not.toBe(wander.id);
  });
});
