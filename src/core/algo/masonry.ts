/**
 * Masonry packing, and the geometry the virtualiser queries (§7.3).
 *
 * Shortest-column-first greedy packing: each card, in feed order, goes to
 * whichever column is currently shortest. One pass, O(n·columns), no reflow.
 * CSS `column-count` fills a column before starting the next, which breaks the
 * feed order the ranker just computed.
 *
 * Heights are inputs, derived from stored aspect ratios before paint. Nothing
 * here waits on an image, which is what keeps CLS under 0.05 (§9.1).
 */

/**
 * Tile ratios are clamped to between 1:2 (tall) and 3:1 (wide).
 *
 * F-14 says native ratios, never cropped, and that holds for everything the
 * §12.5 quality bar lets in. A shared scrolling screenshot (F-3) does not pass
 * through that bar: at 1080×6000 an uncropped tile in a 200px column is 1,100px
 * tall, one card filling the phone's entire screen. Pinterest makes the same
 * call, truncating very tall pins in its home feed. The tile shows the top of
 * the screenshot; the card view shows all of it.
 */
export const MIN_TILE_RATIO = 1 / 2;
export const MAX_TILE_RATIO = 3;

export function clampRatio(ratio: number): number {
  if (!Number.isFinite(ratio) || ratio <= 0) return 1;
  return Math.min(MAX_TILE_RATIO, Math.max(MIN_TILE_RATIO, ratio));
}

export function tileHeight(ratio: number, columnWidth: number): number {
  return Math.max(1, Math.round(columnWidth / clampRatio(ratio)));
}

export interface GridOptions {
  /** Preferred column width. 236px is Pinterest's desktop column. */
  target?: number;
  gap?: number;
  minColumns?: number;
  maxColumns?: number;
}

export interface GridSpec {
  columns: number;
  columnWidth: number;
  gap: number;
  /** Left inset that centres the columns in the container. */
  offsetX: number;
}

/** Two columns on a phone, rising to six on a wide screen. Whole pixels only. */
export function gridFor(
  containerWidth: number,
  { target = 236, gap = 8, minColumns = 2, maxColumns = 6 }: GridOptions = {},
): GridSpec {
  const width = Math.max(0, containerWidth);
  const fit = Math.floor((width + gap) / (target + gap));
  const columns = Math.max(minColumns, Math.min(maxColumns, fit));
  const columnWidth = Math.max(1, Math.floor((width - gap * (columns - 1)) / columns));
  const used = columns * columnWidth + gap * (columns - 1);
  return { columns, columnWidth, gap, offsetX: Math.max(0, Math.floor((width - used) / 2)) };
}

export interface Placement {
  x: number;
  y: number;
  width: number;
  height: number;
  column: number;
  /** Position within its column, top to bottom. */
  slot: number;
}

export interface MasonryLayout {
  /** Indexed by feed position. */
  placements: readonly Placement[];
  /** Feed positions in each column, top to bottom — so y is ascending. */
  byColumn: readonly (readonly number[])[];
  height: number;
}

export function packMasonry(heights: readonly number[], spec: GridSpec): MasonryLayout {
  const columns = Math.max(1, Math.floor(spec.columns));
  const bottoms = new Array<number>(columns).fill(0);
  const byColumn: number[][] = Array.from({ length: columns }, () => []);
  const placements: Placement[] = [];

  for (let i = 0; i < heights.length; i += 1) {
    // Strict `<`: equal columns resolve to the leftmost, so a tie is stable.
    let column = 0;
    let shortest = bottoms[0] as number;
    for (let c = 1; c < columns; c += 1) {
      const bottom = bottoms[c] as number;
      if (bottom < shortest) {
        shortest = bottom;
        column = c;
      }
    }

    const height = Math.max(1, Math.round(heights[i] as number));
    const members = byColumn[column] as number[];
    placements.push({
      x: spec.offsetX + column * (spec.columnWidth + spec.gap),
      y: shortest,
      width: spec.columnWidth,
      height,
      column,
      slot: members.length,
    });
    members.push(i);
    bottoms[column] = shortest + height + spec.gap;
  }

  const tallest = Math.max(0, ...bottoms);
  return { placements, byColumn, height: heights.length === 0 ? 0 : tallest - spec.gap };
}

const at = (layout: MasonryLayout, index: number): Placement =>
  layout.placements[index] as Placement;

/**
 * Feed positions whose tiles intersect [top, bottom), ascending.
 *
 * Within one column both y and y + height increase down the column, so each
 * column is a binary search and a short scan: O(columns · log n + visible).
 */
export function visibleIndices(layout: MasonryLayout, top: number, bottom: number): number[] {
  const out: number[] = [];
  if (!(bottom > top)) return out;

  for (const members of layout.byColumn) {
    let lo = 0;
    let hi = members.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      const p = at(layout, members[mid] as number);
      if (p.y + p.height > top) hi = mid;
      else lo = mid + 1;
    }
    for (let k = lo; k < members.length; k += 1) {
      const index = members[k] as number;
      if (at(layout, index).y >= bottom) break;
      out.push(index);
    }
  }
  return out.sort((a, b) => a - b);
}

export type Direction = 'up' | 'down' | 'left' | 'right';

/**
 * Spatial keyboard navigation (§9.2). Up and down move within a column; left
 * and right move to the nearest non-empty column, landing on the tile whose
 * vertical centre is closest. A masonry grid has no rows, so "the card to the
 * left" can only mean the one level with this one.
 */
export function neighbour(
  layout: MasonryLayout,
  index: number,
  direction: Direction,
): number | null {
  const here = layout.placements[index];
  if (!here) return null;

  if (direction === 'up' || direction === 'down') {
    const members = layout.byColumn[here.column] ?? [];
    return members[here.slot + (direction === 'down' ? 1 : -1)] ?? null;
  }

  const step = direction === 'right' ? 1 : -1;
  const centre = here.y + here.height / 2;
  for (let c = here.column + step; c >= 0 && c < layout.byColumn.length; c += step) {
    const members = layout.byColumn[c] ?? [];
    if (members.length > 0) return nearestByCentre(layout, members, centre);
  }
  return null;
}

function nearestByCentre(
  layout: MasonryLayout,
  members: readonly number[],
  centre: number,
): number {
  let lo = 0;
  let hi = members.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    const p = at(layout, members[mid] as number);
    if (p.y + p.height / 2 >= centre) hi = mid;
    else lo = mid + 1;
  }
  const after = members[lo];
  const before = members[lo - 1];
  if (after === undefined) return before as number;
  if (before === undefined) return after;
  const pb = at(layout, before);
  const pa = at(layout, after);
  // Ties go up, so moving back and forth does not drift down the page.
  return centre - (pb.y + pb.height / 2) <= pa.y + pa.height / 2 - centre ? before : after;
}

/** Page Up and Page Down (§9.2): the tile in this column about `distance` away. */
export function pageFrom(
  layout: MasonryLayout,
  from: number,
  direction: 1 | -1,
  distance: number,
): number {
  const start = layout.placements[from];
  if (!start) return from;
  let current = from;
  for (;;) {
    const next = neighbour(layout, current, direction === 1 ? 'down' : 'up');
    if (next === null) return current;
    current = next;
    const p = layout.placements[next];
    if (p && Math.abs(p.y - start.y) >= distance) return current;
  }
}
