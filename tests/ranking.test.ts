import { prepareWeights, sparseCosine, tagAffinity } from '@/core/algo/affinity';
import { jaccard, toTagSets, windowedMmr } from '@/core/algo/mmr';
import {
  type RankCard,
  type RankContext,
  SHOWN_WINDOW,
  jitter,
  qualityPrior,
  rankFeed,
  scoreCards,
} from '@/core/algo/rank';
import {
  DAY_MS,
  STABILITY_GROWTH,
  STABILITY_MAX,
  STABILITY_SEED,
  VIEW_STABILITY_FLOOR,
  daysSinceSeen,
  nextStability,
  retrievability,
  staleness,
} from '@/core/algo/retrievability';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

/**
 * §7.1 and §7.2 as properties. The one that matters most is that ranking is a
 * permutation — a feed that drops or repeats a card is the pagination bug §7.2
 * exists to prevent, and no example test would find the input that triggers it.
 */

const NOW = 1_760_000_000_000;

const unit = fc.double({ min: 0, max: 1, noNaN: true });
const days = (max: number) => fc.double({ min: 0, max, noNaN: true });
const stabilityArb = fc.double({ min: 1, max: STABILITY_MAX, noNaN: true });

const TAGS = [
  'octopus',
  'lighthouse',
  'cache',
  'moss',
  'ember',
  'kind:video',
  'kind:repo',
  'board:a',
];
const tagList = fc.uniqueArray(fc.constantFrom(...TAGS), { maxLength: 4 });

const weightsArb = fc.record({
  affinity: fc.double({ min: 0, max: 2, noNaN: true }),
  staleness: fc.double({ min: 0, max: 2, noNaN: true }),
  quality: fc.double({ min: 0, max: 2, noNaN: true }),
  jitter: fc.double({ min: 0, max: 2, noNaN: true }),
  lambda: unit,
});

const cardArb = fc
  .record({
    savedDaysAgo: days(800),
    seenDaysAgo: fc.option(days(400), { nil: null }),
    stability: stabilityArb,
    quality: unit,
    affinityTags: tagList,
    diversityTags: tagList,
  })
  .map(
    (r): Omit<RankCard, 'id'> => ({
      createdAt: NOW - r.savedDaysAgo * DAY_MS,
      lastSeenAt: r.seenDaysAgo === null ? null : NOW - r.seenDaysAgo * DAY_MS,
      stability: r.stability,
      quality: r.quality,
      affinityTags: r.affinityTags,
      diversityTags: r.diversityTags,
    }),
  );

const libraryArb = (maxLength = 60) =>
  fc
    .array(cardArb, { maxLength })
    .map((cards) =>
      cards.map((c, i): RankCard => ({ ...c, id: `card-${String(i).padStart(4, '0')}` })),
    );

const contextArb = fc.record({
  tagWeights: fc.dictionary(fc.constantFrom(...TAGS), fc.double({ min: -1, max: 1, noNaN: true })),
  weights: weightsArb,
  seed: fc.integer({ min: 0, max: 0xffff_ffff }),
});

const ctxOf = (
  c: { tagWeights: Record<string, number>; weights: RankContext['weights']; seed: number },
  recentlyShown: string[] = [],
): RankContext => ({
  ...c,
  now: NOW,
  recentlyShown,
});

// ─── Retrievability ──────────────────────────────────────────────────────────

