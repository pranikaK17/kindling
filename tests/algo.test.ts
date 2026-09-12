import { RETRY, backoffDelay, retriesExhausted } from '@/core/algo/backoff';
import { selectDistinct } from '@/core/algo/candidates';
import {
  NEAR_DUPLICATE_DISTANCE,
  areaResample,
  dhash,
  dhashFromGrid,
  hammingDistance,
  nearestDistance,
  parseDHash,
} from '@/core/algo/dhash';
import { fingerprintPixels } from '@/core/algo/fingerprint';
import { MAX_SAMPLES, dominantColors, kmeans, opaquePixels } from '@/core/algo/kmeans';
import { mulberry32 } from '@/core/algo/prng';
import { DETAIL_BOX, GRID_BOX, fitWithin, planVariants } from '@/core/algo/resize';
import {
  base64ToBytes,
  bytesToBase64,
  encodeThumbHash,
  thumbHashAspectRatio,
} from '@/core/algo/thumbhash';
import { DHash, ThumbHash } from '@/core/db/models';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

/**
 * core/algo is pure, so it is tested by property rather than by example
 * wherever a property exists. Examples are kept only where a specific output is
 * the point (a gradient must hash to all ones).
 */

// ─── Generators and helpers ──────────────────────────────────────────────────

const hex16 = fc.stringMatching(/^[0-9a-f]{16}$/);
const byte = fc.integer({ min: 0, max: 255 });
const grid9x8 = fc.array(byte, { minLength: 72, maxLength: 72 });

/** A grey image from a cols×rows grid, nearest-neighbour upscaled by (kx, ky). */
function greyImage(values: readonly number[], cols: number, rows: number, kx = 1, ky = 1) {
  const width = cols * kx;
  const height = rows * ky;
  const rgba = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const v = values[Math.floor(y / ky) * cols + Math.floor(x / kx)] ?? 0;
      const o = (y * width + x) * 4;
      rgba[o] = v;
      rgba[o + 1] = v;
      rgba[o + 2] = v;
      rgba[o + 3] = 255;
    }
  }
  return { rgba, width, height };
}

function rgbaFrom(pixels: ReadonlyArray<readonly [number, number, number]>, alpha = 255) {
  const rgba = new Uint8ClampedArray(pixels.length * 4);
  pixels.forEach(([r, g, b], i) => rgba.set([r, g, b, alpha], i * 4));
  return rgba;
}

const flipBits = (hex: string, positions: readonly number[]): string => {
  let v = BigInt(`0x${hex}`);
  for (const p of new Set(positions)) v ^= 1n << BigInt(p);
  return v.toString(16).padStart(16, '0');
};

const referencePopcount = (a: string, b: string): number =>
  [...(BigInt(`0x${a}`) ^ BigInt(`0x${b}`)).toString(2)].filter((c) => c === '1').length;

// ─── PRNG ────────────────────────────────────────────────────────────────────

describe('mulberry32', () => {
  it('is a pure function of its seed, in [0, 1)', () => {
    fc.assert(
      fc.property(fc.integer(), (seed) => {
        const a = mulberry32(seed);
        const b = mulberry32(seed);
        for (let i = 0; i < 20; i += 1) {
          const v = a();
          expect(v).toBe(b());
          expect(v).toBeGreaterThanOrEqual(0);
          expect(v).toBeLessThan(1);
        }
      }),
    );
  });
});

// ─── dHash ───────────────────────────────────────────────────────────────────

