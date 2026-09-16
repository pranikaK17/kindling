import { hashString } from '@/core/algo/hash';
import { newId } from '@/core/db/ids';
import { type Id, LIVE, Mode, type ModeFilters, type Palette } from '@/core/db/models';
import { normalise } from '@/core/db/repo';
import { seedNameOf } from '@/core/db/seed';
import { contrastRatio } from '@/features/visual/contrast';

/**
 * F-20: "save this view as a mode", so modes accumulate through use rather than
 * through setup — and, once made, renamed, retuned and deleted (ADR 0012).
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

/**
 * Names are how the user tells modes (and boards) apart, so they are unique
 * ignoring case. `except` is the row being renamed, which may keep its name.
 */
export function checkName(
  name: string,
  existing: readonly { id?: Id; name: string }[],
  max: number,
  except?: Id,
): NameProblem | null {
  const trimmed = name.trim();
  if (trimmed.length === 0) return 'empty';
  if (trimmed.length > max) return 'too-long';
  const other = (m: { id?: Id }): boolean => except === undefined || m.id !== except;
  if (existing.some((m) => other(m) && normalise(m.name) === normalise(trimmed))) {
    return 'taken';
  }
  return null;
}

export function checkModeName(
  name: string,
  existing: readonly { id?: Id; name: string }[],
  except?: Id,
): NameProblem | null {
  // Seeding matches modes by name, so a user mode called "wander" would be
  // mistaken for the seeded one.
  return checkName(name, existing, MAX_MODE_NAME, except);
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
    seedName: null,
  });
}

/** What the mode editor changes. Palette and tag weights stay the mode's own. */
export type ModeEdit = Pick<Mode, 'name' | 'weights' | 'filters'>;

const sameEdit = (mode: Mode, edit: ModeEdit): boolean =>
  mode.name === edit.name.trim() &&
  JSON.stringify(mode.weights) === JSON.stringify(edit.weights) &&
  JSON.stringify(mode.filters) === JSON.stringify(edit.filters);

/**
 * The edited mode, or the mode itself when nothing changed.
 *
 * Any edit clears `isSeeded`: a seeded row is upgraded in place on the next
 * seed revision (core/db/seed.ts), which would overwrite the user's tuning.
 * `seedName` keeps the lineage, so a renamed seed is not seeded again.
 */
export function editMode(mode: Mode, edit: ModeEdit, now: number): Mode {
  if (sameEdit(mode, edit)) return mode;
  return Mode.parse({
    ...mode,
    name: edit.name.trim(),
    weights: edit.weights,
    filters: edit.filters,
    isSeeded: false,
    seedName: seedNameOf(mode),
    updatedAt: Math.max(now, mode.updatedAt + 1),
  });
}

/** The mode bar must never be empty: the last live mode cannot be deleted. */
export const canDeleteMode = (live: readonly Pick<Mode, 'id'>[]): boolean => live.length > 1;