describe('retrievability decay (§7.1 step 1)', () => {
  it('is 1 at t = 0, stays in (0, 1], falls with time and rises with stability', () => {
    fc.assert(
      fc.property(days(2000), days(2000), stabilityArb, stabilityArb, (t1, t2, s1, s2) => {
        expect(retrievability(0, s1)).toBe(1);
        const r = retrievability(t1, s1);
        expect(r).toBeGreaterThanOrEqual(0);
        expect(r).toBeLessThanOrEqual(1);
        const [early, late] = t1 <= t2 ? [t1, t2] : [t2, t1];
        expect(retrievability(late, s1)).toBeLessThanOrEqual(retrievability(early, s1));
        const [low, high] = s1 <= s2 ? [s1, s2] : [s2, s1];
        expect(retrievability(t1, high)).toBeGreaterThanOrEqual(retrievability(t1, low));
      }),
    );
  });

  it('saturates: a 200-day and a 400-day card are equally forgotten', () => {
    // The PRD's argument for exp over linear recency. It holds while stability
    // is modest; a card viewed often enough to reach S ≈ a year is, correctly,
    // not yet forgotten at 200 days.
    fc.assert(
      fc.property(fc.double({ min: 1, max: 30, noNaN: true }), (s) => {
        expect(Math.abs(staleness(400, s) - staleness(200, s))).toBeLessThan(0.002);
      }),
    );
  });

  it('counts a never-shown card from its save, and never yields negative time', () => {
    fc.assert(
      fc.property(days(900), fc.option(days(900), { nil: null }), (savedAgo, seenAgo) => {
        const createdAt = NOW - savedAgo * DAY_MS;
        const lastSeenAt = seenAgo === null ? null : NOW - seenAgo * DAY_MS;
        const t = daysSinceSeen(lastSeenAt, createdAt, NOW);
        expect(t).toBeCloseTo(seenAgo ?? savedAgo, 6);
        // A clock that moved backwards.
        expect(daysSinceSeen(NOW + DAY_MS, createdAt, NOW)).toBe(0);
      }),
    );
  });

  it('grows stability by at most ×1.4, by exactly that for a forgotten card, and not at all for one just seen', () => {
    fc.assert(
      fc.property(stabilityArb, unit, unit, (s, r1, r2) => {
        // Floor 0 isolates the growth rule from the view floor.
        const grown = nextStability(s, r1, 0);
        expect(grown).toBeGreaterThanOrEqual(Math.min(s, STABILITY_MAX));
        expect(grown).toBeLessThanOrEqual(Math.min(STABILITY_MAX, s * STABILITY_GROWTH) + 1e-9);
        expect(nextStability(s, 0, 0)).toBeCloseTo(
          Math.min(STABILITY_MAX, s * STABILITY_GROWTH),
          9,
        );
        expect(nextStability(s, 1, 0)).toBeCloseTo(Math.min(STABILITY_MAX, s), 9);
        // The more forgotten, the larger the gain: the spacing effect.
        const [lowR, highR] = r1 <= r2 ? [r1, r2] : [r2, r1];
        expect(nextStability(s, lowR, 0)).toBeGreaterThanOrEqual(nextStability(s, highR, 0));
      }),
    );
  });

  it('never leaves a viewed card below the view floor, and never above the maximum', () => {
    fc.assert(
      fc.property(fc.double({ min: 0, max: 400, noNaN: true }), unit, (s, r) => {
        const next = nextStability(s, r);
        expect(next).toBeGreaterThanOrEqual(VIEW_STABILITY_FLOOR);
        expect(next).toBeLessThanOrEqual(STABILITY_MAX);
      }),
    );
    // A card viewed for the first time lands exactly on the floor.
    expect(nextStability(STABILITY_SEED, 0)).toBe(VIEW_STABILITY_FLOOR);
  });

  it('does not let massed views inflate stability', () => {
    // Five views an hour apart. The PRD's unconditional rule would multiply
    // stability by 5.4; here the first view sets the floor and the rest add
    // almost nothing.
    let s = STABILITY_SEED;
    let last = 0;
    for (let view = 1; view <= 5; view += 1) {
      const t = view / 24;
      s = nextStability(s, retrievability(t - last, s));
      last = t;
    }
    expect(s).toBeLessThan(VIEW_STABILITY_FLOOR * 1.02);
  });
});

// ─── Affinity ────────────────────────────────────────────────────────────────

