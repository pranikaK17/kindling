import { type DHashBits, NEAR_DUPLICATE_DISTANCE, nearestDistance, parseDHash } from './dhash';

/**
 * F-9, the convergence guard.
 *
 * "Candidates already visually present in the library are excluded", so the
 * same keyword yields a different picture every time. Without it, "octopus"
 * returns the same top Openverse result for every save, the grid fills with one
 * image, and recognisability — the product's entire mechanism — collapses.
 *
 * Two exclusions, applied greedily in the provider's relevance order:
 *
 *  1. Near a library image. The requirement as written.
 *  2. Near a candidate already chosen. Not in the PRD, but providers routinely
 *     index the same photograph from two sources (Flickr and Wikimedia both
 *     carry it), and a 9-tile picker showing it twice is a weaker F-8 grid and
 *     lets the user pick the duplicate on the next save.
 *
 * Order-preserving so the provider's relevance ranking survives the filter.
 */

export interface Hashed {
  dhash: string;
}

export interface SelectOptions {
  /** Fewer than this is reported as insufficient, so the caller can widen. */
  min: number;
  max: number;
  threshold?: number;
}

export interface Selection<T> {
  chosen: T[];
  excludedAsInLibrary: number;
  excludedAsRepeat: number;
  sufficient: boolean;
}

export function selectDistinct<T extends Hashed>(
  candidates: readonly T[],
  library: readonly string[],
  { min, max, threshold = NEAR_DUPLICATE_DISTANCE }: SelectOptions,
): Selection<T> {
  const libraryBits = library.map(parseDHash);
  const chosen: T[] = [];
  const chosenBits: DHashBits[] = [];
  let excludedAsInLibrary = 0;
  let excludedAsRepeat = 0;

  for (const candidate of candidates) {
    if (chosen.length >= max) break;
    const bits = parseDHash(candidate.dhash);

    if (nearestDistance(bits, libraryBits) < threshold) {
      excludedAsInLibrary += 1;
      continue;
    }
    if (nearestDistance(bits, chosenBits) < threshold) {
      excludedAsRepeat += 1;
      continue;
    }
    chosen.push(candidate);
    chosenBits.push(bits);
  }

  return { chosen, excludedAsInLibrary, excludedAsRepeat, sufficient: chosen.length >= min };
}
