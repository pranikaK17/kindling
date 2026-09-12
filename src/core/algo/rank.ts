import { type TagWeights, prepareWeights, tagAffinity } from './affinity';
import { hashString } from './hash';
import { toTagSets, windowedMmr } from './mmr';
import { mulberry32 } from './prng';
import { daysSinceSeen, staleness } from './retrievability';

/**
 * Feed ranking (§7.1) with repeat suppression (§7.2).
 *
 *   score = wA·affinity + wS·staleness + wQ·quality + wJ·jitter(seed, id) − repeat penalty
 *
 * then MMR for diversity. Not an engagement optimiser: the supply is finite
 * and self-authored, so the objective is to surface what the user has
 * forgotten, subject to relevance and variety.
 *
 * Nothing here calls `Math.random()`. The order must be reproducible from its
 * inputs, or a feed paged over a reshuffled list shows some cards twice and
 * others never (§7.2).
 */

export interface RankCard {
  id: string;
  createdAt: number;
  lastSeenAt: number | null;
  stability: number;
  /** In [0, 1]; see `qualityPrior`. */
  quality: number;
  /** Matched against the mode's tag weights. */
  affinityTags: readonly string[];
  /** Compared between cards for diversity. */
  diversityTags: readonly string[];
}

export interface RankWeights {
  affinity: number;
  staleness: number;
  quality: number;
  jitter: number;
  /** MMR λ: 1 is pure relevance, 0 pure diversity. */
  lambda: number;
}

export interface RankContext {
  tagWeights: TagWeights;
  weights: RankWeights;
  seed: number;
  now: number;
  /** Most recent first. */
  recentlyShown: readonly string[];
  shownWindow?: number;
}

/** §7.2: a rolling window of the last ~40 shown cards. */
export const SHOWN_WINDOW = 40;

/**
 * How hard a just-shown card is pushed down, as a share of the mode's total
 * weight. A penalty rather than a filter: a hard filter starves a small library,
 * where the last 40 shown may be most of it (§7.2).
 */
export const REPEAT_PENALTY = 0.5;

const clamp01 = (x: number): number => (x > 1 ? 1 : x > 0 ? x : 0);

/**
 * Deterministic jitter in [0, 1) from (seed, card id).
 *
 * The seed is multiplied by the golden-ratio constant before mixing so that
 * adjacent seeds — which is what a counter-based reseed would produce — do not
 * produce correlated orders.
 */
export function jitter(seed: number, id: string): number {
  return mulberry32(hashString(id) ^ Math.imul(seed >>> 0, 0x9e3779b1))();
}

/**
 * §7.1's small prior: a note, more than one deliberate open, more than one
 * board. Each is evidence the user invested in the card. Views in the feed do
 * not count — they are the ranker's own output, and rewarding them would make
 * the feed show more of whatever it showed last time.
 */
export function qualityPrior(signals: {
  hasNote: boolean;
  openCount: number;
  boardCount: number;
}): number {
  return (
    (signals.hasNote ? 0.5 : 0) +
    (signals.openCount > 1 ? 0.3 : 0) +
    (signals.boardCount > 1 ? 0.2 : 0)
  );
}

export function scoreCards(cards: readonly RankCard[], ctx: RankContext): number[] {
  const prepared = prepareWeights(ctx.tagWeights);
  const w = ctx.weights;
  const scale = w.affinity + w.staleness + w.quality + w.jitter;
  const window = Math.max(1, ctx.shownWindow ?? SHOWN_WINDOW);

  const shownPosition = new Map<string, number>();
  ctx.recentlyShown.forEach((id, position) => {
    if (position < window && !shownPosition.has(id)) shownPosition.set(id, position);
  });

  return cards.map((card) => {
    const affinity = w.affinity === 0 ? 0 : tagAffinity(prepared, card.affinityTags);
    const stale = staleness(
      daysSinceSeen(card.lastSeenAt, card.createdAt, ctx.now),
      card.stability,
    );
    const position = shownPosition.get(card.id);
    const penalty = position === undefined ? 0 : REPEAT_PENALTY * scale * (1 - position / window);
    return (
      w.affinity * affinity +
      w.staleness * stale +
      w.quality * clamp01(card.quality) +
      w.jitter * jitter(ctx.seed, card.id) -
      penalty
    );
  });
}

const byId = (a: RankCard, b: RankCard): number => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/**
 * The whole feed order, as card ids. A permutation of the input: every card
 * appears exactly once whatever the weights, seed or suppression window.
 *
 * Sorted by id first so the result does not depend on the order the database
 * happened to return rows in.
 */
export function rankFeed(cards: readonly RankCard[], ctx: RankContext): string[] {
  const sorted = [...cards].sort(byId);
  const scores = scoreCards(sorted, ctx);
  const sets = toTagSets(sorted.map((c) => c.diversityTags));
  return windowedMmr(scores, sets, { lambda: ctx.weights.lambda }).map(
    (i) => (sorted[i] as RankCard).id,
  );
}
