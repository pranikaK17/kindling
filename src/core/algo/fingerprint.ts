import { dhash } from './dhash';
import { dominantColors } from './kmeans';
import { encodeThumbHash } from './thumbhash';

/**
 * Everything perceptual the record needs, from one small bitmap.
 *
 * The worker decodes once and draws once to a ≤100px intermediate; ThumbHash,
 * k-means and dHash all read those same pixels. Splitting them into three jobs
 * — as the Phase 1 queue originally did — would decode the original three
 * times for three functions that each want a thumbnail.
 */
export interface Fingerprint {
  thumbhash: string;
  /** Null when the image has no opaque pixels; the caller keeps its placeholder. */
  dominant: [string, string, string] | null;
  dhash: string;
}

export function fingerprintPixels(
  width: number,
  height: number,
  rgba: ArrayLike<number>,
): Fingerprint {
  const [a, b, c] = dominantColors(rgba, 3) ?? [];
  return {
    thumbhash: encodeThumbHash(width, height, rgba),
    dominant: a && b && c ? [a, b, c] : null,
    dhash: dhash(rgba, width, height),
  };
}
