import { type RankCard, qualityPrior, rankFeed } from '@/core/algo/rank';
import type { Card, Id, Mode, ModeFilters } from '@/core/db/models';
import { normalise } from '@/core/db/repo';
import { inferType, parseUrl } from '@/features/capture/infer';

/**
 * The bridge from cards and modes to the pure ranker in core/algo.
 *
 * Keywords alone cannot drive the seeded modes. F-7 asks for *associative*
 * keywords — "octopus" for an article on distributed caching — so a mode
 * defined by descriptive tags like `article` or `repo` would match almost
 * nothing a user actually typed, and Build, Learn and Skim would all collapse
 * into Wander. What a mode can know is what *kind* of thing a card is, so
 * every card carries facets derived from it: never typed, so F-10's "no
 * tagging step" still holds.
 */

export type Facet =
  | 'kind:video'
  | 'kind:repo'
  | 'kind:post'
  | 'kind:screenshot'
  | 'kind:link'
  | 'kind:note'
  | 'has:note';

export const FACETS: readonly Facet[] = [
  'kind:video',
  'kind:repo',
  'kind:post',
  'kind:screenshot',
  'kind:link',
  'kind:note',
  'has:note',
];

export const hasNote = (card: Card): boolean => (card.note?.trim().length ?? 0) > 0;

export function kindOf(card: Card): Facet {
  const { visual } = card;
  if (visual.kind === 'image' && (visual.source === 'shared' || visual.source === 'upload')) {
    return 'kind:screenshot';
  }
  const url = card.url ? parseUrl(card.url) : null;
  if (!url) return 'kind:note';
  switch (inferType(url)) {
    case 'youtube':
      return 'kind:video';
    case 'github':
      return 'kind:repo';
    case 'linkedin':
    case 'x':
    case 'reddit':
      return 'kind:post';
    default:
      return 'kind:link';
  }
}

/** Matched against a mode's tag weights (§7.1 step 2). */
export function affinityTags(card: Card, kind: Facet = kindOf(card)): string[] {
  const tags = [...card.keywords, kind];
  if (hasNote(card)) tags.push('has:note');
  return tags;
}

/**
 * Compared between neighbouring cards (§7.1 step 4). Boards are here because
 * the PRD's example is "three cards from the same board never sit adjacent".
 * The kind is here so a run of YouTube thumbnails, or of typeset cards, reads
 * as a run and gets broken up — which also answers some of §12.3's worry about
 * photographs and type clashing, by interleaving them rather than choosing one.
 */
export function diversityTags(card: Card, kind: Facet = kindOf(card)): string[] {
  return [...card.keywords, ...card.boardIds.map((b) => `board:${b}`), kind];
}

export function toRankCard(card: Card): RankCard {
  // Once, not once per tag list: it parses the card's URL, and this runs for
  // every card at every epoch.
  const kind = kindOf(card);
  return {
    id: card.id,
    createdAt: card.createdAt,
    lastSeenAt: card.lastSeenAt,
    stability: card.stability,
    quality: qualityPrior({
      hasNote: hasNote(card),
      // Absent on rows written before the field existed; see Card.openCount.
      openCount: card.openCount ?? 0,
      boardCount: card.boardIds.length,
    }),
    affinityTags: affinityTags(card, kind),
    diversityTags: diversityTags(card, kind),
  };
}

export const NO_FILTERS: ModeFilters = {
  boardIds: [],
  anyKeywords: [],
  hasNote: null,
  hasUrl: null,
};

export function matchesFilters(card: Card, filters: ModeFilters): boolean {
  if (
    filters.anyKeywords.length > 0 &&
    !filters.anyKeywords.some((k) => card.keywords.includes(normalise(k)))
  ) {
    return false;
  }
  if (filters.boardIds.length > 0 && !filters.boardIds.some((b) => card.boardIds.includes(b))) {
    return false;
  }
  if (filters.hasNote !== null && hasNote(card) !== filters.hasNote) return false;
  if (filters.hasUrl !== null && (card.url !== null) !== filters.hasUrl) return false;
  return true;
}

/**
 * The view's filters layered over the mode's: a field the view sets replaces
 * the mode's. Replace rather than intersect, so that "save this view as a mode"
 * (F-20) can store exactly the filters the user is looking at.
 */
export function effectiveFilters(mode: ModeFilters, view: Partial<ModeFilters>): ModeFilters {
  return {
    boardIds: view.boardIds && view.boardIds.length > 0 ? view.boardIds : mode.boardIds,
    anyKeywords:
      view.anyKeywords && view.anyKeywords.length > 0 ? view.anyKeywords : mode.anyKeywords,
    hasNote: view.hasNote ?? mode.hasNote,
    hasUrl: view.hasUrl ?? mode.hasUrl,
  };
}

export interface FeedInputs {
  cards: readonly Card[];
  mode: Pick<Mode, 'tagWeights' | 'weights'>;
  filters: ModeFilters;
  seed: number;
  now: number;
  recentlyShown: readonly string[];
}

/** The feed order for one epoch: filter, then rank (§7.1, §7.2). */
export function orderFeed({ cards, mode, filters, seed, now, recentlyShown }: FeedInputs): Id[] {
  const eligible = cards.filter((c) => matchesFilters(c, filters)).map(toRankCard);
  return rankFeed(eligible, {
    tagWeights: mode.tagWeights,
    weights: mode.weights,
    seed,
    now,
    recentlyShown,
  }) as Id[];
}
