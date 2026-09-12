import { mulberry32 } from './prng';

/**
 * Dominant colours by k-means, k=3 (§7.7) — for the placeholder tint and board
 * palette derivation.
 *
 * Deterministic end to end: k-means++ initialisation draws from a seeded PRNG,
 * ties break on the lower index, and the output is ordered by cluster size then
 * by hex. The same bytes always produce the same palette, which F-6 needs for a
 * visual to be an identity.
 *
 * Euclidean distance in sRGB rather than a perceptual space like Lab. The
 * result is a tint behind a loading image, not a colour-matching product, and
 * the Lab conversion would triple the per-pixel cost for no visible gain.
 */

export type Rgb = readonly [number, number, number];

export interface Clustering {
  centers: Rgb[];
  sizes: number[];
}

/** Enough to find three clusters reliably; bounds the cost regardless of input. */
export const MAX_SAMPLES = 4096;

const DEFAULT_SEED = 0x2545f491;

/** Opaque pixels only, stride-sampled to at most `maxSamples`. */
export function opaquePixels(rgba: ArrayLike<number>, maxSamples = MAX_SAMPLES): Rgb[] {
  const total = Math.floor(rgba.length / 4);
  const stride = Math.max(1, Math.ceil(total / maxSamples));
  const out: Rgb[] = [];
  for (let i = 0; i < total; i += stride) {
    const o = i * 4;
    // Transparent pixels carry undefined RGB; letting them vote tints every
    // logo on a transparent ground toward black.
    if ((rgba[o + 3] ?? 255) < 128) continue;
    out.push([rgba[o] ?? 0, rgba[o + 1] ?? 0, rgba[o + 2] ?? 0]);
  }
  return out;
}

const dist2 = (a: Rgb, b: Rgb): number => {
  const dr = a[0] - b[0];
  const dg = a[1] - b[1];
  const db = a[2] - b[2];
  return dr * dr + dg * dg + db * db;
};

/**
 * Lloyd's algorithm with k-means++ seeding. Always returns exactly `k`
 * centres: when the input has fewer distinct colours than `k`, centres repeat
 * rather than the result shrinking, so callers get a fixed-length palette.
 */
export function kmeans(
  points: readonly Rgb[],
  k: number,
  seed = DEFAULT_SEED,
  maxIterations = 16,
): Clustering {
  const origin = points[0];
  if (!origin || k < 1) return { centers: [], sizes: [] };

  const rand = mulberry32(seed);
  const at = (i: number): Rgb => points[i] ?? origin;

  // ── k-means++ seeding ──
  const centers: Rgb[] = [at(Math.floor(rand() * points.length))];
  const nearest = new Float64Array(points.length).fill(Number.POSITIVE_INFINITY);

  while (centers.length < k) {
    const latest = centers[centers.length - 1] ?? origin;
    let total = 0;
    for (let i = 0; i < points.length; i += 1) {
      const d = Math.min(nearest[i] ?? Number.POSITIVE_INFINITY, dist2(at(i), latest));
      nearest[i] = d;
      total += d;
    }
    if (total === 0) {
      centers.push(latest);
      continue;
    }
    let target = rand() * total;
    let chosen = points.length - 1;
    for (let i = 0; i < points.length; i += 1) {
      target -= nearest[i] ?? 0;
      if (target < 0) {
        chosen = i;
        break;
      }
    }
    centers.push(at(chosen));
  }

  // ── Lloyd iterations ──
  const assignment = new Int32Array(points.length).fill(-1);
  let sizes: number[] = new Array<number>(k).fill(0);

  for (let iteration = 0; iteration < maxIterations; iteration += 1) {
    const sums = Array.from({ length: k }, () => ({ r: 0, g: 0, b: 0, n: 0 }));
    let changed = false;

    for (let i = 0; i < points.length; i += 1) {
      const p = at(i);
      let best = 0;
      let bestDistance = Number.POSITIVE_INFINITY;
      for (let j = 0; j < k; j += 1) {
        const d = dist2(p, centers[j] ?? origin);
        if (d < bestDistance) {
          bestDistance = d;
          best = j;
        }
      }
      if (assignment[i] !== best) changed = true;
      assignment[i] = best;
      const acc = sums[best];
      if (acc) {
        acc.r += p[0];
        acc.g += p[1];
        acc.b += p[2];
        acc.n += 1;
      }
    }

    sizes = sums.map((s) => s.n);
    for (let j = 0; j < k; j += 1) {
      const s = sums[j];
      // An empty cluster keeps its previous centre rather than collapsing to NaN.
      if (s && s.n > 0) centers[j] = [s.r / s.n, s.g / s.n, s.b / s.n];
    }
    if (!changed) break;
  }

  return { centers, sizes };
}

const channel = (v: number): string =>
  Math.max(0, Math.min(255, Math.round(v)))
    .toString(16)
    .padStart(2, '0');

export const rgbToHex = (c: Rgb): string => `#${channel(c[0])}${channel(c[1])}${channel(c[2])}`;

/**
 * `k` hex colours, largest cluster first. Null when the image has no opaque
 * pixels at all — there is no honest dominant colour to report, and the caller
 * keeps its placeholder rather than inventing one.
 */
export function dominantColors(rgba: ArrayLike<number>, k = 3): string[] | null {
  const points = opaquePixels(rgba);
  if (points.length === 0) return null;

  const { centers, sizes } = kmeans(points, k);
  return centers
    .map((c, i) => ({ hex: rgbToHex(c), size: sizes[i] ?? 0 }))
    .sort((a, b) => b.size - a.size || (a.hex < b.hex ? -1 : a.hex > b.hex ? 1 : 0))
    .map((c) => c.hex);
}
