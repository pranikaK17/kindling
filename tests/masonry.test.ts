import {
  type GridSpec,
  MAX_TILE_RATIO,
  MIN_TILE_RATIO,
  type Placement,
  gridFor,
  neighbour,
  packMasonry,
  tileHeight,
  visibleIndices,
} from '@/core/algo/masonry';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

/**
 * §7.3 geometry. The virtualiser trusts every one of these properties: that a
 * tile's position is known before paint, that a query returns exactly the
 * tiles on screen, and that a late change to one card cannot move anything the
 * user is looking at.
 */

const heightsArb = (minLength = 0) =>
  fc.array(fc.integer({ min: 1, max: 600 }), { minLength, maxLength: 90 });
const columnsArb = fc.integer({ min: 1, max: 6 });
const spec = (columns: number): GridSpec => ({ columns, columnWidth: 200, gap: 8, offsetX: 12 });
const at = (placements: readonly Placement[], i: number): Placement => placements[i] as Placement;

describe('grid sizing', () => {
  it('fits whole-pixel columns inside the container, between two and six of them', () => {
    fc.assert(
      fc.property(fc.integer({ min: 240, max: 4000 }), (width) => {
        const g = gridFor(width);
        expect(g.columns).toBeGreaterThanOrEqual(2);
        expect(g.columns).toBeLessThanOrEqual(6);
        expect(Number.isInteger(g.columnWidth)).toBe(true);
        expect(
          g.offsetX * 2 + g.columns * g.columnWidth + (g.columns - 1) * g.gap,
        ).toBeLessThanOrEqual(width);
      }),
    );
    expect(gridFor(412).columns).toBe(2);
    expect(gridFor(1280).columns).toBe(5);
  });

  it('derives tile height from the ratio alone, clamped to between 1:2 and 3:1', () => {
    fc.assert(
      fc.property(
        fc.double({ min: 0.01, max: 50, noNaN: true }),
        fc.double({ min: 0.01, max: 50, noNaN: true }),
        fc.integer({ min: 50, max: 400 }),
        (r1, r2, w) => {
          const [narrow, wide] = r1 <= r2 ? [r1, r2] : [r2, r1];
          expect(tileHeight(narrow, w)).toBeGreaterThanOrEqual(tileHeight(wide, w));
          expect(tileHeight(r1, w)).toBeLessThanOrEqual(Math.round(w / MIN_TILE_RATIO));
          expect(tileHeight(r1, w)).toBeGreaterThanOrEqual(Math.round(w / MAX_TILE_RATIO));
        },
      ),
    );
    expect(tileHeight(Number.NaN, 200)).toBe(200);
    expect(tileHeight(1080 / 6000, 200)).toBe(400);
  });
});

