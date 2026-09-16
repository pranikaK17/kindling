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
 *
 * Tag weights lead with facets (`kind:repo`, `has:note`) derived from the card
 * in features/feed/order.ts. Revision 1 used only descriptive keywords
 * (`article`, `repo`), which associative keywords (F-7) almost never are, so
 * three of the four modes ranked like Wander. The descriptive tags stay at a
 * lower weight for the user who does type them.
 */

/** Bumped whenever SEEDS changes; `seedModes` upgrades older seeded rows. */
export const SEED_REVISION = 2;

const palettes = {
  build: { ground: '#0d1117', ink: '#e6edf3', accent: '#ff7b39' },
  learn: { ground: '#0f1419', ink: '#e8eef2', accent: '#4f9dfd' },
  skim: { ground: '#111014', ink: '#efe9f2', accent: '#c77dff' },
  wander: { ground: '#0b0b0f', ink: '#f0ece4', accent: '#f2c14e' },
} satisfies Record<string, Palette>;

type SeedSpec = Pick<Mode, 'name' | 'palette' | 'tagWeights' | 'filters' | 'weights'>;

export const SEEDS: readonly SeedSpec[] = [
  {
    name: 'Build',
    palette: palettes.build,
    // Intent-driven: the user has a weekend and wants buildable things — a
    // repo, or a note-to-self. Affinity dominates; staleness is a tiebreak.
    tagWeights: {
      'kind:repo': 1,
      'kind:note': 0.6,
      'has:note': 0.4,
      project: 0.7,
      tool: 0.6,
      idea: 0.6,
      code: 0.5,
    },
    filters: { boardIds: [], anyKeywords: [], hasNote: null, hasUrl: null },
    weights: { affinity: 1, staleness: 0.3, quality: 0.25, jitter: 0.05, lambda: 0.8 },
  },
  {
    name: 'Learn',
    palette: palettes.learn,
    tagWeights: {
      'kind:video': 1,
      'kind:link': 0.8,
      article: 0.6,
      paper: 0.6,
      talk: 0.6,
      course: 0.6,
    },
    // Long-form lives behind a link.
    filters: { boardIds: [], anyKeywords: [], hasNote: null, hasUrl: true },
    weights: { affinity: 0.9, staleness: 0.6, quality: 0.35, jitter: 0.08, lambda: 0.75 },
  },
  {
    name: 'Skim',
    palette: palettes.skim,
    tagWeights: { 'kind:post': 1, 'kind:screenshot': 0.9, quote: 0.6, thread: 0.6 },
    filters: { boardIds: [], anyKeywords: [], hasNote: null, hasUrl: null },
    // Low friction, high churn: heavy jitter, aggressive diversity so two
    // adjacent cards never feel like the same thing twice.
    weights: { affinity: 0.5, staleness: 0.7, quality: 0.1, jitter: 0.25, lambda: 0.6 },
  },
  {
    name: 'Wander',
    palette: palettes.wander,
    // The default surface (F-19) and the one that must be best-tuned, so these
    // weights are measured, not chosen: tests/wander.test.ts simulates 90 days
    // of browsing. Wander is defined by the absence of intent, so staleness
    // carries it alone. No quality prior: once staleness saturates, any
    // constant bonus is a wall, and revision 1's 0.2 kept the feed cycling
    // through noted cards — 27% of a 2,000-card library seen in 90 days, below
    // a plain shuffle. Jitter only has to order the equally forgotten.
    tagWeights: {},
    filters: { boardIds: [], anyKeywords: [], hasNote: null, hasUrl: null },
    weights: { affinity: 0, staleness: 1, quality: 0, jitter: 0.05, lambda: 0.65 },
  },
];

/** Name of the mode the app opens on when the user has made no choice. */
export const DEFAULT_MODE_NAME = 'Wander';

/**
 * The seed a mode began as, or null for one the user made. Rows are raw, so
 * `seedName` is absent on rows from before modes could be edited; a seeded row
 * of that age was never edited, so its name is still its seed's.
 */
export function seedNameOf(mode: Pick<Mode, 'name' | 'isSeeded' | 'seedName'>): string | null {
  return mode.seedName ?? (mode.isSeeded ? mode.name : null);
}

/**
 * Idempotent. Runs on every boot and only writes what is missing or out of
 * date, so it is safe after a partial failure and does not resurrect a mode the
 * user renamed or deleted: a seed is present if any row, tombstones included,
 * began as it, or already carries its name.
 *
 * A seeded row from an older revision is upgraded in place. An edit clears
 * `isSeeded` (features/feed/modes.ts), so a revision never overwrites the
 * user's own tuning (ADR 0012).
 */
export async function seedModes(): Promise<Mode[]> {
  const existing = await db.modes.toArray();
  const present = new Set(existing.flatMap((m) => [m.name, seedNameOf(m) ?? m.name]));
  const now = Date.now();

  const missing = SEEDS.filter((s) => !present.has(s.name)).map<Mode>((spec) => ({
    ...spec,
    id: newId(),
    createdAt: now,
    updatedAt: now,
    deletedAt: LIVE,
    isSeeded: true,
    seedRevision: SEED_REVISION,
    seedName: spec.name,
  }));

  const upgraded = existing.flatMap<Mode>((mode) => {
    // Absent on rows written before the field existed: those are revision 1.
    if (!mode.isSeeded || (mode.seedRevision ?? 1) >= SEED_REVISION) return [];
    const spec = SEEDS.find((s) => s.name === mode.name);
    return spec
      ? [{ ...mode, ...spec, seedRevision: SEED_REVISION, seedName: spec.name, updatedAt: now }]
      : [];
  });

  const writes = [...missing, ...upgraded];
  if (writes.length > 0) await db.modes.bulkPut(writes);

  const current = new Map(upgraded.map((m) => [m.id, m]));
  return [...existing.map((m) => current.get(m.id) ?? m), ...missing];
}
