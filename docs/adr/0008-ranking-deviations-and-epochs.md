# ADR 0008 — Ranking: §7.1 corrected by simulation, and ranked once per epoch

- **Status** Accepted
- **Date** 2026-09-12
- **Deviates from** §7.1 (stability growth, the seed stability, the quality prior
  in Wander, the cost of MMR), §6.6 (the seeded modes' tag weights), §7.2 ("order
  is a pure function of (sessionSeed, filters)")

## Context

§7.1 specifies the feed's score as

    score = wA·affinity + wS·staleness + wQ·quality + wJ·jitter(seed, id)

with staleness = 1 − R(t), R(t) = exp(−t/S), stability S seeded at one day and
multiplied by 1.4 on every view, followed by windowed MMR that the PRD puts at
O(n·k) and "well under a frame budget" at 2,000 cards. §7.2 adds a seeded
shuffle, a penalty for the last ~40 cards shown, and a pagination guarantee.

Implemented as written, every part passed its unit tests and the whole failed
its purpose. That only showed up in a deterministic simulation of §11's user
(`tests/sim/wander.ts`): three sessions and five saves a week, 40 cards looked
at per session, for 90 days. It measures §11's library-health metric — the
share of the library the feed surfaces — against the bound any ranker could
reach with that many impressions.

## Decision

### 1. Stability grows by what the view taught (§7.1 step 1)

    S ← S · (1 + 0.4 · (1 − R))     clamped to [14, 365] once viewed

The PRD's unconditional ×1.4 rewards massed exposure: five glances in one
afternoon count as five spaced reviews. FSRS makes the gain vanish as
retrievability at review approaches 1, and this keeps that shape with the PRD's
constant as the ceiling.

### 2. A 14-day stability floor after a view

With a one-day seed, a card seen once is "forgotten" again in about three days
and competes at staleness ≈ 1 with cards unseen for a year, so the feed recycles
what it just showed. The floor sets S to at least 14 days on the first view, as
FSRS sets first-review stability by grade rather than growing the seed. Seven
days reached 68.8% coverage and thirty bought nothing over fourteen.

### 3. Wander has no quality prior

Once staleness saturates, which in a library older than a few days is almost
every card, any constant bonus decides the order outright: the feed cycles
through the cards that have a note. Revision 1's Wander, with quality 0.2, saw
**27%** of a 2,000-card library in 90 days — worse than a plain shuffle — and
even 0.02 saw 27.7%. Wander's weights are now staleness 1, jitter 0.05, λ 0.65,
quality 0. The intent-driven modes keep a small prior, where affinity
dominates.

### 4. Seeded modes weight derived facets (§6.6)

§6.6 seeds Build with `repo`, `project`, `tool` and Learn with `article`,
`paper`. F-7 asks for *associative* keywords — "octopus" for a caching article —
so those weights matched almost nothing, and three modes ranked like Wander.
Cards now carry facets derived from what they are (`kind:repo`, `kind:video`,
`has:note`; `features/feed/order.ts`), never typed, so F-10's "no tagging step"
holds. The descriptive tags stay at a lower weight for users who do type them.

### 5. MMR over a bounded pool, with cached similarities

Greedy MMR is O(n²·k), not O(n·k): each step rescans every remaining candidate.
The PRD's bound holds only over a bounded pool, so each step considers the 32
best-scoring remaining cards. A card outside the pool is already beaten by 32
others and reaches the pool as they are placed.

That was still 512,000 Jaccard computations at 2,000 cards, and in Chromium on
a 4× throttled CPU it was most of a 95ms long task (§ Cost, below). Each MMR step
adds one selection, so each candidate's similarities to the selections still in
its window are kept in a ring, with their maximum, and only the new one is
computed. `toRankCard` also derives a card's facet once instead of twice. The
output is identical: `tests/ranking.test.ts` compares the pass against an
uncached reference over arbitrary scores, tags, windows and pool sizes, and
`npm run check:feed` checks that the order in Chromium matches the order
computed in Node.

### 6. Rank once per epoch (deviation from §7.2)

"Order is a pure function of (sessionSeed, filters)" cannot hold as written.
The order also depends on every card's ranking state, and each view changes
it; and greedy MMR is sequential, so page 3 cannot be computed without pages 1
and 2.

An **epoch** is a (mode, session seed, filters) triple. Entering one flushes the
views recorded under the previous epoch, snapshots every live card and the
recently-shown window, ranks once and packs once. Pages are slices of that one
order. Nothing inside the epoch reorders it — not the views it records, not
enrichment, not a picture the user picks. A new epoch begins on pull-to-refresh,
a mode change, a change to the view's filters, or a new session after 30 minutes
idle. That keeps §7.2's actual guarantee: no card twice, none skipped.

Each epoch's ranking is marked with `performance.measure('kindling:rank')`, and
`check:feed` asserts exactly one per load.

## Wander, measured

2,000 cards, 90 simulated days. Coverage bound: 78%.

| Configuration | Coverage | New saves surfaced | Adjacent cards sharing a keyword |
|---|---|---|---|
| Revision 1 seed (quality 0.2, jitter 0.2, S floor 1) | 27.0% | 29.6% | 3.1% |
| True shuffle (staleness 0) | 52.4% | 35.2% | 3.8% |
| Quality 0, jitter 0.05, floor 1 | 56.0% | 29.6% | 3.0% |
| Floor 7 | 68.8% | 38.9% | 3.9% |
| **Shipped: quality 0, jitter 0.05, λ 0.65, floor 14** | **76.3%** | **61.1%** | **4.3%** |
| Floor 30 | 76.3% | 61.1% | 4.3% |
| Shipped with λ = 1 (no MMR) | 76.6% | 50.0% | 8.3% |

At 600 cards the shipped weights surface the whole library; at 150, the whole
library with new saves shown within 1.5 days. MMR halves adjacent keyword
sharing for 0.3 points of coverage. The caching in §5 changes none of these
numbers, because it changes no order.

## Cost, measured

`kindling:rank` in Chromium 152, 2,000 cards, emulated 412×915 phone, CPU
throttled 4× (`npm run check:feed`). An approximation of a mid-tier Android, not
one.

| Implementation | Wander, first load | Wander, after a pull | Build |
|---|---|---|---|
| As first built | 95.3ms | 91.4ms | 116.6ms |
| Similarities cached | 74.1ms | 64.4ms | 95.5ms |
| **Their maximum cached too, one URL parse per card** (median of three runs) | **56.7ms** | **50.3ms** | **78.6ms** |

The three final runs agreed to within 2.1ms. The longest task on load fell from
97ms to 67–72ms; what else is in that task has not been broken down.

In Node on an M-series Mac, unthrottled: 14ms as first built, 7ms now (MMR 11.1ms
→ 4.2ms, `toRankCard` 2.2ms → 1.3ms).

## Rejected

- **§7.1 and §7.2 as written.** Measured above.
- **Reshuffling per page.** Duplicates and skips cards across pages — the trap
  §7.2 itself describes.
- **Stopping each pool scan early** once λ·relevance cannot beat the best value.
  Exact, and it measured no faster (11.1ms → 10.9ms): every card carries a kind
  facet, so nearly every candidate resembles something in the window and the
  scan never stops. Removed rather than kept on the strength of its comment.
- **A pool of 16.** Halves MMR alone, but changes the order the simulation
  tuned, and the caching took more time out without changing anything.
- **Ranking in a worker, for now.** It moves the cost rather than removing it:
  2,000 cards would be structured-cloned across on the main thread, the first
  epoch would wait for a worker to start before the feed can paint, and ADR 0006
  keeps IndexedDB out of workers, so the read stays on the main thread anyway.
  Ranking also runs only at an epoch start, never on the scroll path. An input
  that lands during it waits behind a 50–80ms task (measured under throttling)
  against §9.1's 200ms INP budget; INP itself was not measured.

## Consequences

- A card shown and viewed keeps its place until the next epoch; the next one
  pushes it down.
- The ranker's inputs are plain data and its output is reproducible, so the
  expected order can be computed outside the browser. `check:feed` does.
- Ranking cost grows linearly with the library. The PRD expects about 10³ cards.

## Revisit when

A library passes ~5,000 cards, or ranking on a real mid-tier device exceeds
100ms. Then move `orderFeed` to a worker, sending `RankCard` projections rather
than cards, and keep the IndexedDB read where it is. Revisit the weights if real
usage contradicts the simulated user.
