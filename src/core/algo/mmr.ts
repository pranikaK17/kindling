/**
 * Diversity re-ranking (§7.1 step 4): greedy Maximal Marginal Relevance over a
 * sliding window of recent selections.
 *
 *   MMR(c) = λ·score(c) − (1−λ)·max_{s ∈ last k selected} sim(c, s)
 *
 * with sim as Jaccard over tag sets and k = 8, so three cards sharing a board
 * or a keyword do not sit together.
 *
 * The PRD puts the pass at O(n·k). Greedy MMR as it is usually written is
 * O(n²·k): each of n steps rescans every remaining candidate, which at
 * n = 2,000 is four million scans. The PRD's bound holds only if each step
 * looks at a bounded pool, so this considers the `pool` best-scoring remaining
 * candidates — O(n·pool·k). A card outside the pool is a card whose score is
 * already beaten by `pool` others, so it would rarely win on diversity anyway,
 * and it reaches the pool as those others are placed.
 *
 * Even bounded, that is 512,000 Jaccard computations at n = 2,000, and it was
 * most of a 95ms long task in Chromium on a 4× throttled CPU
 * (scripts/check-feed.mjs). Each step adds one selection, so a candidate's
 * similarities to the others still in the window are cached, and so is their
 * maximum: one Jaccard per pool member per step, and a rescan only when the
 * selection that set the maximum leaves the window. The order is unchanged —
 * tests/ranking.test.ts checks it against the uncached pass.
 *
 * Scores are min-max normalised first. λ trades a score against a similarity
 * in [0, 1], and without normalisation the same λ would mean something
 * different for every mode's weight scale.
 */

export const MMR_WINDOW = 8;
export const MMR_POOL = 32;

export interface MmrOptions {
  lambda: number;
  window?: number;
  pool?: number;
}

const EMPTY: readonly number[] = [];

/** Jaccard similarity of two ascending, duplicate-free integer sets. Two empty sets score 0. */
export function jaccard(a: readonly number[], b: readonly number[]): number {
  const la = a.length;
  const lb = b.length;
  if (la === 0 || lb === 0) return 0;
  let i = 0;
  let j = 0;
  let shared = 0;
  while (i < la && j < lb) {
    const x = a[i] as number;
    const y = b[j] as number;
    if (x === y) {
      shared += 1;
      i += 1;
      j += 1;
    } else if (x < y) {
      i += 1;
    } else {
      j += 1;
    }
  }
  return shared / (la + lb - shared);
}

/** Intern string tags as integers, so the MMR loop compares sorted integer arrays. */
export function toTagSets(lists: readonly (readonly string[])[]): number[][] {
  const ids = new Map<string, number>();
  return lists.map((list) => {
    const set = new Set<number>();
    for (const tag of list) {
      let id = ids.get(tag);
      if (id === undefined) {
        id = ids.size;
        ids.set(tag, id);
      }
      set.add(id);
    }
    return [...set].sort((x, y) => x - y);
  });
}

/**
 * Returns a permutation of `0..scores.length-1`. Ties resolve to the lower
 * index, so the result is a pure function of its inputs.
 */
export function windowedMmr(
  scores: readonly number[],
  sets: readonly (readonly number[])[],
  { lambda, window = MMR_WINDOW, pool = MMR_POOL }: MmrOptions,
): number[] {
  const n = scores.length;
  const order = Array.from({ length: n }, (_, i) => i).sort(
    (a, b) => (scores[b] as number) - (scores[a] as number) || a - b,
  );

  const l = Number.isFinite(lambda) ? Math.min(1, Math.max(0, lambda)) : 1;
  if (n < 2 || l === 1 || window < 1 || pool < 2) return order;

  let min = Number.POSITIVE_INFINITY;
  let max = Number.NEGATIVE_INFINITY;
  for (const s of scores) {
    if (s < min) min = s;
    if (s > max) max = s;
  }
  const span = max - min;

  // A singly linked list over positions in `order`, so taking a card from the
  // middle of the pool costs O(1) rather than an array splice.
  const next = new Int32Array(n);
  for (let p = 0; p < n; p += 1) next[p] = p + 1 < n ? p + 1 : -1;
  let head = 0;

  // similarities[item·k + r mod k] holds item's similarity to selection r, for
  // the last k selections — a ring, since older ones have left the window.
  // folded[item] counts the selections already in its ring.
  // nearest[item] is the maximum over its ring, set by selection nearestAt[item].
  const k = Math.min(Math.floor(window), n);
  const similarities = new Float64Array(n * k);
  const folded = new Int32Array(n);
  const nearest = new Float64Array(n);
  const nearestAt = new Int32Array(n).fill(-1);

  const result: number[] = [];
  while (head !== -1) {
    let bestPos = head;
    let bestPrev = -1;
    let bestValue = Number.NEGATIVE_INFINITY;
    const start = Math.max(0, result.length - k);

    let prev = -1;
    let pos = head;
    for (let scanned = 0; pos !== -1 && scanned < pool; scanned += 1) {
      const item = order[pos] as number;
      const tags = sets[item] ?? EMPTY;
      let similarity = 0;
      if (tags.length > 0) {
        const base = item * k;
        const from = Math.max(start, folded[item] as number);
        // The cached maximum stands until the selection that set it leaves the
        // window; only then are the cached slots still inside rescanned. Ties
        // keep the later selection, which leaves last.
        let best = nearest[item] as number;
        let bestAt = nearestAt[item] as number;
        if (bestAt < start) {
          best = 0;
          bestAt = -1;
          for (let r = start; r < from; r += 1) {
            const s = similarities[base + (r % k)] as number;
            if (s >= best) {
              best = s;
              bestAt = r;
            }
          }
        }
        for (let r = from; r < result.length; r += 1) {
          const s = jaccard(tags, sets[result[r] as number] ?? EMPTY);
          similarities[base + (r % k)] = s;
          if (s >= best) {
            best = s;
            bestAt = r;
          }
        }
        folded[item] = result.length;
        nearest[item] = best;
        nearestAt[item] = bestAt;
        similarity = best;
      }
      const relevance = span > 0 ? ((scores[item] as number) - min) / span : 0;
      const value = l * relevance - (1 - l) * similarity;
      if (value > bestValue) {
        bestValue = value;
        bestPos = pos;
        bestPrev = prev;
      }
      prev = pos;
      pos = next[pos] as number;
    }

    if (bestPrev === -1) head = next[bestPos] as number;
    else next[bestPrev] = next[bestPos] as number;
    result.push(order[bestPos] as number);
  }
  return result;
}
