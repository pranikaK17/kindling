import { type KindlingDB, createDB } from '@/core/db/db';
import { newId } from '@/core/db/ids';
import { Card, LIVE, TEMPLATE_RATIO } from '@/core/db/models';
import { DexieRepository } from '@/core/db/repo';
import { inlineEngine } from '@/core/workers/search-engine';
import type { SearchEngine } from '@/core/workers/search-types';
import { LibrarySearch, type LibrarySource } from '@/features/search/library';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The index kept in step with IndexedDB (ADR 0010), against a real repository
 * on fake-indexeddb and the real engine run inline. The worker itself — Comlink,
 * structured clone — is exercised in Chromium by `npm run check:worker`.
 */

async function until(condition: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('timed out waiting for condition');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}
const settle = () => new Promise((resolve) => setTimeout(resolve, 30));

function makeCard(over: Partial<Card> = {}): Card {
  const now = Date.now();
  return Card.parse({
    id: newId(),
    createdAt: now,
    updatedAt: now,
    deletedAt: LIVE,
    title: 'Untitled',
    url: null,
    note: null,
    keywords: [],
    boardIds: [],
    visual: {
      kind: 'quote',
      template: 'field',
      text: 'A saved thought.',
      ratio: TEMPLATE_RATIO.field,
      ground: '#101014',
      ink: '#f0ece4',
    },
    lastSeenAt: null,
    viewCount: 0,
    stability: 1,
    dhash: null,
    ...over,
  });
}

/** The repository, counting what the search asks of it. */
function counted(repo: DexieRepository) {
  const counts = { reads: 0, changes: 0, listeners: 0 };
  let afterRead: (() => Promise<void>) | null = null;
  const source: LibrarySource = {
    async allCards() {
      counts.reads += 1;
      const cards = await repo.allCards();
      const hook = afterRead;
      afterRead = null;
      if (hook) await hook();
      return cards;
    },
    observeLibraryChanges(listener) {
      counts.listeners += 1;
      const stop = repo.observeLibraryChanges(() => {
        counts.changes += 1;
        listener();
      });
      return () => {
        counts.listeners -= 1;
        stop();
      };
    },
  };
  return {
    source,
    counts,
    /** Run once, after the next read has been taken: a write that lands mid-sync. */
    afterNextRead(fn: () => Promise<void>) {
      afterRead = fn;
    },
  };
}

let db: KindlingDB;
let repo: DexieRepository;
let search: LibrarySearch | null = null;

beforeEach(async () => {
  db = createDB(`kindling-search-${Math.random().toString(36).slice(2)}`);
  await db.open();
  repo = new DexieRepository(db);
});

afterEach(() => {
  search?.dispose();
  search = null;
  vi.restoreAllMocks();
});

const ids = async (s: LibrarySearch, q: string) => (await s.query(q)).hits.map((h) => h.id);