describe('dHash (§7.4)', () => {
  const ramp = (descending: boolean) =>
    Array.from({ length: 72 }, (_, i) => {
      const col = i % 9;
      return descending ? 255 - col * 28 : col * 28;
    });

  it('hashes a bright-to-dark gradient to all ones, and the reverse to all zeros', () => {
    const down = greyImage(ramp(true), 9, 8, 7, 5);
    const up = greyImage(ramp(false), 9, 8, 7, 5);
    expect(dhash(down.rgba, down.width, down.height)).toBe('ffffffffffffffff');
    expect(dhash(up.rgba, up.width, up.height)).toBe('0000000000000000');
  });

  it('is invariant to integer scaling — the property F-9 depends on', () => {
    // A thumbnail and its full-size original must hash identically, or the
    // guard compares a candidate's thumbnail against a library of originals
    // and never matches anything.
    fc.assert(
      fc.property(
        grid9x8,
        fc.integer({ min: 1, max: 6 }),
        fc.integer({ min: 1, max: 6 }),
        (g, kx, ky) => {
          const img = greyImage(g, 9, 8, kx, ky);
          expect(dhash(img.rgba, img.width, img.height)).toBe(dhashFromGrid(g));
        },
      ),
    );
  });

  it('is invariant to brightness and contrast changes', () => {
    fc.assert(
      fc.property(
        grid9x8,
        fc.integer({ min: 1, max: 4 }),
        fc.integer({ min: 0, max: 100 }),
        (g, gain, offset) => {
          expect(dhashFromGrid(g.map((v) => v * gain + offset))).toBe(dhashFromGrid(g));
        },
      ),
    );
  });

  it('maps a negative to the complementary hash', () => {
    fc.assert(
      fc.property(grid9x8, (g) => {
        // Equal neighbours hash to 0 in both images, so exclude ties.
        fc.pre(g.every((v, i) => i % 9 === 8 || v !== g[i + 1]));
        expect(hammingDistance(dhashFromGrid(g), dhashFromGrid(g.map((v) => 255 - v)))).toBe(64);
      }),
    );
  });

  it('conserves mean intensity through the area resample', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 20 }),
        fc.integer({ min: 1, max: 20 }),
        fc.integer({ min: 1, max: 12 }),
        fc.integer({ min: 1, max: 12 }),
        fc.infiniteStream(byte),
        (w, h, ow, oh, stream) => {
          const src = Float64Array.from(stream.take(w * h));
          const out = areaResample(src, w, h, ow, oh);
          const mean = (a: Float64Array) => a.reduce((s, v) => s + v, 0) / a.length;
          expect(mean(out)).toBeCloseTo(mean(src), 6);
        },
      ),
    );
  });

  it('agrees with a BigInt popcount reference', () => {
    fc.assert(
      fc.property(hex16, hex16, (a, b) => {
        expect(hammingDistance(a, b)).toBe(referencePopcount(a, b));
      }),
    );
  });

  it('is a metric on 64-bit hashes', () => {
    fc.assert(
      fc.property(hex16, hex16, hex16, (a, b, c) => {
        expect(hammingDistance(a, a)).toBe(0);
        expect(hammingDistance(a, b)).toBe(hammingDistance(b, a));
        expect(hammingDistance(a, c)).toBeLessThanOrEqual(
          hammingDistance(a, b) + hammingDistance(b, c),
        );
        expect(hammingDistance(a, b)).toBeLessThanOrEqual(64);
      }),
    );
  });

  it('finds the nearest library hash by linear scan', () => {
    fc.assert(
      fc.property(hex16, fc.array(hex16, { maxLength: 30 }), (target, library) => {
        const expected = library.length
          ? Math.min(...library.map((h) => hammingDistance(target, h)))
          : Number.POSITIVE_INFINITY;
        expect(nearestDistance(parseDHash(target), library.map(parseDHash))).toBe(expected);
      }),
    );
  });

  it('refuses a malformed hash rather than comparing garbage', () => {
    expect(() => parseDHash('xyz')).toThrow();
    expect(() => parseDHash('FFFFFFFFFFFFFFFF')).toThrow(); // records are lowercase
  });
});

// ─── k-means ─────────────────────────────────────────────────────────────────