describe('shortest-column-first packing (§7.3)', () => {
  it('places each card, in feed order, at the bottom of the shortest column', () => {
    fc.assert(
      fc.property(heightsArb(), columnsArb, (heights, columns) => {
        const s = spec(columns);
        const { placements, height } = packMasonry(heights, s);
        const bottoms = new Array<number>(columns).fill(0);
        heights.forEach((h, i) => {
          const p = at(placements, i);
          const shortest = Math.min(...bottoms);
          expect(p.column).toBe(bottoms.indexOf(shortest));
          expect(p.y).toBe(shortest);
          expect(p.height).toBe(h);
          expect(p.x).toBe(s.offsetX + p.column * (s.columnWidth + s.gap));
          bottoms[p.column] = p.y + p.height + s.gap;
        });
        const lowest = Math.max(0, ...placements.map((p) => p.y + p.height));
        expect(height).toBe(lowest);
      }),
    );
  });

  it('stacks each column without overlap, and indexes it top to bottom', () => {
    fc.assert(
      fc.property(heightsArb(), columnsArb, (heights, columns) => {
        const layout = packMasonry(heights, spec(columns));
        const seen = new Set<number>();
        layout.byColumn.forEach((members, column) => {
          members.forEach((index, slot) => {
            seen.add(index);
            const p = at(layout.placements, index);
            expect(p.column).toBe(column);
            expect(p.slot).toBe(slot);
            if (slot > 0) {
              const above = at(layout.placements, members[slot - 1] as number);
              expect(p.y).toBe(above.y + above.height + 8);
              expect(index).toBeGreaterThan(members[slot - 1] as number);
            }
          });
        });
        expect(seen.size).toBe(heights.length);
      }),
    );
  });

  it('never moves a card above a card whose height changed', () => {
    // What makes a late visual change safe to re-pack: when enrichment changes
    // a card below the viewport, every tile above it — everything on screen —
    // keeps its exact position.
    fc.assert(
      fc.property(
        heightsArb(1),
        columnsArb,
        fc.nat(),
        fc.integer({ min: 1, max: 600 }),
        (heights, columns, pick, replacement) => {
          const i = pick % heights.length;
          const s = spec(columns);
          const before = packMasonry(heights, s);
          const changed = [...heights];
          changed[i] = replacement;
          const after = packMasonry(changed, s);

          const top = at(before.placements, i).y;
          before.placements.forEach((p, j) => {
            if (j !== i && p.y <= top) expect(after.placements[j]).toEqual(p);
          });
          expect(at(after.placements, i).y).toBe(top);
        },
      ),
    );
  });
});

describe('viewport queries', () => {
  it('returns exactly the tiles that intersect the band', () => {
    fc.assert(
      fc.property(
        heightsArb(),
        columnsArb,
        fc.integer({ min: -500, max: 8000 }),
        fc.integer({ min: 1, max: 2000 }),
        (heights, columns, top, span) => {
          const layout = packMasonry(heights, spec(columns));
          const brute = layout.placements.flatMap((p, i) =>
            p.y < top + span && p.y + p.height > top ? [i] : [],
          );
          expect(visibleIndices(layout, top, top + span)).toEqual(brute);
        },
      ),
    );
  });
});

describe('spatial keyboard navigation (§9.2)', () => {
  it('moves up and down within a column, and back again', () => {
    fc.assert(
      fc.property(heightsArb(1), columnsArb, (heights, columns) => {
        const layout = packMasonry(heights, spec(columns));
        heights.forEach((_, i) => {
          const p = at(layout.placements, i);
          const down = neighbour(layout, i, 'down');
          if (down === null)
            expect(p.slot).toBe((layout.byColumn[p.column] as number[]).length - 1);
          else {
            expect(at(layout.placements, down).column).toBe(p.column);
            expect(neighbour(layout, down, 'up')).toBe(i);
          }
          if (p.slot === 0) expect(neighbour(layout, i, 'up')).toBeNull();
        });
      }),
    );
  });

  it('moves sideways to the adjacent column, onto the tile level with this one', () => {
    fc.assert(
      fc.property(heightsArb(1), columnsArb, (heights, columns) => {
        const layout = packMasonry(heights, spec(columns));
        heights.forEach((_, i) => {
          const p = at(layout.placements, i);
          const centre = p.y + p.height / 2;
          for (const [dir, step] of [
            ['left', -1],
            ['right', 1],
          ] as const) {
            const target = neighbour(layout, i, dir);
            const column = layout.byColumn[p.column + step];
            if (!column || column.length === 0) {
              expect(target).toBeNull();
              continue;
            }
            expect(target).not.toBeNull();
            const t = at(layout.placements, target as number);
            expect(t.column).toBe(p.column + step);
            const best = Math.min(
              ...column.map((k) =>
                Math.abs(at(layout.placements, k).y + at(layout.placements, k).height / 2 - centre),
              ),
            );
            expect(Math.abs(t.y + t.height / 2 - centre)).toBe(best);
          }
        });
      }),
    );
  });
});
