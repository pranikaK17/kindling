/// <reference lib="webworker" />
import { dhash } from '@/core/algo/dhash';
import { fingerprintPixels } from '@/core/algo/fingerprint';
import { type Size, fitWithin, planVariants } from '@/core/algo/resize';
import { THUMBHASH_MAX_SIDE } from '@/core/algo/thumbhash';
import type { Variant } from '@/core/db/models';
import { expose } from 'comlink';
import type {
  EncodedVariant,
  ImageInput,
  ImageProcessor,
  LoadFailure,
  ProcessOutcome,
} from './image-types';

/**
 * The image worker (§7.7). Everything that costs frames happens here: decode,
 * two resizes, two encodes, and the small bitmap every hash reads.
 *
 * This file is the I/O shell. The algorithms are in core/algo and tested there;
 * what cannot be tested in Node — OffscreenCanvas, encoder support — is
 * exercised by `npm run check:worker` in a real Chromium.
 */

type Mime = Variant['mime'];

/** §7.7. */
const ENCODE_QUALITY = 0.82;

const STORABLE: ReadonlySet<string> = new Set<Mime>([
  'image/avif',
  'image/webp',
  'image/jpeg',
  'image/png',
]);

let format: Promise<Mime> | null = null;

/**
 * AVIF where an encoder exists, else WebP, else JPEG (§7.7).
 *
 * `convertToBlob` does not reject an unsupported type; the spec has it fall
 * back to PNG silently. So support is detected by encoding a 2×2 probe and
 * reading back the type actually produced. A "WebP" that is secretly PNG would
 * be a grid variant several times the size it should be.
 */
function preferredFormat(): Promise<Mime> {
  format ??= (async () => {
    const probe = new OffscreenCanvas(2, 2);
    probe.getContext('2d')?.fillRect(0, 0, 2, 2);
    for (const type of ['image/avif', 'image/webp'] as const) {
      try {
        const blob = await probe.convertToBlob({ type, quality: ENCODE_QUALITY });
        if (blob.type === type) return type;
      } catch {
        // Not supported here; try the next format.
      }
    }
    return 'image/jpeg';
  })();
  return format;
}

async function load(input: ImageInput): Promise<{ ok: true; bitmap: ImageBitmap } | LoadFailure> {
  if (typeof OffscreenCanvas === 'undefined' || typeof createImageBitmap !== 'function') {
    return { ok: false, reason: 'unsupported', detail: 'OffscreenCanvas or createImageBitmap' };
  }

  let blob: Blob;
  if (input.kind === 'blob') {
    blob = input.blob;
  } else {
    try {
      // Same-origin (/api/image), so the SW's cache-first route serves repeats
      // and the decoded pixels are readable.
      const response = await fetch(input.url, { credentials: 'omit' });
      if (!response.ok) return { ok: false, reason: 'http', status: response.status };
      blob = await response.blob();
    } catch {
      return { ok: false, reason: 'network' };
    }
  }

  try {
    const bitmap = await createImageBitmap(blob);
    if (bitmap.width > 0 && bitmap.height > 0) return { ok: true, bitmap };
    bitmap.close();
  } catch {
    // Corrupt or unsupported format — falls through to the failure below.
  }
  return { ok: false, reason: 'undecodable' };
}

function context(canvas: OffscreenCanvas, readback = false): OffscreenCanvasRenderingContext2D {
  const ctx = canvas.getContext('2d', { willReadFrequently: readback });
  if (!ctx) throw new Error('2d context unavailable');
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  return ctx;
}

async function encode(bitmap: ImageBitmap, size: Size, type: Mime): Promise<EncodedVariant> {
  const canvas = new OffscreenCanvas(size.width, size.height);
  context(canvas).drawImage(bitmap, 0, 0, size.width, size.height);
  const blob = await canvas.convertToBlob({ type, quality: ENCODE_QUALITY });
  if (!STORABLE.has(blob.type)) throw new Error(`encoder produced ${blob.type}`);
  return { blob, width: size.width, height: size.height, mime: blob.type as Mime };
}

/** The one small bitmap ThumbHash, k-means and dHash all read (≤100px). */
function sample(bitmap: ImageBitmap): { width: number; height: number; rgba: Uint8ClampedArray } {
  const box = { width: THUMBHASH_MAX_SIDE, height: THUMBHASH_MAX_SIDE };
  const { width, height } = fitWithin(bitmap.width, bitmap.height, box);
  const canvas = new OffscreenCanvas(width, height);
  const ctx = context(canvas, true);
  ctx.drawImage(bitmap, 0, 0, width, height);
  return { width, height, rgba: ctx.getImageData(0, 0, width, height).data };
}

const unsupported = (error: unknown): LoadFailure => ({
  ok: false,
  reason: 'unsupported',
  detail: error instanceof Error ? error.message : String(error),
});

const processor: ImageProcessor = {
  async process(input): Promise<ProcessOutcome> {
    const loaded = await load(input);
    if (!loaded.ok) return loaded;
    const { bitmap } = loaded;
    try {
      const plan = planVariants(bitmap.width, bitmap.height);
      const type = await preferredFormat();
      const [grid, detail] = await Promise.all([
        encode(bitmap, plan.grid, type),
        plan.detail ? encode(bitmap, plan.detail, type) : Promise.resolve(null),
      ]);
      const pixels = sample(bitmap);
      return {
        ok: true,
        image: {
          width: bitmap.width,
          height: bitmap.height,
          grid,
          detail,
          ...fingerprintPixels(pixels.width, pixels.height, pixels.rgba),
        },
      };
    } catch (error) {
      return unsupported(error);
    } finally {
      bitmap.close();
    }
  },

  async fingerprint(input) {
    const loaded = await load(input);
    if (!loaded.ok) return loaded;
    const { bitmap } = loaded;
    try {
      const pixels = sample(bitmap);
      return {
        ok: true,
        width: bitmap.width,
        height: bitmap.height,
        dhash: dhash(pixels.rgba, pixels.width, pixels.height),
      };
    } catch (error) {
      return unsupported(error);
    } finally {
      bitmap.close();
    }
  },
};

expose(processor);
