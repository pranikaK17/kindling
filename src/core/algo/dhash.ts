/**
 * dHash — a 64-bit difference hash (§7.4). Implements the fingerprint behind
 * F-9's convergence guard and duplicate-save detection.
 *
 *   1. Downsample to 9×8 greyscale.
 *   2. For each row, compare adjacent pixels: 8 bits × 8 rows = 64 bits.
 *   3. Near-duplicate when the Hamming distance is below 10.
 *
 * The downsample is an area average done here rather than a single
 * `drawImage` to a 9×8 canvas. Browser canvas scaling is bilinear-ish and
 * samples only a few source pixels per target pixel on a large reduction, so
 * the same image drawn at two sizes can alias to different grids — which
 * defeats a hash whose whole job is scale invariance. The worker draws to a
 * small intermediate (≤100px) and this module does the final exact reduction.
 */

export const DHASH_COLS = 9;
export const DHASH_ROWS = 8;

/** §7.4: two images are near-duplicates when their distance is below this. */
export const NEAR_DUPLICATE_DISTANCE = 10;

const HEX16 = /^[0-9a-f]{16}$/;

/**
 * Rec. 601 luma with integer weights, so it is exact for grey input and
 * monotone in every channel. Alpha composites over black: a fully transparent
 * pixel's RGB is undefined by every format, so it must not vote.
 */
export function toGrey(rgba: ArrayLike<number>, width: number, height: number): Float64Array {
  const count = width * height;
  const out = new Float64Array(count);
  for (let i = 0; i < count; i += 1) {
    const o = i * 4;
    const luma =
      ((rgba[o] ?? 0) * 299 + (rgba[o + 1] ?? 0) * 587 + (rgba[o + 2] ?? 0) * 114) / 1000;
    out[i] = (luma * (rgba[o + 3] ?? 255)) / 255;
  }
  return out;
}

/**
 * Area-weighted resample of one line. Sums before dividing, so an integer
 * upscale followed by this reduction reproduces the original values exactly
 * rather than to within floating-point noise — which is what lets the scale
 * invariance property test demand equality.
 */
function resampleLine(
  read: (i: number) => number,
  length: number,
  outLength: number,
  write: (o: number, value: number) => void,
): void {
  const scale = length / outLength;
  for (let o = 0; o < outLength; o += 1) {
    const start = o * scale;
    const end = (o + 1) * scale;
    const last = Math.min(length, Math.ceil(end));
    let sum = 0;
    for (let i = Math.floor(start); i < last; i += 1) {
      sum += read(i) * (Math.min(end, i + 1) - Math.max(start, i));
    }
    write(o, sum / scale);
  }
}

/** Separable area resample. Works for reduction and enlargement alike. */
export function areaResample(
  src: ArrayLike<number>,
  width: number,
  height: number,
  outWidth: number,
  outHeight: number,
): Float64Array {
  const rows = new Float64Array(outWidth * height);
  for (let y = 0; y < height; y += 1) {
    resampleLine(
      (x) => src[y * width + x] ?? 0,
      width,
      outWidth,
      (o, v) => {
        rows[y * outWidth + o] = v;
      },
    );
  }

  const out = new Float64Array(outWidth * outHeight);
  for (let x = 0; x < outWidth; x += 1) {
    resampleLine(
      (y) => rows[y * outWidth + x] ?? 0,
      height,
      outHeight,
      (o, v) => {
        out[o * outWidth + x] = v;
      },
    );
  }
  return out;
}

const hex8 = (n: number): string => (n >>> 0).toString(16).padStart(8, '0');

/** The hash of an already-reduced 9×8 grid, row-major. Left brighter → 1. */
export function dhashFromGrid(grid: ArrayLike<number>): string {
  let hi = 0;
  let lo = 0;
  for (let row = 0; row < DHASH_ROWS; row += 1) {
    for (let col = 0; col < DHASH_COLS - 1; col += 1) {
      const i = row * DHASH_COLS + col;
      const bit = (grid[i] ?? 0) > (grid[i + 1] ?? 0) ? 1 : 0;
      if (row < DHASH_ROWS / 2) hi = ((hi << 1) | bit) >>> 0;
      else lo = ((lo << 1) | bit) >>> 0;
    }
  }
  return `${hex8(hi)}${hex8(lo)}`;
}

export function dhash(rgba: ArrayLike<number>, width: number, height: number): string {
  const grey = toGrey(rgba, width, height);
  return dhashFromGrid(areaResample(grey, width, height, DHASH_COLS, DHASH_ROWS));
}

// ─── Comparison ──────────────────────────────────────────────────────────────

/**
 * A hash split into two unsigned 32-bit halves.
 *
 * The record stores 16 hex chars (see the DHash note in core/db/models.ts). The
 * Phase 0 log planned to widen to BigInt for comparison; two Number halves are
 * used instead, because BigInt XOR allocates a heap object per comparison and
 * has no popcount, while `x ^ y` on 32-bit Numbers stays in the engine's
 * integer fast path. Same result, no allocation in the scan loop.
 */
export interface DHashBits {
  hi: number;
  lo: number;
}

export function parseDHash(hex: string): DHashBits {
  if (!HEX16.test(hex)) throw new Error(`Not a 16-hex-char dHash: ${hex}`);
  return {
    hi: Number.parseInt(hex.slice(0, 8), 16) >>> 0,
    lo: Number.parseInt(hex.slice(8), 16) >>> 0,
  };
}

/** Branch-free SWAR popcount. */
function popcount32(value: number): number {
  let x = value >>> 0;
  x -= (x >>> 1) & 0x55555555;
  x = (x & 0x33333333) + ((x >>> 2) & 0x33333333);
  x = (x + (x >>> 4)) & 0x0f0f0f0f;
  return Math.imul(x, 0x01010101) >>> 24;
}

export const hammingBits = (a: DHashBits, b: DHashBits): number =>
  popcount32(a.hi ^ b.hi) + popcount32(a.lo ^ b.lo);

export const hammingDistance = (a: string, b: string): number =>
  hammingBits(parseDHash(a), parseDHash(b));

/**
 * Closest distance from `target` to anything in `library`; +Infinity when the
 * library is empty. A linear scan is correct here: §7.4 puts 2,000 hashes at
 * sub-millisecond, so an index would be complexity with nothing to buy.
 */
export function nearestDistance(target: DHashBits, library: readonly DHashBits[]): number {
  let best = Number.POSITIVE_INFINITY;
  for (const other of library) {
    const d = hammingBits(target, other);
    if (d < best) {
      best = d;
      if (d === 0) break;
    }
  }
  return best;
}

export const isNearDuplicate = (a: string, b: string): boolean =>
  hammingDistance(a, b) < NEAR_DUPLICATE_DISTANCE;