describe('library search', () => {
  it('finds a card by its keyword when the title is forgotten (F-22), and by its title', async () => {
    const caching = makeCard({ title: 'Consistent hashing for caches', keywords: ['octopus'] });
    const other = makeCard({ title: 'Lighthouse audits', keywords: ['moss'] });
    await repo.putCard(caching);
    await repo.putCard(other);
    search = new LibrarySearch(repo, async () => inlineEngine());

    expect(await ids(search, 'octopus')).toEqual([caching.id]);
    expect(await ids(search, 'consistent hash')).toEqual([caching.id]);
    expect(await ids(search, 'OCTOPUS')).toEqual([caching.id]);
  });

  it('follows an edit and a delete, and forgets what the card no longer says', async () => {
    const card = makeCard({ title: 'Distributed caching', keywords: ['octopus'] });
    await repo.putCard(card);
    const { source, counts } = counted(repo);
    search = new LibrarySearch(source, async () => inlineEngine());
    expect(await ids(search, 'octopus')).toEqual([card.id]);

    const before = counts.changes;
    await repo.setKeywords(card.id, ['lighthouse']);
    await until(() => counts.changes > before);
    expect(await ids(search, 'lighthouse')).toEqual([card.id]);
    expect(await ids(search, 'octopus ')).toEqual([]);

    const beforeDelete = counts.changes;
    await repo.deleteCard(card.id);
    await until(() => counts.changes > beforeDelete);
    expect(await ids(search, 'lighthouse')).toEqual([]);
    expect(search.lastSync).toMatchObject({ cards: 0, removed: 1 });
  });

  it('does not re-read the library while nothing has changed', async () => {
    await repo.putCard(makeCard({ keywords: ['octopus'] }));
    const { source, counts } = counted(repo);
    search = new LibrarySearch(source, async () => inlineEngine());
    await search.query('octopus');
    await search.query('octo');
    await search.query('oct');
    await settle();
    expect(counts.reads).toBe(1);
  });

  it('re-reads after a view, and the engine finds nothing to reindex', async () => {
    const card = makeCard({ keywords: ['octopus'] });
    await repo.putCard(card);
    const { source, counts } = counted(repo);
    search = new LibrarySearch(source, async () => inlineEngine());
    await search.query('octopus');

    const before = counts.changes;
    await repo.markSeenMany([card.id]);
    await until(() => counts.changes > before);
    expect(await ids(search, 'octopus')).toEqual([card.id]);
    expect(counts.reads).toBe(2);
    expect(search.lastSync).toMatchObject({ cards: 1, changed: 0, removed: 0 });
  });

  it('shares one sync between queries that arrive together', async () => {
    await repo.putCard(makeCard({ keywords: ['octopus'] }));
    const { source, counts } = counted(repo);
    search = new LibrarySearch(source, async () => inlineEngine());
    const all = await Promise.all(
      ['o', 'oc', 'oct', 'octo', 'octopus'].map((q) => ids(search as LibrarySearch, q)),
    );
    expect(all.every((hits) => hits.length === 1)).toBe(true);
    expect(counts.reads).toBe(1);
  });

  it('does not lose a save that lands while a sync is reading', async () => {
    await repo.putCard(makeCard({ keywords: ['moss'] }));
    const { source, counts, afterNextRead } = counted(repo);
    search = new LibrarySearch(source, async () => inlineEngine());
    const late = makeCard({ keywords: ['octopus'] });
    afterNextRead(async () => {
      await repo.putCard(late);
    });

    // The first sync read the library before the save committed.
    await search.prepare();
    await until(() => counts.changes > 0);
    expect(await ids(search, 'octopus')).toEqual([late.id]);
    expect(counts.reads).toBe(2);
  });

  it('falls back to the inline engine once when the worker cannot start', async () => {
    const card = makeCard({ keywords: ['octopus'] });
    await repo.putCard(card);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const broken: SearchEngine = {
      sync: () => Promise.reject(new Error('search worker failed: did not start')),
      query: () => Promise.reject(new Error('unreachable')),
      dispose: () => {},
    };
    search = new LibrarySearch(
      repo,
      async () => broken,
      async () => inlineEngine(),
    );

    expect(await ids(search, 'octopus')).toEqual([card.id]);
    expect(await ids(search, 'octopus')).toEqual([card.id]);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('reports a failure it cannot recover from, and recovers on the next query', async () => {
    const card = makeCard({ keywords: ['octopus'] });
    await repo.putCard(card);
    let fail = true;
    const source: LibrarySource = {
      allCards: () => (fail ? Promise.reject(new Error('read failed')) : repo.allCards()),
      observeLibraryChanges: (listener) => repo.observeLibraryChanges(listener),
    };
    search = new LibrarySearch(source, async () => inlineEngine());
    await expect(search.query('octopus')).rejects.toThrow('read failed');
    fail = false;
    expect(await ids(search, 'octopus')).toEqual([card.id]);
  });

  it('stops listening once disposed', async () => {
    const { source, counts } = counted(repo);
    const s = new LibrarySearch(source, async () => inlineEngine());
    expect(counts.listeners).toBe(1);
    s.dispose();
    expect(counts.listeners).toBe(0);
  });

  it('hands back the card each hit was matched from, and forgets a deleted one', async () => {
    const card = makeCard({ title: 'Distributed caching', keywords: ['octopus'] });
    await repo.putCard(card);
    const { source, counts } = counted(repo);
    search = new LibrarySearch(source, async () => inlineEngine());
    expect(search.cardFor(card.id)).toBeUndefined();

    const [hit] = (await search.query('octopus')).hits;
    expect(search.cardFor(hit?.id as string)?.title).toBe('Distributed caching');

    const before = counts.changes;
    await repo.deleteCard(card.id);
    await until(() => counts.changes > before);
    await search.query('octopus');
    expect(search.cardFor(card.id)).toBeUndefined();
  });

  it('records one sync measure and one query measure, replaced rather than accumulated', async () => {
    await repo.putCard(makeCard({ keywords: ['octopus'] }));
    search = new LibrarySearch(repo, async () => inlineEngine());
    for (const q of ['o', 'oc', 'oct']) await search.query(q);
    expect(performance.getEntriesByName('kindling:search-query')).toHaveLength(1);
    expect(performance.getEntriesByName('kindling:search-sync')).toHaveLength(1);
  });
});
