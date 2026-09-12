import {
  FIELDS,
  FIELD_PARAMS,
  K1,
  type SearchDoc,
  type SearchHit,
  type SearchIndex,
  buildIndex,
  createIndex,
  indexStats,
  removeDoc,
  search,
  trigramsOf,
  upsertDoc,
} from '@/core/algo/search';
import { MAX_TOKEN_LENGTH, tokenize } from '@/core/algo/tokenize';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

/**
 * §6.7 and §7.5 as properties. The two that matter most: the index agrees with
 * a brute-force BM25F computed straight from the cards, and an index updated
 * card by card — saves, edits, deletions, in any order — answers every query
 * exactly as a rebuild does. A search index that drifts from its cards finds
 * deleted cards and loses saved ones, and no example test would find the
 * sequence of edits that makes it drift.
 */

// ─── Tokenizer ───────────────────────────────────────────────────────────────

describe('tokenize', () => {
  it('folds case and Latin accents, and keeps words in other scripts whole', () => {
    expect(tokenize('Café CAFÉ cafe')).toEqual(['cafe', 'cafe', 'cafe']);
    expect(tokenize('naïve—résumé, Ångström')).toEqual(['naive', 'resume', 'angstrom']);
    expect(tokenize('Ελληνικά')).toEqual(['ελληνικα']);
    expect(tokenize('हिंदी में')).toEqual(['हिंदी', 'में']);
    expect(tokenize('한국어 검색')).toEqual(['한국어', '검색']);
  });

  it('drops possessives and joins contractions, the same on both sides', () => {
    expect(tokenize("the octopus's arms")).toEqual(['the', 'octopus', 'arms']);
    expect(tokenize("don’t DON'T")).toEqual(['dont', 'dont']);
  });

  it('splits on punctuation and keeps digits', () => {
    expect(tokenize('distributed-caching, v2.0 (2026)')).toEqual([
      'distributed',
      'caching',
      'v2',
      '0',
      '2026',
    ]);
    expect(tokenize('  ...  ')).toEqual([]);
  });

  it('is idempotent: tokenizing its own output changes nothing', () => {
    fc.assert(
      fc.property(fc.fullUnicodeString({ maxLength: 60 }), (s) => {
        const once = tokenize(s);
        expect(tokenize(once.join(' '))).toEqual(once);
      }),
      { numRuns: 2000 },
    );
  });

  it('emits only non-empty words within the length cap', () => {
    fc.assert(
      fc.property(fc.fullUnicodeString({ maxLength: 200 }), (s) => {
        for (const token of tokenize(s)) {
          expect(token).toMatch(/^[\p{L}\p{N}][\p{L}\p{M}\p{N}]*$/u);
          expect(Array.from(token).length).toBeLessThanOrEqual(MAX_TOKEN_LENGTH);
        }
      }),
      { numRuns: 1000 },
    );
  });

  it('is case-insensitive over ASCII', () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 60 }), (s) => {
        expect(tokenize(s.toUpperCase())).toEqual(tokenize(s.toLowerCase()));
      }),
    );
  });
});

// ─── Generators ──────────────────────────────────────────────────────────────

/** A small vocabulary, so terms collide across cards and df and IDF vary. */
const WORDS = [
  'octopus',
  'octave',
  'lighthouse',
  'cache',
  'caching',
  'moss',
  'ember',
  'Émber',
  'river',
  'rivers',
  "octopus's",
  'the',
];
const word = fc.constantFrom(...WORDS);
const phrase = (max: number) => fc.array(word, { maxLength: max }).map((w) => w.join(' '));

const docFields = fc.record({
  keywords: fc.array(word, { maxLength: 3 }),
  title: phrase(6),
  note: fc.option(phrase(20), { nil: null }),
});

const SLOTS = 8;
const idOf = (slot: number): string => `card-${slot}`;

const docsArb = fc
  .uniqueArray(fc.integer({ min: 0, max: 40 }), { maxLength: 25 })
  .chain((slots) =>
    fc.tuple(...slots.map((slot) => docFields.map((d): SearchDoc => ({ id: idOf(slot), ...d })))),
  );

const queryArb = fc.oneof(
  word,
  phrase(3),
  fc.constantFrom('octo', 'cach', 'riv', 'octpus', 'lighthose', 'embr', 'o', 'the ', 'zebra'),
  fc.string({ maxLength: 12 }),
);

const optionsArb = fc.record({ prefix: fc.boolean(), fuzzy: fc.boolean() });

