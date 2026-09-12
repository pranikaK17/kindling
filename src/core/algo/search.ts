import { hashString } from './hash';
import { tokenize } from './tokenize';

/**
 * Library search (§6.7, §7.5): an inverted index ranked by BM25, hand-rolled
 * as ADR 0001 chose over SQLite FTS5.
 *
 * Where this differs from §7.5 as written, and why:
 *
 *  - **BM25F, not a BM25 score per field.** §7.5 asks for "keywords > title >
 *    note" without a method. Summing a per-field BM25 saturates each field
 *    separately, so a term once in every field beats a term repeated in the
 *    keywords. BM25F (Robertson & Zaragoza, 2004) weights and length-normalises
 *    each field's term frequency, sums them, and saturates once.
 *  - **Lucene's IDF, ln(1 + (N − df + 0.5)/(df + 0.5)).** The classic
 *    Robertson–Spärck Jones form goes negative once a term is on more than half
 *    the cards, and in a small library that ranks a matching card below one
 *    that does not match.
 *  - **The last query term is a prefix** while the query ends inside a word, so
 *    results follow typing. An expansion counts for the share of the term typed.
 *  - **Typos fall back to trigram similarity**, as pg_trgm computes it, over
 *    the vocabulary rather than the documents — and only for a term with no
 *    exact or prefix match, so a correct word never competes with its lookalikes.
 *  - A query term matching one card through several expansions counts once, at
 *    its best, so "c" does not score a card by how many c-words it holds.
 *
 * Determinism: ties break on `hashString(id)`, never on creation time, so search
 * does not become the reverse-chronological list F-16 rejects; and expansions
 * are chosen by document frequency, then term. The index keeps lengths and
 * document frequencies as integers, so an index updated card by card scores
 * every query exactly as a rebuild does (tests/search.test.ts).
 *
 * The index is plain data — Maps, Sets and arrays — so it survives structured
 * clone to and from a worker or IndexedDB without losing its shape.
 */

export const FIELDS = ['keywords', 'title', 'note'] as const;
export type Field = (typeof FIELDS)[number];

export interface FieldParams {
  weight: number;
  /** Length normalisation, 0–1. */
  b: number;
}

/**
 * Keywords get no length normalisation: they are one or two words by design
 * (F-7), and a card with three should not be penalised for it.
 */
export const FIELD_PARAMS: Readonly<Record<Field, FieldParams>> = {
  keywords: { weight: 3, b: 0 },
  title: { weight: 2, b: 0.75 },
  note: { weight: 1, b: 0.75 },
};

/** §7.5. */
export const K1 = 1.2;

export const MAX_PREFIX_EXPANSIONS = 48;
export const MAX_FUZZY_EXPANSIONS = 3;
/** pg_trgm's default `similarity_threshold`. */
export const FUZZY_THRESHOLD = 0.3;
/** Trigrams of a shorter term say too little to call it a typo. */
export const FUZZY_MIN_LENGTH = 3;

/** What the index needs of a card. OCR text joins this when §7.7's OCR lands. */
export interface SearchDoc {
  id: string;
  keywords: readonly string[];
  title: string;
  note: string | null;
}

export interface SearchHit {
  id: string;
  score: number;
}

export interface SearchOptions {
  /** Treat the last term as a prefix when the query ends inside a word. Default true. */
  prefix?: boolean;
  /** Fall back to trigram similarity for a term with no match. Default true. */
  fuzzy?: boolean;
  limit?: number;
}

interface DocEntry {
  /** The indexed text, so re-sending an unchanged card costs no work. */
  signature: string;
  /** Tokens per field, in FIELDS order. */
  lengths: number[];
  /** Term → frequency per field, shared with the postings. */
  terms: Map<string, number[]>;
}

export interface SearchIndex {
  docs: Map<string, DocEntry>;
  /** Term → card id → frequency per field. */
  postings: Map<string, Map<string, number[]>>;
  /** Total tokens per field, for the average length. Integers, so never drifts. */
  fieldLengths: number[];
  /** Trigram → terms containing it, for the typo fallback. */
  trigrams: Map<string, Set<string>>;
}

