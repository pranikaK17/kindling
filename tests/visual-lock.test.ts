import { type KindlingDB, createDB } from '@/core/db/db';
import { newId } from '@/core/db/ids';
import { Card, LIVE, type Visual } from '@/core/db/models';
import { DexieRepository, visualIdentity } from '@/core/db/repo';
import { buildQuoteVisual } from '@/features/visual/quote';
import { beforeEach, describe, expect, it } from 'vitest';

/**
 * F-6 at the storage boundary. `setVisual` is the single write path for a
 * card's visual, so these tests are the specification of who may change one.
 */

let database: KindlingDB;
let repo: DexieRepository;

beforeEach(async () => {
  database = createDB(`kindling-lock-${Math.random().toString(36).slice(2)}`);
  await database.open();
  repo = new DexieRepository(database);
});

const imageVisual = (remoteUrl: string, over: Partial<Extract<Visual, { kind: 'image' }>> = {}) =>
  ({
    kind: 'image',
    source: 'og',
    originalKey: null,
    remoteUrl,
    variants: {
      grid: { key: 'k/grid', w: 600, h: 315, bytes: 1, mime: 'image/webp' },
      detail: null,
    },
    width: 1200,
    height: 630,
    thumbhash: 'YJqGPQw7sFlslqhFafSE+Q6oJ1h2iHB2Rw',
    dominant: ['#112233', '#445566', '#778899'],
    alt: 'x',
    attribution: null,
    ...over,
  }) satisfies Visual;

async function seed(over: Partial<Card> = {}): Promise<Card> {
  const now = Date.now();
  const card = Card.parse({
    id: newId(),
    createdAt: now,
    updatedAt: now,
    deletedAt: LIVE,
    title: 'Distributed caching',
    url: 'https://example.com/post',
    note: null,
    keywords: ['octopus'],
    boardIds: [],
    visual: buildQuoteVisual({ text: 'Cache invalidation is the hard part.' }),
    lastSeenAt: null,
    viewCount: 0,
    stability: 1,
    dhash: null,
    ...over,
  });
  await repo.putCard(card);
  return card;
}

describe('setVisual — F-6 enforced at the write', () => {
  it('lets enrichment upgrade an unlocked placeholder', async () => {
    const card = await seed();
    const result = await repo.setVisual(card.id, {
      visual: imageVisual('https://example.com/og.jpg'),
      dhash: '0123456789abcdef',
      mode: 'auto',
    });
    expect(result).toBe('applied');
    const stored = await repo.getCard(card.id);
    expect(stored?.visual.kind).toBe('image');
    expect(stored?.dhash).toBe('0123456789abcdef');
    expect(stored?.visualLocked).toBe(false);
  });

  it('locks the card when the user chooses', async () => {
    const card = await seed();
    await repo.setVisual(card.id, {
      visual: imageVisual('https://a/1.jpg'),
      dhash: null,
      mode: 'user',
    });
    expect((await repo.getCard(card.id))?.visualLocked).toBe(true);
  });

  it('refuses an automatic write computed before the user picked', async () => {
    // Enrichment read this card while it was unlocked, then spent seconds on
    // the network. The user picked in that window. The stale write must lose.
    const card = await seed();
    const before = await repo.getCard(card.id);
    expect(before?.visualLocked).toBe(false);

    const chosen = imageVisual('https://openverse/chosen.jpg', { source: 'search' });
    await repo.setVisual(card.id, { visual: chosen, dhash: null, mode: 'user' });

    const late = await repo.setVisual(card.id, {
      visual: imageVisual('https://example.com/og.jpg'),
      dhash: null,
      mode: 'auto',
    });
    expect(late).toBe('locked');
    expect((await repo.getCard(card.id))?.visual).toEqual(chosen);
  });

  it('allows derived data onto a locked card, but only for the same image', async () => {
    const chosen = imageVisual('https://openverse/chosen.jpg', { source: 'search' });
    const card = await seed({ visual: chosen, visualLocked: true });

    const derived = { ...chosen, thumbhash: 'derived', variants: { ...chosen.variants } };
    expect(
      await repo.setVisual(card.id, { visual: derived, dhash: 'ffffffffffffffff', mode: 'derive' }),
    ).toBe('applied');

    const other = imageVisual('https://openverse/other.jpg', { source: 'search' });
    expect(await repo.setVisual(card.id, { visual: other, dhash: null, mode: 'derive' })).toBe(
      'image-changed',
    );
    const stored = await repo.getCard(card.id);
    expect(stored?.visual).toEqual(derived);
    expect(stored?.visualLocked).toBe(true);
  });

  it('reports a deleted card as missing rather than resurrecting it', async () => {
    const card = await seed();
    await repo.deleteCard(card.id);
    expect(
      await repo.setVisual(card.id, {
        visual: imageVisual('https://a/b.jpg'),
        dhash: null,
        mode: 'auto',
      }),
    ).toBe('missing');
  });

  it('still parses at the boundary, so a visual without dimensions cannot land', async () => {
    const card = await seed();
    const bad = { ...imageVisual('https://a/b.jpg'), width: 0 };
    await expect(
      repo.setVisual(card.id, { visual: bad, dhash: null, mode: 'auto' }),
    ).rejects.toThrow();
  });

  it('identifies an image by what it is, not by what was derived from it', () => {
    const a = imageVisual('https://a/1.jpg');
    expect(visualIdentity(a)).toBe(visualIdentity({ ...a, thumbhash: 'other', width: 99 }));
    expect(visualIdentity(a)).not.toBe(visualIdentity(imageVisual('https://a/2.jpg')));
  });
});