describe('sparse cosine affinity (§7.1 step 2)', () => {
  // Mode weights are UI-scale numbers. A subnormal double scaled by 0.001
  // underflows to zero, which fails scale invariance on floating point rather
  // than on the ranking.
  const weights = fc.dictionary(
    fc.constantFrom(...TAGS),
    fc.double({ min: -5, max: 5, noNaN: true }).filter((w) => w === 0 || Math.abs(w) > 1e-6),
  );

  it('agrees with a reference cosine over a binary card vector', () => {
    fc.assert(
      fc.property(weights, tagList, (w, tags) => {
        const binary = Object.fromEntries(tags.map((t) => [t, 1]));
        expect(tagAffinity(prepareWeights(w), tags)).toBeCloseTo(sparseCosine(w, binary), 9);
      }),
    );
  });

  it('is bounded, ignores repeated tags, and does not care about the scale of the weights', () => {
    fc.assert(
      fc.property(
        weights,
        tagList,
        fc.double({ min: 0.001, max: 1000, noNaN: true }),
        (w, tags, k) => {
          const a = tagAffinity(prepareWeights(w), tags);
          expect(a).toBeGreaterThanOrEqual(-1);
          expect(a).toBeLessThanOrEqual(1);
          expect(tagAffinity(prepareWeights(w), [...tags, ...tags])).toBeCloseTo(a, 9);
          const scaled = Object.fromEntries(Object.entries(w).map(([t, v]) => [t, v * k]));
          expect(tagAffinity(prepareWeights(scaled), tags)).toBeCloseTo(a, 9);
        },
      ),
    );
  });

  it('is zero for a mode with no preference — Wander — or a card with no tags', () => {
    expect(tagAffinity(prepareWeights({}), ['octopus'])).toBe(0);
    expect(tagAffinity(prepareWeights({ octopus: 1 }), [])).toBe(0);
    expect(tagAffinity(prepareWeights({ octopus: 1 }), ['octopus'])).toBeCloseTo(1, 9);
  });
});

// ─── MMR ─────────────────────────────────────────────────────────────────────

describe('windowed MMR (§7.1 step 4)', () => {
  const intSet = fc
    .uniqueArray(fc.integer({ min: 0, max: 12 }), { maxLength: 6 })
    .map((s) => s.sort((a, b) => a - b));

  it('computes Jaccard like a reference, symmetrically, within [0, 1]', () => {
    fc.assert(
      fc.property(intSet, intSet, (a, b) => {
        const union = new Set([...a, ...b]).size;
        const shared = a.filter((x) => b.includes(x)).length;
        const reference = a.length === 0 || b.length === 0 ? 0 : shared / union;
        expect(jaccard(a, b)).toBeCloseTo(reference, 12);
        expect(jaccard(a, b)).toBe(jaccard(b, a));
      }),
    );
  });

  const scoredSets = fc.array(fc.tuple(fc.double({ min: -3, max: 3, noNaN: true }), intSet), {
    maxLength: 80,
  });

  it('always returns a permutation', () => {
    fc.assert(
      fc.property(
        scoredSets,
        unit,
        fc.integer({ min: 0, max: 12 }),
        fc.integer({ min: 0, max: 40 }),
        (items, lambda, window, pool) => {
          const order = windowedMmr(
            items.map((i) => i[0]),
            items.map((i) => i[1]),
            { lambda, window, pool },
          );
          expect([...order].sort((a, b) => a - b)).toEqual(items.map((_, i) => i));
        },
      ),
    );
  });

  it('is plain score order when λ = 1, or when no two cards share a tag', () => {
    fc.assert(
      fc.property(scoredSets, unit, (items, lambda) => {
        const scores = items.map((i) => i[0]);
        const byScore = scores
          .map((_, i) => i)
          .sort((a, b) => (scores[b] as number) - (scores[a] as number) || a - b);
        expect(
          windowedMmr(
            scores,
            items.map((i) => i[1]),
            { lambda: 1 },
          ),
        ).toEqual(byScore);
        const disjoint = items.map((_, i) => [i]);
        expect(windowedMmr(scores, disjoint, { lambda })).toEqual(byScore);
      }),
    );
  });

  /** windowedMmr without its similarity cache: every step recomputes every Jaccard. */
  function fullPoolMmr(
    scores: readonly number[],
    sets: readonly (readonly number[])[],
    lambda: number,
    window: number,
    pool: number,
  ): number[] {
    const n = scores.length;
    const order = scores
      .map((_, i) => i)
      .sort((a, b) => (scores[b] as number) - (scores[a] as number) || a - b);
    const l = Number.isFinite(lambda) ? Math.min(1, Math.max(0, lambda)) : 1;
    if (n < 2 || l === 1 || window < 1 || pool < 2) return order;
    const min = Math.min(...scores);
    const span = Math.max(...scores) - min;
    const remaining = [...order];
    const result: number[] = [];
    while (remaining.length > 0) {
      let best = 0;
      let bestValue = Number.NEGATIVE_INFINITY;
      for (let k = 0; k < Math.min(pool, remaining.length); k += 1) {
        const item = remaining[k] as number;
        let similarity = 0;
        for (const chosen of result.slice(-window)) {
          similarity = Math.max(similarity, jaccard(sets[item] ?? [], sets[chosen] ?? []));
        }
        const relevance = span > 0 ? ((scores[item] as number) - min) / span : 0;
        const value = l * relevance - (1 - l) * similarity;
        if (value > bestValue) {
          bestValue = value;
          best = k;
        }
      }
      result.push(remaining.splice(best, 1)[0] as number);
    }
    return result;
  }

  it('caches similarities without changing the order', () => {
    // Ties and flat scores exercise the pool — a saturated Wander feed is
    // nearly all ties — and windows wider than the library exercise the ring.
    const tied = fc.array(
      fc.tuple(
        fc.integer({ min: 0, max: 3 }).map((x) => x / 3),
        intSet,
      ),
      { maxLength: 80 },
    );
    fc.assert(
      fc.property(
        fc.oneof(scoredSets, tied),
        unit,
        fc.integer({ min: 0, max: 12 }),
        fc.integer({ min: 0, max: 40 }),
        (items, lambda, window, pool) => {
          const scores = items.map((i) => i[0]);
          const sets = items.map((i) => i[1]);
          expect(windowedMmr(scores, sets, { lambda, window, pool })).toEqual(
            fullPoolMmr(scores, sets, lambda, window, pool),
          );
        },
      ),
      { numRuns: 500 },
    );
  });

  it('separates a run of same-board cards whose scores are close', () => {
    // Close scores are the case that matters: staleness saturates, so most of a
    // Wander feed scores nearly alike. A large score gap correctly beats
    // diversity — MMR is a trade, not a rule.
    const scores = [1, 0.99, 0.98, 0.97, 0.96, 0.95];
    const sets = toTagSets([['board:a'], ['board:a'], ['board:a'], ['moss'], ['ember'], ['tide']]);
    const order = windowedMmr(scores, sets, { lambda: 0.65 });
    expect(order[0]).toBe(0);
    const positions = [0, 1, 2].map((i) => order.indexOf(i));
    for (let k = 1; k < positions.length; k += 1) {
      expect(Math.abs((positions[k] as number) - (positions[k - 1] as number))).toBeGreaterThan(1);
    }
  });
});