// ─── Reference ───────────────────────────────────────────────────────────────

/**
 * BM25F computed from the cards directly: no postings, no maintained lengths,
 * no document-frequency bookkeeping. Exact terms only — prefix and typo
 * expansion are checked against the incremental index instead.
 */
function referenceSearch(docs: readonly SearchDoc[], query: string): SearchHit[] {
  const tokenised = docs.map((d) => ({
    id: d.id,
    fields: [d.keywords.flatMap(tokenize), tokenize(d.title), tokenize(d.note ?? '')],
  }));
  const total = tokenised.length;
  if (total === 0) return [];
  const averages = FIELDS.map(
    (_, f) => tokenised.reduce((sum, d) => sum + (d.fields[f] as string[]).length, 0) / total,
  );
  const scores = new Map<string, number>();
  for (const term of new Set(tokenize(query))) {
    const df = tokenised.filter((d) => d.fields.some((list) => list.includes(term))).length;
    if (df === 0) continue;
    const idf = Math.log(1 + (total - df + 0.5) / (df + 0.5));
    for (const d of tokenised) {
      let weighted = 0;
      FIELDS.forEach((field, f) => {
        const list = d.fields[f] as string[];
        const n = list.filter((t) => t === term).length;
        if (n === 0) return;
        const { weight, b } = FIELD_PARAMS[field];
        const average = averages[f] as number;
        const norm = average > 0 ? 1 - b + (b * list.length) / average : 1;
        weighted += (weight * n) / norm;
      });
      if (weighted === 0) continue;
      const score = (idf * (weighted * (K1 + 1))) / (weighted + K1);
      scores.set(d.id, (scores.get(d.id) ?? 0) + score);
    }
  }
  return [...scores].map(([id, score]) => ({ id, score }));
}

const byId = (hits: readonly SearchHit[]) =>
  [...hits].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

/** Every query worth asking of an index: each word, and some that are not. */
const PROBES = [
  ...WORDS,
  ...WORDS.map((w) => `${w} `),
  'octo',
  'cach',
  'riv',
  'o',
  'octpus',
  'lighthose',
  'embr',
  'cache river',
  'the moss ',
  'zebra',
];

function answers(index: SearchIndex) {
  return PROBES.flatMap((q) =>
    [true, false].flatMap((prefix) =>
      [true, false].map((fuzzy) => ({
        q,
        prefix,
        fuzzy,
        hits: search(index, q, { prefix, fuzzy }),
      })),
    ),
  );
}

// ─── BM25F ───────────────────────────────────────────────────────────────────