export function createIndex(): SearchIndex {
  return {
    docs: new Map(),
    postings: new Map(),
    fieldLengths: FIELDS.map(() => 0),
    trigrams: new Map(),
  };
}

export function buildIndex(docs: Iterable<SearchDoc>): SearchIndex {
  const index = createIndex();
  for (const doc of docs) upsertDoc(index, doc);
  return index;
}

const signatureOf = (doc: SearchDoc): string =>
  JSON.stringify([doc.keywords, doc.title, doc.note ?? '']);

function fieldTokens(doc: SearchDoc): string[][] {
  return [doc.keywords.flatMap(tokenize), tokenize(doc.title), tokenize(doc.note ?? '')];
}

/** Add or replace a card. Returns false when its indexed text is unchanged. */
export function upsertDoc(index: SearchIndex, doc: SearchDoc): boolean {
  const signature = signatureOf(doc);
  const existing = index.docs.get(doc.id);
  if (existing?.signature === signature) return false;
  if (existing) removeDoc(index, doc.id);

  const tokens = fieldTokens(doc);
  const terms = new Map<string, number[]>();
  tokens.forEach((list, f) => {
    for (const term of list) {
      let tf = terms.get(term);
      if (!tf) {
        tf = FIELDS.map(() => 0);
        terms.set(term, tf);
      }
      tf[f] = (tf[f] as number) + 1;
    }
  });
  const lengths = tokens.map((list) => list.length);

  for (const [term, tf] of terms) {
    let posting = index.postings.get(term);
    if (!posting) {
      posting = new Map();
      index.postings.set(term, posting);
      addTrigrams(index, term);
    }
    posting.set(doc.id, tf);
  }
  lengths.forEach((n, f) => {
    index.fieldLengths[f] = (index.fieldLengths[f] as number) + n;
  });
  index.docs.set(doc.id, { signature, lengths, terms });
  return true;
}

/** Remove a card — a deletion, or a card the library no longer holds. */
export function removeDoc(index: SearchIndex, id: string): boolean {
  const entry = index.docs.get(id);
  if (!entry) return false;
  for (const term of entry.terms.keys()) {
    const posting = index.postings.get(term);
    if (!posting) continue;
    posting.delete(id);
    if (posting.size === 0) {
      index.postings.delete(term);
      removeTrigrams(index, term);
    }
  }
  entry.lengths.forEach((n, f) => {
    index.fieldLengths[f] = (index.fieldLengths[f] as number) - n;
  });
  index.docs.delete(id);
  return true;
}

export interface IndexStats {
  docs: number;
  terms: number;
  trigrams: number;
  fieldLengths: readonly number[];
}

export function indexStats(index: SearchIndex): IndexStats {
  return {
    docs: index.docs.size,
    terms: index.postings.size,
    trigrams: index.trigrams.size,
    fieldLengths: [...index.fieldLengths],
  };
}

// ─── Trigrams ────────────────────────────────────────────────────────────────

/** pg_trgm's padding: two spaces before, one after, so a word's start weighs more. */
export function trigramsOf(term: string): string[] {
  const points = Array.from(`  ${term} `);
  const out = new Set<string>();
  for (let i = 0; i + 3 <= points.length; i += 1) out.add(points.slice(i, i + 3).join(''));
  return [...out];
}

function addTrigrams(index: SearchIndex, term: string): void {
  for (const g of trigramsOf(term)) {
    let terms = index.trigrams.get(g);
    if (!terms) {
      terms = new Set();
      index.trigrams.set(g, terms);
    }
    terms.add(term);
  }
}

function removeTrigrams(index: SearchIndex, term: string): void {
  for (const g of trigramsOf(term)) {
    const terms = index.trigrams.get(g);
    if (!terms) continue;
    terms.delete(term);
    if (terms.size === 0) index.trigrams.delete(g);
  }
}

// ─── Query ───────────────────────────────────────────────────────────────────

