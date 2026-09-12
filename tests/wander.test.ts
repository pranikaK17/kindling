import type { RankWeights } from '@/core/algo/rank';
import { SEEDS } from '@/core/db/seed';
import { describe, expect, it } from 'vitest';
import { type SimOptions, type SimResult, simulate } from './sim/wander';

/**
 * Wander, measured (F-19: "must be the best-tuned").
 *
 * These run the shipped Wander weights through a deterministic 90-day
 * simulation of §11's user — three sessions and five saves a week — and hold
 * them to §11's library-health bar. `TUNE=1 npx vitest run tests/wander.test.ts`
 * also prints the comparison table recorded in the Phase 3 LOG entry.
 */

const shipped = SEEDS.find((s) => s.name === 'Wander');
if (!shipped) throw new Error('Wander is not seeded');
const WANDER = shipped.weights;

/** The revision 1 seed, kept to show what the tuning fixed. */
const REV1: RankWeights = { affinity: 0, staleness: 1, quality: 0.2, jitter: 0.2, lambda: 0.65 };

const results = new Map<string, SimResult>();
function run(options: SimOptions): SimResult {
  const key = JSON.stringify(options);
  let result = results.get(key);
  if (!result) {
    result = simulate(options);
    results.set(key, result);
  }
  return result;
}

describe('Wander over 90 simulated days (§11)', () => {
  it('sees nearly all of a 2,000-card library that 90 days can reach, clearing §11’s 60%', () => {
    const r = run({ weights: WANDER, librarySize: 2000 });
    expect(r.coverage).toBeGreaterThan(0.6);
    expect(r.coverage).toBeGreaterThan(r.coverageBound - 0.05);
  }, 60_000);

  it('beats a plain shuffle by more than 15 points, and revision 1 by more than 30', () => {
    // Measured: 76.3% against 52.4% and 27.0%.
    const wander = run({ weights: WANDER, librarySize: 2000 });
    const shuffle = run({ weights: { ...WANDER, staleness: 0, jitter: 1 }, librarySize: 2000 });
    const rev1 = run({ weights: REV1, librarySize: 2000, viewFloor: 1 });
    expect(wander.coverage).toBeGreaterThan(shuffle.coverage + 0.15);
    expect(wander.coverage).toBeGreaterThan(rev1.coverage + 0.3);
  }, 60_000);

  it('surfaces new saves: all of them in a 600-card library, most of them at 2,000', () => {
    expect(run({ weights: WANDER, librarySize: 600 }).savesSurfaced).toBeGreaterThan(0.95);
    expect(run({ weights: WANDER, librarySize: 2000 }).savesSurfaced).toBeGreaterThan(0.5);
  }, 60_000);

  it('does not repeat cards between sessions, even in a small library', () => {
    expect(run({ weights: WANDER, librarySize: 150 }).repeatRate).toBeLessThan(0.01);
    expect(run({ weights: WANDER, librarySize: 600 }).repeatRate).toBe(0);
  }, 60_000);

  it('keeps neighbours apart with MMR', () => {
    const mmr = run({ weights: WANDER, librarySize: 2000 });
    const none = run({ weights: { ...WANDER, lambda: 1 }, librarySize: 2000 });
    expect(mmr.adjacentShared).toBeLessThan(none.adjacentShared * 0.7);
  }, 60_000);
});

type Config = Omit<SimOptions, 'librarySize'>;

const CONFIGS: Record<string, Config> = {
  'rev 1 (seeded)': { weights: REV1, viewFloor: 1 },
  'shuffle only': { weights: { ...REV1, staleness: 0, jitter: 1 }, viewFloor: 1 },
  'q0 j.05': { weights: WANDER, viewFloor: 1 },
  'q0 j.05 F7': { weights: WANDER, viewFloor: 7 },
  'shipped (F14)': { weights: WANDER },
  'q0 j.05 F30': { weights: WANDER, viewFloor: 30 },
  'q0 j.2 F14': { weights: { ...WANDER, jitter: 0.2 } },
  'q.2 j.2 F14': { weights: REV1 },
  'shipped λ1': { weights: { ...WANDER, lambda: 1 } },
  'shipped, no suppress': { weights: WANDER, suppression: false },
};

const pct = (x: number): string => `${(x * 100).toFixed(1).padStart(5)}%`;

describe.runIf(process.env.TUNE)('Wander tuning table', () => {
  it('prints', () => {
    const rows: string[] = [];
    for (const librarySize of [150, 600, 2000]) {
      for (const [name, config] of Object.entries(CONFIGS)) {
        const r = run({ librarySize, ...config });
        rows.push(
          [
            String(librarySize).padStart(5),
            name.padEnd(21),
            `cov ${pct(r.coverage)} / ${pct(r.coverageBound)}`,
            `repeat ${pct(r.repeatRate)}`,
            `adj ${pct(r.adjacentShared)}`,
            `saves ${pct(r.savesSurfaced)} in ${r.saveLatencyDays.toFixed(1).padStart(4)}d`,
            `maxExp ${String(r.maxExposure).padStart(2)}`,
          ].join('  '),
        );
      }
    }
    console.log(`\n${rows.join('\n')}`);
  }, 600_000);
});