describe('search: BM25F (§7.5)', () => {
  it('scores a one-card library as computed by hand', () => {
    const index = buildIndex([{ id: 'a', keywords: [], title: 'Octopus', note: null }]);
    // N = 1, df = 1: idf = ln(1 + 0.5/1.5). Title weight 2, length at average.
    const idf = Math.log(1 + 0.5 / 1.5);
    const expected = (idf * (2 * (K1 + 1))) / (2 + K1);
    const [hit] = search(index, 'octopus');
    expect(hit?.id).toBe('a');
    expect(hit?.score).toBeCloseTo(expected, 12);
  });

  it('agrees with a brute-force BM25F computed from the cards', () => {
    fc.assert(
      fc.property(docsArb, queryArb, (docs, query) => {
        const hits = search(buildIndex(docs), query, { prefix: false, fuzzy: false });
        const expected = referenceSearch(docs, query);
        expect(byId(hits).map((h) => h.id)).toEqual(byId(expected).map((h) => h.id));
        const reference = new Map(expected.map((h) => [h.id, h.score]));
        for (const hit of hits) expect(hit.score).toBeCloseTo(reference.get(hit.id) as number, 9);
      }),
      { numRuns: 500 },
    );
  });

  it('finds every card containing a query term, and only those', () => {
    fc.assert(
      fc.property(docsArb, queryArb, (docs, query) => {
        const terms = new Set(tokenize(query));
        const containing = docs
          .filter((d) =>
            [...d.keywords.flatMap(tokenize), ...tokenize(d.title), ...tokenize(d.note ?? '')].some(
              (t) => terms.has(t),
            ),
          )
          .map((d) => d.id)
          .sort();
        const hits = search(buildIndex(docs), query, { prefix: false, fuzzy: false });
        expect(hits.map((h) => h.id).sort()).toEqual(containing);
      }),
      { numRuns: 300 },
    );
  });

  it('scores every hit above zero, even for a term on every card', () => {
    fc.assert(
      fc.property(docsArb, queryArb, optionsArb, (docs, query, options) => {
        for (const hit of search(buildIndex(docs), query, options)) {
          expect(hit.score).toBeGreaterThan(0);
        }
      }),
      { numRuns: 300 },
    );
    const everywhere = buildIndex(
      ['a', 'b', 'c'].map((id) => ({ id, keywords: ['moss'], title: id, note: null })),
    );
    expect(search(everywhere, 'moss')).toHaveLength(3);
  });

  it('weights keywords over title over note (§7.5, F-22)', () => {
    // Every card has one token in each field, so lengths cannot decide it.
    const index = buildIndex([
      { id: 'in-note', keywords: ['moss'], title: 'ember', note: 'octopus' },
      { id: 'in-keywords', keywords: ['octopus'], title: 'ember', note: 'moss' },
      { id: 'in-title', keywords: ['moss'], title: 'octopus', note: 'ember' },
    ]);
    expect(search(index, 'octopus').map((h) => h.id)).toEqual([
      'in-keywords',
      'in-title',
      'in-note',
    ]);
  });

  it('finds a card by its keyword when the title is forgotten (F-22)', () => {
    const index = buildIndex([
      {
        id: 'caching',
        keywords: ['octopus'],
        title: 'Consistent hashing for distributed caches',
        note: null,
      },
      { id: 'other', keywords: ['lighthouse'], title: 'Lighthouse audits', note: null },
    ]);
    expect(search(index, 'octopus').map((h) => h.id)).toEqual(['caching']);
    expect(search(index, 'distributed caches').map((h) => h.id)).toEqual(['caching']);
  });

  it('saturates term frequency: repetition helps less each time', () => {
    const docs = [1, 2, 4, 8].map((n) => ({
      id: `x${n}`,
      keywords: [],
      title: '',
      note: Array.from({ length: 8 }, (_, i) => (i < n ? 'ember' : 'moss')).join(' '),
    }));
    const index = buildIndex([...docs, { id: 'pad', keywords: [], title: 'river', note: null }]);
    const score = new Map(search(index, 'ember').map((h) => [h.id, h.score]));
    const s = (n: number) => score.get(`x${n}`) as number;
    expect(s(2) - s(1)).toBeGreaterThan(s(4) - s(2));
    expect(s(4) - s(2)).toBeGreaterThan(s(8) - s(4));
  });

  it('respects limit, and orders ties deterministically regardless of insertion order', () => {
    fc.assert(
      fc.property(docsArb, queryArb, optionsArb, (docs, query, options) => {
        const forward = search(buildIndex(docs), query, options);
        const reversed = search(buildIndex([...docs].reverse()), query, options);
        expect(reversed).toEqual(forward);
        expect(search(buildIndex(docs), query, { ...options, limit: 2 })).toEqual(
          forward.slice(0, 2),
        );
      }),
      { numRuns: 300 },
    );
  });
});

// ─── Prefix and typos ────────────────────────────────────────────────────────