describe('dominant colours by k-means (§7.7)', () => {
  const pixel = fc.tuple(byte, byte, byte);

  it('reports a flat image as its own colour, three times', () => {
    const rgba = rgbaFrom(Array.from({ length: 64 }, () => [0x3a, 0x7b, 0xd5] as const));
    expect(dominantColors(rgba)).toEqual(['#3a7bd5', '#3a7bd5', '#3a7bd5']);
  });

  it('orders clusters by size', () => {
    const pixels = [
      ...Array.from({ length: 75 }, () => [255, 0, 0] as const),
      ...Array.from({ length: 25 }, () => [0, 0, 255] as const),
    ];
    const [first, second, third] = dominantColors(rgbaFrom(pixels)) ?? [];
    expect(first).toBe('#ff0000');
    expect(second).toBe('#0000ff');
    expect(['#ff0000', '#0000ff']).toContain(third);
  });

  it('is deterministic and always yields three valid colours', () => {
    fc.assert(
      fc.property(fc.array(pixel, { minLength: 1, maxLength: 300 }), (pixels) => {
        const rgba = rgbaFrom(pixels);
        const colours = dominantColors(rgba);
        expect(colours).toHaveLength(3);
        for (const c of colours ?? []) expect(c).toMatch(/^#[0-9a-f]{6}$/);
        expect(dominantColors(rgba)).toEqual(colours);
      }),
    );
  });

  it('keeps centres inside the colour bounding box and accounts for every sample', () => {
    fc.assert(
      fc.property(fc.array(pixel, { minLength: 1, maxLength: 300 }), (pixels) => {
        const { centers, sizes } = kmeans(pixels, 3);
        expect(sizes.reduce((s, n) => s + n, 0)).toBe(pixels.length);
        for (let ch = 0; ch < 3; ch += 1) {
          const values = pixels.map((p) => p[ch] ?? 0);
          for (const c of centers) {
            expect(c[ch]).toBeGreaterThanOrEqual(Math.min(...values) - 1e-9);
            expect(c[ch]).toBeLessThanOrEqual(Math.max(...values) + 1e-9);
          }
        }
      }),
    );
  });

  it('ignores transparent pixels, and reports none when nothing is opaque', () => {
    expect(dominantColors(rgbaFrom([[255, 255, 255]], 0))).toBeNull();
    expect(opaquePixels(rgbaFrom([[1, 2, 3]], 127))).toHaveLength(0);
  });

  it('bounds its cost by sampling', () => {
    const big = rgbaFrom(Array.from({ length: 100_000 }, () => [9, 9, 9] as const));
    expect(opaquePixels(big).length).toBeLessThanOrEqual(MAX_SAMPLES);
  });
});

// ─── Variant geometry ────────────────────────────────────────────────────────

describe('variant geometry (§7.7)', () => {
  it('produces the PRD sizes for an ordinary photo', () => {
    expect(planVariants(4000, 3000)).toEqual({
      grid: { width: 600, height: 450 },
      detail: { width: 1600, height: 1200 },
    });
  });

  it('skips the detail variant when the original is already grid-sized', () => {
    expect(planVariants(400, 300)).toEqual({ grid: { width: 400, height: 300 }, detail: null });
  });

  it('caps a scrolling screenshot by height, not just width', () => {
    const { grid, detail } = planVariants(1080, 20_000);
    expect(grid.height).toBe(GRID_BOX.height);
    expect(grid.width).toBeLessThan(GRID_BOX.width);
    expect(detail?.height).toBe(DETAIL_BOX.height);
  });

  it('fits the box, never enlarges, and preserves the aspect ratio to rounding', () => {
    const side = fc.integer({ min: 1, max: 30_000 });
    fc.assert(
      fc.property(side, side, (w, h) => {
        const { grid, detail } = planVariants(w, h);
        for (const [size, box] of [
          [grid, GRID_BOX],
          [detail, DETAIL_BOX],
        ] as const) {
          if (!size) continue;
          expect(Number.isInteger(size.width) && Number.isInteger(size.height)).toBe(true);
          expect(size.width).toBeGreaterThanOrEqual(1);
          expect(size.height).toBeGreaterThanOrEqual(1);
          expect(size.width).toBeLessThanOrEqual(Math.min(w, box.width));
          expect(size.height).toBeLessThanOrEqual(Math.min(h, box.height));
          // Each side is off by at most one pixel of rounding.
          expect(Math.abs(size.width * h - size.height * w)).toBeLessThanOrEqual(w + h);
        }
        const fits = w <= GRID_BOX.width && h <= GRID_BOX.height;
        expect(detail === null).toBe(fits);
        if (detail) {
          expect(detail.width).toBeGreaterThanOrEqual(grid.width);
          expect(detail.height).toBeGreaterThanOrEqual(grid.height);
        }
      }),
    );
  });

  it('is the identity when the box is large enough', () => {
    expect(fitWithin(10, 20, { width: 10, height: 20 })).toEqual({ width: 10, height: 20 });
  });
});

// ─── ThumbHash ───────────────────────────────────────────────────────────────

describe('ThumbHash (§7.3)', () => {
  const image = fc
    .tuple(fc.integer({ min: 1, max: 40 }), fc.integer({ min: 1, max: 40 }))
    .chain(([w, h]) =>
      fc.tuple(
        fc.constant(w),
        fc.constant(h),
        fc.uint8Array({ minLength: w * h * 4, maxLength: w * h * 4 }),
      ),
    );

  it('fits the record schema, is deterministic, and keeps orientation', () => {
    fc.assert(
      fc.property(image, ([w, h, rgba]) => {
        const hash = encodeThumbHash(w, h, rgba);
        expect(ThumbHash.safeParse(hash).success).toBe(true);
        expect(encodeThumbHash(w, h, rgba)).toBe(hash);
        const ratio = thumbHashAspectRatio(hash);
        if (w > h) expect(ratio).toBeGreaterThanOrEqual(1);
        if (w < h) expect(ratio).toBeLessThanOrEqual(1);
      }),
      { numRuns: 60 },
    );
  });

  it('refuses input larger than the encoder accepts', () => {
    expect(() => encodeThumbHash(101, 10, new Uint8Array(101 * 10 * 4))).toThrow();
  });

  it('round-trips base64', () => {
    fc.assert(
      fc.property(fc.uint8Array({ maxLength: 64 }), (bytes) => {
        expect(base64ToBytes(bytesToBase64(bytes))).toEqual(bytes);
      }),
    );
  });
});

// ─── Fingerprint ─────────────────────────────────────────────────────────────

describe('fingerprintPixels', () => {
  it('produces record-valid values from one small bitmap', () => {
    const values = Array.from({ length: 72 }, (_, i) => 255 - (i % 9) * 28);
    const img = greyImage(values, 9, 8, 8, 6); // 72×48
    const fp = fingerprintPixels(img.width, img.height, img.rgba);

    expect(fp.dhash).toBe('ffffffffffffffff');
    expect(DHash.safeParse(fp.dhash).success).toBe(true);
    expect(ThumbHash.safeParse(fp.thumbhash).success).toBe(true);
    expect(fp.dominant).toHaveLength(3);
  });

  it('reports no dominant colour for a fully transparent image', () => {
    const fp = fingerprintPixels(4, 4, new Uint8ClampedArray(64));
    expect(fp.dominant).toBeNull();
    expect(DHash.safeParse(fp.dhash).success).toBe(true);
  });
});

// ─── Backoff ─────────────────────────────────────────────────────────────────

describe('retry backoff (§7.7)', () => {
  it('stays within the jittered exponential envelope and under the cap', () => {
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 30 }), fc.string(), (attempts, key) => {
        const envelope = Math.min(RETRY.capMs, RETRY.baseMs * 2 ** (attempts - 1));
        const delay = backoffDelay(attempts, key);
        expect(delay).toBe(backoffDelay(attempts, key));
        expect(delay).toBeGreaterThanOrEqual(Math.floor(envelope * 0.8));
        expect(delay).toBeLessThanOrEqual(Math.min(RETRY.capMs, Math.ceil(envelope * 1.2)));
      }),
    );
  });

  it('spreads jobs that failed together rather than retrying them in lockstep', () => {
    const delays = new Set(Array.from({ length: 50 }, (_, i) => backoffDelay(3, `job-${i}`)));
    expect(delays.size).toBeGreaterThan(40);
  });

  it('gives up at the attempt cap', () => {
    expect(retriesExhausted(RETRY.maxAttempts - 1)).toBe(false);
    expect(retriesExhausted(RETRY.maxAttempts)).toBe(true);
  });
});

