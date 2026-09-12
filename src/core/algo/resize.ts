/**
 * Variant geometry (§7.7): a 600px grid variant and a 1600px detail variant.
 *
 * The PRD sizes variants by width only. That breaks on the capture path that
 * matters most: a scrolling LinkedIn screenshot (F-3) can be 1080×20000, and a
 * width-only rule makes its "grid" variant 600×11000 — a 6.6MP decode per grid
 * tile, and past iOS Safari's canvas area limit for the detail variant. So each
 * variant fits a box, capped at 3:1 tall, and the aspect ratio is preserved
 * exactly as far as integer rounding allows (§7.3 packs on it).
 */

export interface Size {
  width: number;
  height: number;
}

export const GRID_BOX: Size = { width: 600, height: 1800 };
export const DETAIL_BOX: Size = { width: 1600, height: 4800 };

/** Scale down to fit `box`. Never enlarges; never returns a zero dimension. */
export function fitWithin(width: number, height: number, box: Size): Size {
  const scale = Math.min(1, box.width / width, box.height / height);
  if (scale === 1) return { width, height };
  return {
    width: Math.max(1, Math.min(box.width, Math.round(width * scale))),
    height: Math.max(1, Math.min(box.height, Math.round(height * scale))),
  };
}

/**
 * The detail variant exists only when the original is larger than the grid
 * variant — otherwise it would be a byte-for-byte re-encode of the same pixels.
 */
export function planVariants(width: number, height: number): { grid: Size; detail: Size | null } {
  const grid = fitWithin(width, height, GRID_BOX);
  const shrunk = grid.width < width || grid.height < height;
  return { grid, detail: shrunk ? fitWithin(width, height, DETAIL_BOX) : null };
}