describe('search: prefix and typo fallback', () => {
  const library = buildIndex([
    { id: 'octopus', keywords: ['octopus'], title: 'Distributed caching', note: null },
    { id: 'octave', keywords: ['octave'], title: 'Music theory', note: null },
    { id: 'lighthouse', keywords: ['lighthouse'], title: 'Web performance', note: null },
  ]);

  it('treats the last term as a prefix while the query ends inside a word', () => {
    expect(search(library, 'octo').map((h) => h.id)).toEqual(['octopus']);
    expect(
      search(library, 'oct')
        .map((h) => h.id)
        .sort(),
    ).toEqual(['octave', 'octopus']);
    expect(search(library, 'cach').map((h) => h.id)).toEqual(['octopus']);
    // A trailing space ends the word: "octo" is then a whole term, with no match.
    expect(search(library, 'octo ', { fuzzy: false })).toEqual([]);
    expect(search(library, 'octo', { prefix: false, fuzzy: false })).toEqual([]);
  });

  it('ranks a whole-word match above a prefix expansion of the same letters', () => {
    const index = buildIndex([
      { id: 'exact', keywords: ['river'], title: 'a', note: null },
      { id: 'longer', keywords: ['rivers'], title: 'a', note: null },
    ]);
    expect(search(index, 'river').map((h) => h.id)).toEqual(['exact', 'longer']);
  });

  it('counts a query term once per card, at its best expansion', () => {
    const index = buildIndex([
      { id: 'many', keywords: [], title: 'cable cabin cabbage', note: null },
      { id: 'one', keywords: [], title: 'cabs', note: null },
    ]);
    const [many, one] = ['many', 'one'].map(
      (id) => search(index, 'cab', { fuzzy: false }).find((h) => h.id === id)?.score as number,
    );
    // Every term is on one card, so each has idf ln 2. Taken at its best, "cab"
    // scores "cabs" 0.83 and the three-word title 0.50 (via "cable"); summed
    // over its three expansions, the three-word title would win with 1.36.
    expect(one).toBeGreaterThan(many as number);
  });

  it('falls back to trigram similarity for a misspelt word', () => {
    expect(search(library, 'octpus').map((h) => h.id)).toEqual(['octopus']);
    expect(search(library, 'lighthose').map((h) => h.id)).toEqual(['lighthouse']);
    expect(search(library, 'octpus', { fuzzy: false })).toEqual([]);
    expect(search(library, 'zebra')).toEqual([]);
  });

  it('does not reach for lookalikes when the word itself matches', () => {
    // river and rivers are 0.625 similar by trigrams, well past the threshold.
    const index = buildIndex([
      { id: 'river', keywords: ['river'], title: 'a', note: null },
      { id: 'rivers', keywords: ['rivers'], title: 'a', note: null },
    ]);
    expect(search(index, 'river ').map((h) => h.id)).toEqual(['river']);
  });

  it('computes pg_trgm trigrams', () => {
    expect(trigramsOf('cat').sort()).toEqual(['  c', ' ca', 'at ', 'cat'].sort());
  });
});

// ─── Incremental updates ─────────────────────────────────────────────────────

type Op =
  | { kind: 'upsert'; slot: number; doc: Omit<SearchDoc, 'id'> }
  | { kind: 'remove'; slot: number };

const opArb: fc.Arbitrary<Op> = fc.oneof(
  fc.record({
    kind: fc.constant('upsert' as const),
    slot: fc.integer({ min: 0, max: SLOTS - 1 }),
    doc: docFields,
  }),
  fc.record({ kind: fc.constant('remove' as const), slot: fc.integer({ min: 0, max: SLOTS - 1 }) }),
);

describe('search: an index updated on save, edit and delete agrees with a rebuild', () => {
  it('answers every query exactly as an index rebuilt from the surviving cards', () => {
    fc.assert(
      fc.property(fc.array(opArb, { maxLength: 60 }), (ops) => {
        const incremental = createIndex();
        const library = new Map<string, SearchDoc>();
        for (const op of ops) {
          const id = idOf(op.slot);
          if (op.kind === 'upsert') {
            const doc = { id, ...op.doc };
            upsertDoc(incremental, doc);
            library.set(id, doc);
          } else {
            expect(removeDoc(incremental, id)).toBe(library.delete(id));
          }
        }
        // Rebuilt in a different order from the one the saves happened in.
        const rebuilt = buildIndex([...library.values()].reverse());
        expect(indexStats(incremental)).toEqual(indexStats(rebuilt));
        expect(answers(incremental)).toEqual(answers(rebuilt));
      }),
      { numRuns: 400 },
    );
  });

  it('leaves nothing behind once every card is deleted', () => {
    fc.assert(
      fc.property(docsArb, (docs) => {
        const index = buildIndex(docs);
        for (const d of docs) removeDoc(index, d.id);
        expect(indexStats(index)).toEqual(indexStats(createIndex()));
        expect(index.postings.size + index.trigrams.size + index.docs.size).toBe(0);
      }),
    );
  });

  it('skips a card whose indexed text has not changed', () => {
    const index = createIndex();
    const doc = { id: 'a', keywords: ['moss'], title: 'River', note: null };
    expect(upsertDoc(index, doc)).toBe(true);
    expect(upsertDoc(index, { ...doc })).toBe(false);
    expect(upsertDoc(index, { ...doc, title: 'Rivers' })).toBe(true);
    expect(search(index, 'river ', { fuzzy: false })).toEqual([]);
    expect(search(index, 'rivers').map((h) => h.id)).toEqual(['a']);
  });

  it('survives structured clone, as it must to cross a worker boundary', () => {
    fc.assert(
      fc.property(docsArb, (docs) => {
        const index = buildIndex(docs);
        expect(answers(structuredClone(index))).toEqual(answers(index));
      }),
      { numRuns: 50 },
    );
  });
});
