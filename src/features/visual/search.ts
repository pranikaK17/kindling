import { selectDistinct } from '@/core/algo/candidates';
import type { ImageProcessor } from '@/core/workers/image-types';
import type { ImageCandidate } from '../../../api/_lib/imagesearch';
import { proxiedUrl } from './ladder';
import { meetsQualityBar } from './quality';

/**
 * Keyword image search, client side (§6.3): F-7 intersection, the F-8 picker's
 * candidate set, and the F-9 convergence guard.
 */

/** F-8: exactly 6–9 candidates. */
export const MIN_CANDIDATES = 6;
export const MAX_CANDIDATES = 9;

/** Thumbnail fetch-and-decode in flight at once. */
const FINGERPRINT_CONCURRENCY = 6;

export interface Candidate extends ImageCandidate {
  dhash: string;
  /** Decoded thumbnail size, so a tile has real dimensions before it paints. */
  previewWidth: number;
  previewHeight: number;
}

export interface SearchDeps {
  search(query: string): Promise<ImageCandidate[]>;
  processor: ImageProcessor;
  libraryHashes(): Promise<string[]>;
}

export interface CandidateSearch {
  candidates: Candidate[];
  /** False when fewer than MIN_CANDIDATES survived every query. */
  sufficient: boolean;
  queries: string[];
  excludedAsInLibrary: number;
  excludedAsRepeat: number;
  /** Failed to load, or below the §12.5 quality bar. */
  unusable: number;
}

/**
 * Two keywords are intersected first (F-7), because the intersection is where
 * the strange, specific, recognisable images are. When it leaves too few
 * distinct candidates, each keyword is searched alone and its results appended
 * behind the intersection's — so widening adds options without displacing the
 * better ones. At most three upstream calls, against Openverse's anonymous
 * budget of 20 a minute.
 */
export function queriesFor(keywords: readonly string[]): string[] {
  const clean = keywords
    .map((k) => k.trim())
    .filter((k) => k.length > 0)
    .slice(0, 2);
  const [first, second] = clean;
  if (!first) return [];
  return second ? [`${first} ${second}`, first, second] : [first];
}

async function mapLimit<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const lane = async (): Promise<void> => {
    while (next < items.length) {
      const i = next;
      next += 1;
      out[i] = await fn(items[i] as T);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, lane));
  return out;
}

export async function findCandidates(
  keywords: readonly string[],
  deps: SearchDeps,
): Promise<CandidateSearch> {
  const queries = queriesFor(keywords);
  const library = await deps.libraryHashes();
  const seen = new Set<string>();
  const usable: Candidate[] = [];
  const used: string[] = [];
  let unusable = 0;
  let selection = selectDistinct(usable, library, { min: MIN_CANDIDATES, max: MAX_CANDIDATES });

  for (const query of queries) {
    let results: ImageCandidate[];
    try {
      results = await deps.search(query);
    } catch (error) {
      // A failed widening query should not throw away candidates already found.
      if (usable.length === 0) throw error;
      break;
    }
    used.push(query);

    const fresh: ImageCandidate[] = [];
    for (const r of results) {
      if (seen.has(r.id)) continue;
      seen.add(r.id);
      fresh.push(r);
    }

    // The worker fetches through the same-origin proxy, which the service
    // worker caches — so the picker's <img> tiles are served from that cache.
    const hashed = await mapLimit(fresh, FINGERPRINT_CONCURRENCY, async (c) => ({
      c,
      fp: await deps.processor.fingerprint({ kind: 'url', url: proxiedUrl(c.thumbnail) }),
    }));

    for (const { c, fp } of hashed) {
      if (!fp.ok || !meetsQualityBar(c.width ?? fp.width, c.height ?? fp.height)) {
        unusable += 1;
        continue;
      }
      usable.push({ ...c, dhash: fp.dhash, previewWidth: fp.width, previewHeight: fp.height });
    }

    selection = selectDistinct(usable, library, { min: MIN_CANDIDATES, max: MAX_CANDIDATES });
    if (selection.sufficient) break;
  }

  return {
    candidates: selection.chosen,
    sufficient: selection.sufficient,
    queries: used,
    excludedAsInLibrary: selection.excludedAsInLibrary,
    excludedAsRepeat: selection.excludedAsRepeat,
    unusable,
  };
}
