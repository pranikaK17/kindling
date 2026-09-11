import { db } from './db';
import { newId } from './ids';
import { LIVE, type Mode, type Palette } from './models';

/**
 * F-19: four seeded modes. A mode answers "why am I opening this app right
 * now" — the question a notes app has no answer to.
 *
 * The weights are the interesting part. They are not arbitrary: each mode is a
 * different point on the tradeoff between *relevance* (show me what I asked
 * for) and *rediscovery* (show me what I've forgotten), which is exactly what
 * wA and wS trade off in the §7.1.3 composite.
 */

const palettes = {
  build: { ground: '#0d1117', ink: '#e6edf3', accent: '#ff7b39' },
  learn: { ground: '#0f1419', ink: '#e8eef2', accent: '#4f9dfd' },
  skim: { ground: '#111014', ink: '#efe9f2', accent: '#c77dff' },
  wander: { ground: '#0b0b0f', ink: '#f0ece4', accent: '#f2c14e' },
} satisfies Record<string, Palette>;

type SeedSpec = Pick<Mode, 'name' | 'palette' | 'tagWeights' | 'filters' | 'weights'>;

const SEEDS: readonly SeedSpec[] = [
  {
    name: 'Build',
    palette: palettes.build,
    // Intent-driven: the user has a weekend and wants buildable things.
    // Affinity dominates; staleness is a tiebreak, not a driver.
    tagWeights: { project: 1, repo: 0.9, tool: 0.8, idea: 0.7, code: 0.6 },
    filters: { boardIds: [], anyKeywords: [], hasNote: null, hasUrl: null },
    weights: { affinity: 1, staleness: 0.3, quality: 0.25, jitter: 0.05, lambda: 0.8 },
  },
  {
    name: 'Learn',
    palette: palettes.learn,
    tagWeights: { article: 1, paper: 0.95, talk: 0.85, course: 0.8, concept: 0.7 },
    // Long-form deserves the user's own note as a quality signal.
    filters: { boardIds: [], anyKeywords: [], hasNote: null, hasUrl: true },
    weights: { affinity: 0.9, staleness: 0.6, quality: 0.35, jitter: 0.08, lambda: 0.75 },
  },
  {
    name: 'Skim',
    palette: palettes.skim,
    tagWeights: { quote: 1, post: 0.9, thread: 0.8, note: 0.7 },
    filters: { boardIds: [], anyKeywords: [], hasNote: null, hasUrl: null },
    // Low friction, high churn: heavy jitter, aggressive diversity so two
    // adjacent cards never feel like the same thing twice.
    weights: { affinity: 0.5, staleness: 0.7, quality: 0.1, jitter: 0.25, lambda: 0.6 },
  },
  {
    name: 'Wander',
    palette: palettes.wander,
    // The default surface (F-19) and the one that must be best-tuned.
    // No tag preference at all — Wander is defined by the *absence* of intent,
    // so staleness carries it almost alone. This is the mode where the whole
    // product thesis is tested: it should surface things the user has
    // genuinely forgotten they saved.
    tagWeights: {},
    filters: { boardIds: [], anyKeywords: [], hasNote: null, hasUrl: null },
    weights: { affinity: 0, staleness: 1, quality: 0.2, jitter: 0.2, lambda: 0.65 },
  },
];

/** Name of the mode the app opens on when the user has made no choice. */
export const DEFAULT_MODE_NAME = 'Wander';

/**
 * Idempotent. Runs on every boot and only writes what is missing, so it is
 * safe after a partial failure and does not resurrect a mode the user renamed
 * or deleted (deleted modes keep their tombstone and are matched here).
 */
export async function seedModes(): Promise<Mode[]> {
  const existing = await db.modes.toArray();
  const byName = new Map(existing.map((m) => [m.name, m]));

  const missing = SEEDS.filter((s) => !byName.has(s.name)).map<Mode>((spec) => {
    const now = Date.now();
    return {
      ...spec,
      id: newId(),
      createdAt: now,
      updatedAt: now,
      deletedAt: LIVE,
      isSeeded: true,
    };
  });

  if (missing.length > 0) await db.modes.bulkPut(missing);
  return [...existing, ...missing];
}
