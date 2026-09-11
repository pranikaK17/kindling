import { type KindlingDB, createDB } from '@/core/db/db';
import { idTimestamp, newId } from '@/core/db/ids';
import { Card, LIVE, TEMPLATE_RATIO, isReplaceable, visualRatio } from '@/core/db/models';
import { DexieRepository, SHOWN_WINDOW, growStability, normalise } from '@/core/db/repo';
import { beforeEach, describe, expect, it } from 'vitest';

let db: KindlingDB;
let repo: DexieRepository;

function makeCard(over: Partial<Card> = {}): Card {
  const now = Date.now();
  return Card.parse({
    id: newId(),
    createdAt: now,
    updatedAt: now,
    deletedAt: LIVE,
    title: 'Distributed caching',
    url: 'https://example.com/post',
    note: null,
    keywords: ['octopus'],
    boardIds: [],
    visual: {
      kind: 'quote',
      template: 'field',
      text: 'Cache invalidation is the hard part.',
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

beforeEach(async () => {
  db = createDB(`kindling-test-${Math.random().toString(36).slice(2)}`);
  await db.open();
  repo = new DexieRepository(db);
});

describe('ids', () => {
  it('mints sortable v7 ids whose timestamp is recoverable', () => {
    const before = Date.now();
    const id = newId();
    const ts = idTimestamp(id);
    expect(ts).toBeGreaterThanOrEqual(before - 1000);
    expect(ts).toBeLessThanOrEqual(Date.now() + 1000);
  });

  it('sorts lexicographically in creation order', () => {
    const ids = Array.from({ length: 50 }, newId);
    expect([...ids].sort()).toEqual(ids);
  });
});

describe('repository', () => {
  it('round-trips a card', async () => {
    const card = makeCard();
    await repo.putCard(card);
    expect(await repo.getCard(card.id)).toMatchObject({ id: card.id, title: card.title });
  });

  it('normalises keywords on write, so the tag vocabulary is stable', async () => {
    const card = makeCard({ keywords: ['  Octopus ', 'DISTRIBUTED'] });
    await repo.putCard(card);
    const stored = await repo.getCard(card.id);
    expect(stored?.keywords).toEqual(['octopus', 'distributed']);
    expect(await repo.cardsByKeyword('Octopus')).toHaveLength(1);
  });

  it('rejects a malformed card at the boundary rather than storing it', async () => {
    // A card with no visual cannot exist (F-5) — the constraint the grid rests on.
    const bad = { ...makeCard(), visual: undefined } as unknown as Card;
    await expect(repo.putCard(bad)).rejects.toThrow();
    expect(await repo.countCards()).toBe(0);
  });

  it('soft-deletes, hiding the card from reads but keeping the tombstone', async () => {
    const card = makeCard();
    await repo.putCard(card);
    await repo.deleteCard(card.id);

    expect(await repo.getCard(card.id)).toBeUndefined();
    expect(await repo.allCards()).toHaveLength(0);
    expect(await repo.countCards()).toBe(0);
    // The row is still there — that is what makes a v2 sync able to propagate it.
    expect(await db.cards.get(card.id)).toBeDefined();
  });

  it('keeps live rows visible to the tombstone index (the null-index trap)', async () => {
    // If deletedAt were nullable, IndexedDB would omit live rows from the
    // index entirely and both of these would return 0.
    await repo.putCard(makeCard());
    await repo.putCard(makeCard());
    expect(await repo.countCards()).toBe(2);
    expect(await repo.allCards()).toHaveLength(2);
  });

  it('records a view and grows stability', async () => {
    const card = makeCard({ stability: 1 });
    await repo.putCard(card);
    await repo.markSeen(card.id, 1_700_000_000_000);

    const seen = await repo.getCard(card.id);
    expect(seen?.viewCount).toBe(1);
    expect(seen?.lastSeenAt).toBe(1_700_000_000_000);
    expect(seen?.stability).toBeCloseTo(1.4);
  });

  it('writes an outbox entry per mutation, so v2 sync has a log to replay', async () => {
    const card = makeCard();
    await repo.putCard(card);
    await repo.deleteCard(card.id);

    const entries = await db.outbox.orderBy('at').toArray();
    expect(entries.map((e) => e.op)).toEqual(['put', 'delete']);
    expect(entries.every((e) => e.rowId === card.id)).toBe(true);
  });

  it('trims the shown-card window to its bound', async () => {
    const ids = Array.from({ length: SHOWN_WINDOW + 15 }, newId);
    await repo.pushShown(ids);

    const recent = await repo.recentlyShown();
    expect(recent).toHaveLength(SHOWN_WINDOW);
    expect(await db.shown.count()).toBe(SHOWN_WINDOW);
    // Most recent first, and the oldest pushes were evicted.
    expect(recent[0]).toBe(ids[ids.length - 1]);
    expect(recent).not.toContain(ids[0]);
  });
});

describe('pure helpers', () => {
  it('clamps stability rather than letting it run away', () => {
    let s = 1;
    for (let i = 0; i < 100; i += 1) s = growStability(s);
    expect(s).toBe(365);
  });

  it('normalise is idempotent', () => {
    expect(normalise(normalise('  Octopus '))).toBe(normalise('  Octopus '));
  });

  it('routes only refetchable sources to the evictable tier', () => {
    expect(isReplaceable('youtube')).toBe(true);
    expect(isReplaceable('og')).toBe(true);
    // Losing these is data loss — they must never be in an evictable tier.
    expect(isReplaceable('shared')).toBe(false);
    expect(isReplaceable('upload')).toBe(false);
  });

  it('gives every visual a positive ratio, so masonry can pack pre-paint', () => {
    expect(
      visualRatio({
        kind: 'quote',
        template: 'shout',
        text: 'x',
        ratio: 1,
        ground: '#000000',
        ink: '#ffffff',
      }),
    ).toBe(1);
    for (const ratio of Object.values(TEMPLATE_RATIO)) expect(ratio).toBeGreaterThan(0);
  });
});
