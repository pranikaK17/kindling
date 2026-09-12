import { mulberry32 } from '@/core/algo/prng';
import {
  type RankCard,
  type RankWeights,
  SHOWN_WINDOW,
  qualityPrior,
  rankFeed,
} from '@/core/algo/rank';
import {
  DAY_MS,
  STABILITY_SEED,
  daysSinceSeen,
  nextStability,
  retrievability,
} from '@/core/algo/retrievability';

/**
 * A deterministic simulation of a user browsing their own library, used to
 * tune Wander (F-19: "must be the best-tuned") against numbers rather than
 * intuition.
 *
 * The model follows §11's success criteria: three sessions a week, five saves a
 * week, and a session that looks at the first `perSession` cards. The metric
 * that matters is §11's library health — the share of the library seen at
 * least once in 90 days, which the PRD calls "the real test of the thesis".
 */

export interface SimOptions {
  weights: RankWeights;
  librarySize: number;
  /** Cards looked at per session. */
  perSession?: number;
  days?: number;
  sessionsPerWeek?: number;
  savesPerWeek?: number;
  /** Library generator seed, so configurations are compared on one library. */
  seed?: number;
  /** §7.2 repeat suppression; off to measure what it contributes. */
  suppression?: boolean;
  /** S for a card that has never been viewed. */
  initialStability?: number;
  /** Least S after any feed view. */
  viewFloor?: number;
}

export interface SimResult {
  sessions: number;
  /** Share of the starting library seen at least once. */
  coverage: number;
  /** The best coverage any ranker could reach with this many impressions. */
  coverageBound: number;
  /** Mean share of a session's cards that were also in the previous session. */
  repeatRate: number;
  /** Share of neighbouring pairs (two columns: i+1 and i+2) sharing a keyword. */
  adjacentShared: number;
  /** Share of saves made at least two weeks before the end that were ever shown. */
  savesSurfaced: number;
  /** Median days from a save to its first appearance, over saves that appeared. */
  saveLatencyDays: number;
  /** Most times any single card was shown. */
  maxExposure: number;
}

interface SimCard extends RankCard {
  keywords: readonly string[];
  isSave: boolean;
  shownCount: number;
  firstShownAt: number | null;
}

const VOCABULARY = 240;
const KINDS = [
  ['kind:note', 0.25],
  ['kind:link', 0.3],
  ['kind:video', 0.2],
  ['kind:repo', 0.1],
  ['kind:screenshot', 0.15],
] as const;

function makeCard(
  rng: () => number,
  id: string,
  createdAt: number,
  isSave: boolean,
  stability: number,
): SimCard {
  // Associative keywords follow a heavy-tailed distribution: a few recur, most
  // are used once or twice.
  const word = () => `w${Math.floor(VOCABULARY * rng() ** 3)}`;
  const keywords = [...new Set(rng() < 0.6 ? [word(), word()] : [word()])];
  let pick = rng();
  let kind: string = KINDS[0][0];
  for (const [k, p] of KINDS) {
    if (pick < p) {
      kind = k;
      break;
    }
    pick -= p;
  }
  const hasNote = rng() < 0.3;
  return {
    id,
    createdAt,
    lastSeenAt: null,
    stability,
    quality: qualityPrior({ hasNote, openCount: 0, boardCount: 0 }),
    affinityTags: [...keywords, kind, ...(hasNote ? ['has:note'] : [])],
    diversityTags: [...keywords, kind],
    keywords,
    isSave,
    shownCount: 0,
    firstShownAt: null,
  };
}

const median = (xs: number[]): number => {
  if (xs.length === 0) return Number.NaN;
  const sorted = [...xs].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2
    ? (sorted[mid] as number)
    : ((sorted[mid - 1] as number) + (sorted[mid] as number)) / 2;
};

export function simulate({
  weights,
  librarySize,
  perSession = 40,
  days = 90,
  sessionsPerWeek = 3,
  savesPerWeek = 5,
  seed = 20260912,
  suppression = true,
  initialStability = STABILITY_SEED,
  viewFloor,
}: SimOptions): SimResult {
  const rng = mulberry32(seed);
  const start = 1_760_000_000_000;
  const end = start + days * DAY_MS;
  let nextId = 0;
  const id = () => `c${String(nextId++).padStart(6, '0')}`;

  const cards: SimCard[] = Array.from({ length: librarySize }, () =>
    makeCard(rng, id(), start - rng() * 365 * DAY_MS, false, initialStability),
  );
  const byId = new Map(cards.map((c) => [c.id, c]));

  const sessionCount = Math.round((days / 7) * sessionsPerWeek);
  const gap = 7 / sessionsPerWeek;
  let recentlyShown: string[] = [];
  let previous = new Set<string>();
  let repeats = 0;
  let pairs = 0;
  let shared = 0;
  let now = start;

  for (let s = 0; s < sessionCount; s += 1) {
    // Irregular gaps between sessions, averaging `gap` days.
    const elapsed = gap * (0.5 + rng());
    for (let k = 0; k < Math.round((savesPerWeek * elapsed) / 7); k += 1) {
      const card = makeCard(rng, id(), now + rng() * elapsed * DAY_MS, true, initialStability);
      cards.push(card);
      byId.set(card.id, card);
    }
    now += elapsed * DAY_MS;

    const order = rankFeed(cards, {
      tagWeights: {},
      weights,
      seed: Math.imul(s + 1, 2654435761) >>> 0,
      now,
      recentlyShown: suppression ? recentlyShown : [],
    });
    const shown = order.slice(0, perSession);

    for (let i = 0; i < shown.length; i += 1) {
      const a = byId.get(shown[i] as string) as SimCard;
      for (const j of [i + 1, i + 2]) {
        const b = byId.get(shown[j] as string);
        if (!b) continue;
        pairs += 1;
        if (a.keywords.some((k) => b.keywords.includes(k))) shared += 1;
      }
    }

    for (const cardId of shown) {
      const card = byId.get(cardId) as SimCard;
      if (previous.has(cardId)) repeats += 1;
      const r = retrievability(daysSinceSeen(card.lastSeenAt, card.createdAt, now), card.stability);
      card.stability = nextStability(card.stability, r, viewFloor);
      card.lastSeenAt = now;
      card.shownCount += 1;
      card.firstShownAt ??= now;
    }
    previous = new Set(shown);
    recentlyShown = [...shown].reverse().concat(recentlyShown).slice(0, SHOWN_WINDOW);
  }

  const original = cards.filter((c) => !c.isSave);
  const matureSaves = cards.filter((c) => c.isSave && c.createdAt <= end - 14 * DAY_MS);
  const surfaced = matureSaves.filter((c) => c.firstShownAt !== null);

  return {
    sessions: sessionCount,
    coverage: original.filter((c) => c.shownCount > 0).length / librarySize,
    coverageBound: Math.min(1, (sessionCount * perSession) / librarySize),
    repeatRate: sessionCount > 1 ? repeats / ((sessionCount - 1) * perSession) : 0,
    adjacentShared: pairs > 0 ? shared / pairs : 0,
    savesSurfaced: matureSaves.length > 0 ? surfaced.length / matureSaves.length : 0,
    saveLatencyDays: median(
      surfaced.map((c) => ((c.firstShownAt as number) - c.createdAt) / DAY_MS),
    ),
    maxExposure: Math.max(0, ...cards.map((c) => c.shownCount)),
  };
}
