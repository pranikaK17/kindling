import { type QuoteTemplate, TEMPLATE_RATIO, type Visual } from '@/core/db/models';
import { contrastRatio, inkFor, meetsAA } from './contrast';

/**
 * Typeset quote cards — rung 6 of the resolution ladder (§6.2) and its
 * terminal case, which is what makes F-5 ("no dead ends") true.
 *
 * F-13: these render as DOM, not raster. That is why this rung can run on the
 * save path inside the 300ms budget — it is pure computation, no canvas, no
 * network, no worker. Rasterisation via satori happens only on export.
 */

/** F-11: a pull quote, not the whole note. */
export const MAX_QUOTE_LENGTH = 140;

/** Numbered or bulleted lines, which `steps` lays out as a list. */
const LIST_MARKER = /(?:^|\n)\s*(?:\d+[.)]\s|[-*•·]\s)/;

/**
 * F-12 template selection.
 *
 * `essay` and `depth` share the 61–110 band in the PRD table, so the spec is
 * ambiguous there and needs a deterministic tiebreak. It must be deterministic
 * rather than random: F-6 makes a visual the card's identity and immutable, so
 * the same text has to produce the same template on every call — including
 * after an export/import round trip.
 */
export function selectTemplate(text: string): QuoteTemplate {
  const trimmed = text.trim();
  const len = trimmed.length;

  if (LIST_MARKER.test(trimmed)) return 'steps';
  if (len <= 24) return 'shout';
  if (len <= 60) return 'field';
  if (len <= 110) return hashString(trimmed) % 2 === 0 ? 'essay' : 'depth';

  // Past the table's bands. `mark` is listed as valid for any length and its
  // oversized opening quote carries long text better than `essay`'s margins.
  return 'mark';
}

/** FNV-1a. Small, fast, and stable across platforms — which matters for F-6. */
export function hashString(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i += 1) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/**
 * Grounds for quote cards. Deliberately saturated and dark-leaning: these cards
 * sit in the same masonry grid as photographs (open question §12.3), and a
 * light, low-chroma ground reads as a missing image rather than a design.
 */
const GROUNDS = [
  '#1a1333',
  '#0f2a2e',
  '#2b1414',
  '#14203a',
  '#2a1f0b',
  '#1d1526',
  '#0c2418',
  '#301a24',
] as const;

/**
 * Pick a ground deterministically from the text, so a card's appearance is a
 * function of its content (F-6) rather than of when it was created.
 */
export function groundFor(text: string, seed = ''): string {
  const ground = GROUNDS[hashString(text + seed) % GROUNDS.length];
  // GROUNDS is a non-empty const tuple, but noUncheckedIndexedAccess cannot
  // know the modulo is in range.
  return ground ?? '#1a1333';
}

/** Templates whose type is large enough to qualify for the 3:1 AA-large threshold. */
const LARGE_TYPE: ReadonlySet<QuoteTemplate> = new Set<QuoteTemplate>(['shout', 'field', 'mark']);

export interface QuoteCardInput {
  text: string;
  /** Overrides auto-selection (F-12: "overridable by tap"). */
  template?: QuoteTemplate;
  /** Mixed into ground selection so two cards with identical text can differ. */
  seed?: string;
}

/**
 * Build a quote visual, with its contrast guaranteed rather than assumed.
 *
 * Throws if the 4.5:1 floor cannot be met. That is intentional: a silent
 * fallback to an unreadable card is exactly the failure §9.2 is trying to
 * prevent, and `inkFor` is constructed so this is unreachable — the throw
 * exists to catch a future edit to GROUNDS that breaks the invariant, and
 * there is a test that asserts it over every ground.
 */
export function buildQuoteVisual(input: QuoteCardInput): Extract<Visual, { kind: 'quote' }> {
  const text = truncateQuote(input.text);
  if (text.length === 0) throw new Error('A quote card needs text');

  const template = input.template ?? selectTemplate(text);
  const large = LARGE_TYPE.has(template);
  const ground = groundFor(text, input.seed ?? '');
  const ink = inkFor(ground, large);

  if (!meetsAA(ink, ground, large)) {
    throw new Error(
      `Quote card contrast ${contrastRatio(ink, ground).toFixed(2)}:1 below AA for "${template}"`,
    );
  }

  return {
    kind: 'quote',
    template,
    text,
    ratio: TEMPLATE_RATIO[template],
    ground,
    ink,
  };
}

/**
 * F-11 caps a pull quote at 140 characters. Cut on a word boundary where one is
 * available in the last quarter of the budget, so we do not slice mid-word.
 */
export function truncateQuote(raw: string): string {
  const text = raw.trim().replace(/\s+/g, ' ');
  if (text.length <= MAX_QUOTE_LENGTH) return text;

  const slice = text.slice(0, MAX_QUOTE_LENGTH - 1);
  const lastSpace = slice.lastIndexOf(' ');
  const cut = lastSpace > MAX_QUOTE_LENGTH * 0.75 ? slice.slice(0, lastSpace) : slice;
  return `${cut.replace(/[,;:.\s]+$/, '')}…`;
}