// ─── F-9 convergence guard ───────────────────────────────────────────────────

describe('F-9 convergence guard', () => {
  it('excludes a candidate already in the library, and a repeat within the results', () => {
    const inLibrary = '0f0f0f0f0f0f0f0f';
    const fresh = flipBits(
      inLibrary,
      Array.from({ length: 24 }, (_, i) => i * 2),
    );
    const candidates = [
      { id: 'recompressed-copy', dhash: flipBits(inLibrary, [1, 17, 40]) },
      { id: 'new', dhash: fresh },
      { id: 'same-photo-other-source', dhash: flipBits(fresh, [3, 60]) },
    ];

    const result = selectDistinct(candidates, [inLibrary], { min: 1, max: 9 });
    expect(result.chosen.map((c) => c.id)).toEqual(['new']);
    expect(result.excludedAsInLibrary).toBe(1);
    expect(result.excludedAsRepeat).toBe(1);
    expect(result.sufficient).toBe(true);
  });

  // Hashes derived from a small pool by flipping a few bits, so near-duplicates
  // are common enough for the exclusions to be exercised, not just the happy path.
  const pooled = fc.array(hex16, { minLength: 1, maxLength: 4 }).chain((pool) => {
    const derived = fc
      .tuple(fc.nat(), fc.array(fc.integer({ min: 0, max: 63 }), { maxLength: 14 }))
      .map(([n, flips]) => flipBits(pool[n % pool.length] ?? pool[0] ?? '0'.repeat(16), flips));
    return fc.tuple(fc.array(derived, { maxLength: 30 }), fc.array(derived, { maxLength: 8 }));
  });

  it('never returns anything near the library or near another result', () => {
    fc.assert(
      fc.property(pooled, fc.integer({ min: 1, max: 12 }), ([hashes, library], max) => {
        const candidates = hashes.map((dhash, index) => ({ index, dhash }));
        const { chosen, sufficient } = selectDistinct(candidates, library, { min: 6, max });

        expect(chosen.length).toBeLessThanOrEqual(max);
        expect(sufficient).toBe(chosen.length >= 6);
        for (const c of chosen) {
          for (const l of library) {
            expect(hammingDistance(c.dhash, l)).toBeGreaterThanOrEqual(NEAR_DUPLICATE_DISTANCE);
          }
        }
        chosen.forEach((a, i) => {
          for (const b of chosen.slice(i + 1)) {
            expect(hammingDistance(a.dhash, b.dhash)).toBeGreaterThanOrEqual(
              NEAR_DUPLICATE_DISTANCE,
            );
            // Order-preserving: provider relevance survives the filter.
            expect(b.index).toBeGreaterThan(a.index);
          }
        });
        // Idempotent: a filtered set passes its own filter unchanged.
        expect(selectDistinct(chosen, library, { min: 6, max }).chosen).toEqual(chosen);
      }),
    );
  });
});