/** A vocabulary term standing in for a query term, and how much it counts. */
type Variant = readonly [term: string, factor: number];

const byFrequencyThenTerm =
  (index: SearchIndex) =>
  (a: string, b: string): number =>
    (index.postings.get(b)?.size ?? 0) - (index.postings.get(a)?.size ?? 0) || compare(a, b);

const compare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

function prefixVariants(index: SearchIndex, prefix: string): Variant[] {
  const matches: string[] = [];
  for (const term of index.postings.keys()) {
    if (term.length > prefix.length && term.startsWith(prefix)) matches.push(term);
  }
  return matches
    .sort(byFrequencyThenTerm(index))
    .slice(0, MAX_PREFIX_EXPANSIONS)
    .map((term) => [term, prefix.length / term.length] as const);
}

function fuzzyVariants(index: SearchIndex, term: string): Variant[] {
  if (Array.from(term).length < FUZZY_MIN_LENGTH) return [];
  const own = trigramsOf(term);
  const shared = new Map<string, number>();
  for (const g of own) {
    for (const candidate of index.trigrams.get(g) ?? []) {
      shared.set(candidate, (shared.get(candidate) ?? 0) + 1);
    }
  }
  const scored: Array<{ term: string; similarity: number }> = [];
  for (const [candidate, n] of shared) {
    const similarity = n / (own.length + trigramsOf(candidate).length - n);
    if (similarity >= FUZZY_THRESHOLD) scored.push({ term: candidate, similarity });
  }
  return scored
    .sort((a, b) => b.similarity - a.similarity || compare(a.term, b.term))
    .slice(0, MAX_FUZZY_EXPANSIONS)
    .map(({ term: t, similarity }) => [t, similarity] as const);
}

const ENDS_IN_WORD = /[\p{L}\p{M}\p{N}]$/u;

export function search(
  index: SearchIndex,
  query: string,
  { prefix = true, fuzzy = true, limit }: SearchOptions = {},
): SearchHit[] {
  const total = index.docs.size;
  const terms = [...new Set(tokenize(query))];
  if (total === 0 || terms.length === 0) return [];

  const averages = index.fieldLengths.map((sum) => sum / total);
  const params = FIELDS.map((f) => FIELD_PARAMS[f]);
  const partial = prefix && ENDS_IN_WORD.test(query);
  const scores = new Map<string, number>();

  terms.forEach((term, i) => {
    const variants: Variant[] = index.postings.has(term) ? [[term, 1]] : [];
    if (partial && i === terms.length - 1) variants.push(...prefixVariants(index, term));
    if (fuzzy && variants.length === 0) variants.push(...fuzzyVariants(index, term));

    const best = new Map<string, number>();
    for (const [variant, factor] of variants) {
      const posting = index.postings.get(variant);
      if (!posting) continue;
      const df = posting.size;
      const idf = Math.log(1 + (total - df + 0.5) / (df + 0.5));
      for (const [id, tf] of posting) {
        const lengths = index.docs.get(id)?.lengths;
        if (!lengths) continue;
        let weighted = 0;
        for (let f = 0; f < FIELDS.length; f += 1) {
          const n = tf[f] as number;
          if (n === 0) continue;
          const { weight, b } = params[f] as FieldParams;
          const average = averages[f] as number;
          const norm = average > 0 ? 1 - b + (b * (lengths[f] as number)) / average : 1;
          weighted += (weight * n) / norm;
        }
        const score = (factor * idf * (weighted * (K1 + 1))) / (weighted + K1);
        if (score > (best.get(id) ?? 0)) best.set(id, score);
      }
    }
    for (const [id, score] of best) scores.set(id, (scores.get(id) ?? 0) + score);
  });

  const hits = [...scores].map(([id, score]) => ({ id, score, tie: hashString(id) }));
  hits.sort((a, b) => b.score - a.score || a.tie - b.tie || compare(a.id, b.id));
  return (limit === undefined ? hits : hits.slice(0, limit)).map(({ id, score }) => ({
    id,
    score,
  }));
}
