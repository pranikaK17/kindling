import { base64ToBytes } from '@/core/algo/thumbhash';
import { PENDING_THUMBHASH } from '@/features/visual/ladder';
import { thumbHashToDataURL } from 'thumbhash';

/**
 * ThumbHash placeholders (§7.3): ~25 stored bytes decoded to a blurred image
 * that paints before, and without, any network request.
 *
 * Decoding builds a small PNG in JavaScript, so results are memoised by hash:
 * scrolling back over a region costs nothing. Bounded, because a long session
 * over a large library would otherwise hold every placeholder it ever drew.
 */

const MAX_ENTRIES = 800;
const decoded = new Map<string, string | null>();

export function placeholderUrl(thumbhash: string): string | null {
  // A card whose image has not been through the worker yet has no perceptual
  // data, and a flat tint is more honest than an invented blur.
  if (thumbhash === PENDING_THUMBHASH) return null;

  const hit = decoded.get(thumbhash);
  if (hit !== undefined) return hit;

  let url: string | null;
  try {
    url = thumbHashToDataURL(base64ToBytes(thumbhash));
  } catch {
    url = null;
  }

  if (decoded.size >= MAX_ENTRIES) {
    const oldest = decoded.keys().next();
    if (!oldest.done) decoded.delete(oldest.value);
  }
  decoded.set(thumbhash, url);
  return url;
}