// ─── Composite ranking and §7.2 ──────────────────────────────────────────────

describe('feed ranking (§7.1 step 3, §7.2)', () => {
  it('derives jitter deterministically in [0, 1), and spreads it evenly', () => {
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 0xffff_ffff }), fc.string(), (seed, id) => {
        const j = jitter(seed, id);
        expect(j).toBe(jitter(seed, id));
        expect(j).toBeGreaterThanOrEqual(0);
        expect(j).toBeLessThan(1);
      }),
    );
    // Adjacent seeds over sequential ids — the correlated case.
    const buckets = new Array<number>(10).fill(0);
    for (let seed = 1; seed <= 4; seed += 1) {
      for (let i = 0; i < 2500; i += 1) {
        const b = Math.floor(jitter(seed, `card-${i}`) * 10);
        buckets[b] = (buckets[b] as number) + 1;
      }
    }
    for (const count of buckets) expect(Math.abs(count - 1000)).toBeLessThan(150);
  });

  it('keeps the quality prior in [0, 1]', () => {
    fc.assert(
      fc.property(fc.boolean(), fc.nat(), fc.nat(), (hasNote, openCount, boardCount) => {
        const q = qualityPrior({ hasNote, openCount, boardCount });
        expect(q).toBeGreaterThanOrEqual(0);
        expect(q).toBeLessThanOrEqual(1);
      }),
    );
  });

  it('is a permutation of the library: nothing dropped, nothing repeated', () => {
    fc.assert(
      fc.property(
        libraryArb(),
        contextArb,
        fc.array(fc.nat({ max: 70 })),
        (cards, c, shownPicks) => {
          const shown = shownPicks.map((i) => `card-${String(i).padStart(4, '0')}`);
          const order = rankFeed(cards, ctxOf(c, shown));
          expect(order).toHaveLength(cards.length);
          expect(new Set(order)).toEqual(new Set(cards.map((card) => card.id)));
        },
      ),
    );
  });

  it('is a pure function of its inputs, whatever order the database returned rows in', () => {
    fc.assert(
      fc.property(libraryArb(), contextArb, fc.integer(), (cards, c, shuffleSeed) => {
        const shuffled = [...cards]
          .map((card, i) => ({ card, key: jitter(shuffleSeed, String(i)) }))
          .sort((a, b) => a.key - b.key)
          .map((x) => x.card);
        const first = rankFeed(cards, ctxOf(c));
        expect(rankFeed(cards, ctxOf(c))).toEqual(first);
        expect(rankFeed(shuffled, ctxOf(c))).toEqual(first);
      }),
    );
  });

  it('pages reproduce the ranking — page 3 is the same whenever it is asked for', () => {
    // The §7.2 trap: re-deriving the order per page must never duplicate a card
    // across pages or skip one.
    fc.assert(
      fc.property(
        libraryArb(80),
        contextArb,
        fc.integer({ min: 1, max: 20 }),
        (cards, c, pageSize) => {
          const pages: string[] = [];
          for (let p = 0; p * pageSize < cards.length; p += 1) {
            pages.push(...rankFeed(cards, ctxOf(c)).slice(p * pageSize, (p + 1) * pageSize));
          }
          expect(pages).toEqual(rankFeed(cards, ctxOf(c)));
          expect(new Set(pages).size).toBe(cards.length);
        },
      ),
    );
  });

  it('treats recently shown cards as a penalty, never a filter', () => {
    fc.assert(
      fc.property(libraryArb(), contextArb, (cards, c) => {
        const shown = cards.slice(0, SHOWN_WINDOW).map((card) => card.id);
        const without = scoreCards(cards, ctxOf(c));
        const withPenalty = scoreCards(cards, ctxOf(c, shown));
        cards.forEach((card, i) => {
          if (shown.includes(card.id))
            expect(withPenalty[i]).toBeLessThanOrEqual(without[i] as number);
          else expect(withPenalty[i]).toBe(without[i]);
        });
        // A library made entirely of recently shown cards still ranks all of them.
        expect(
          rankFeed(
            cards,
            ctxOf(
              c,
              cards.map((card) => card.id),
            ),
          ),
        ).toHaveLength(cards.length);
      }),
    );
  });

  const forgotten = (n: number): RankCard[] =>
    Array.from({ length: n }, (_, i) => ({
      id: `card-${i}`,
      createdAt: NOW - (300 + i) * DAY_MS,
      lastSeenAt: null,
      stability: 1,
      quality: 0,
      affinityTags: [],
      diversityTags: [],
    }));
  const wander = { affinity: 0, staleness: 1, quality: 0.2, jitter: 0.2, lambda: 0.65 };

  it('reshuffles on a new seed (F-17)', () => {
    const cards = forgotten(30);
    const a = rankFeed(cards, {
      tagWeights: {},
      weights: wander,
      seed: 1,
      now: NOW,
      recentlyShown: [],
    });
    const b = rankFeed(cards, {
      tagWeights: {},
      weights: wander,
      seed: 2,
      now: NOW,
      recentlyShown: [],
    });
    expect(a).not.toEqual(b);
    expect(new Set(a)).toEqual(new Set(b));
  });

  it('puts a card forgotten for months ahead of one seen yesterday, for every seed', () => {
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 0xffff_ffff }), (seed) => {
        const [old] = forgotten(1) as [RankCard];
        const recent: RankCard = {
          ...old,
          id: 'card-recent',
          lastSeenAt: NOW - DAY_MS,
          stability: 5,
        };
        const order = rankFeed([recent, old], {
          tagWeights: {},
          weights: wander,
          seed,
          now: NOW,
          recentlyShown: [],
        });
        expect(order).toEqual([old.id, recent.id]);
      }),
    );
  });
});
