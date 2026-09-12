import { hashString } from '@/core/algo/hash';
import { newId } from '@/core/db/ids';
import { LIVE, Mode, type ModeFilters, type Palette } from '@/core/db/models';
import { normalise } from '@/core/db/repo';
import { contrastRatio } from '@/features/visual/contrast';

/**
 * F-20: "save this view as a mode", so modes accumulate through use rather than
 * through setup.
 */

export const MAX_MODE_NAME = 40;

/**
 * Accents for modes the user creates. Each is checked against the ground at
 * creation, because a mode's accent draws focus rings and the active chip, and
 * WCAG 1.4.11 asks 3:1 of both.
 */
const ACCENTS = ['#f2c14e', '#ff7b39', '#4f9dfd', '#c77dff', '#5fd38d', '#ff6b8b', '#4fd1c5'];

export function paletteFor(name: string, base: Palette): Palette {
  const start = hashString(normalise(name)) % ACCENTS.length;
  for (let i = 0; i < ACCENTS.length; i += 1) {
    const accent = ACCENTS[(start + i) % ACCENTS.length] as string;
    if (contrastRatio(accent, base.ground) >= 3) return { ...base, accent };
  }
  return base;
}

export type NameProblem = 'empty' | 'too-long' | 'taken';

export function checkModeName(
  name: string,
  existing: readonly Pick<Mode, 'name'>[],
): NameProblem | null {
  const trimmed = name.trim();
  if (trimmed.length === 0) return 'empty';
  if (trimmed.length > MAX_MODE_NAME) return 'too-long';
  // Seeding matches modes by name, so a user mode called "wander" would be
  // mistaken for the seeded one.
  if (existing.some((m) => normalise(m.name) === normalise(trimmed))) return 'taken';
  return null;
}

/**
 * A new mode that reproduces what is on screen: the base mode's weights, the
 * view's filters exactly, and the filtered keywords added to the tag weights so
 * the mode still leans towards them if its filters are later loosened.
 */
export function modeFromView(base: Mode, name: string, filters: ModeFilters, now: number): Mode {
  const tagWeights: Record<string, number> = { ...base.tagWeights };
  for (const keyword of filters.anyKeywords) {
    const k = normalise(keyword);
    tagWeights[k] = Math.max(tagWeights[k] ?? 0, 1);
  }
  return Mode.parse({
    id: newId(),
    createdAt: now,
    updatedAt: now,
    deletedAt: LIVE,
    name: name.trim(),
    palette: paletteFor(name, base.palette),
    tagWeights,
    filters,
    weights: base.weights,
    isSeeded: false,
    seedRevision: 0,
  });
}
