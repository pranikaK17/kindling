import type { Visual } from '@/core/db/models';
import { cachedDisplayUrl, displayUrl } from '@/core/storage/blobs';
import { proxiedUrl } from '@/features/visual/ladder';

/**
 * Where a card's picture can come from, best first.
 *
 * F-5 says a card with a broken image is a P0 bug, and any single source can be
 * gone: the browser may evict a derived variant from the Cache API, a remote
 * host may drop an image, a shared screenshot's variants may not exist yet
 * because the worker has not run. Each tile walks this list on `error` rather
 * than showing a broken-image glyph.
 */

type ImageVisual = Extract<Visual, { kind: 'image' }>;

export type ImageSource =
  | { kind: 'blob'; key: string; durable: boolean }
  | { kind: 'remote'; url: string };

export function imageSources(visual: ImageVisual, { detail = false } = {}): ImageSource[] {
  const sources: ImageSource[] = [];
  const { grid, detail: large } = visual.variants;

  // `bytes` is 0 until the worker has written the variant (ladder.ts), and a
  // shared image's pre-derive "grid" names its own original.
  const derived = detail && large ? [large, grid] : [grid];
  for (const v of derived) {
    if (v.bytes > 0 && v.key !== visual.originalKey) {
      sources.push({ kind: 'blob', key: v.key, durable: false });
    }
  }
  if (visual.remoteUrl) sources.push({ kind: 'remote', url: proxiedUrl(visual.remoteUrl) });
  if (visual.originalKey) sources.push({ kind: 'blob', key: visual.originalKey, durable: true });
  return sources;
}

/** A URL usable in this render, or null if one has to be resolved first. */
export function immediateUrl(source: ImageSource): string | null {
  return source.kind === 'remote'
    ? source.url
    : cachedDisplayUrl(source.key, { durable: source.durable });
}

export function resolveUrl(source: ImageSource): Promise<string | null> {
  return source.kind === 'remote'
    ? Promise.resolve(source.url)
    : displayUrl(source.key, { durable: source.durable });
}
