import { DAY_MS } from '@/core/algo/retrievability';
import { db } from '@/core/db/db';
import { newId } from '@/core/db/ids';
import { Card, LIVE, type Mode, TEMPLATE_RATIO, type Visual } from '@/core/db/models';
import { SEED_REVISION, seedModes } from '@/core/db/seed';
import {
  FACETS,
  NO_FILTERS,
  affinityTags,
  diversityTags,
  effectiveFilters,
  kindOf,
  matchesFilters,
  orderFeed,
} from '@/features/feed/order';
import { beforeEach, describe, expect, it } from 'vitest';

/**
 * The bridge from records to the ranker: which facts about a card a mode can
 * see, and which cards a view admits.
 */

const NOW = 1_760_000_000_000;

const quote: Visual = {
  kind: 'quote',
  template: 'field',
  text: 'Cache invalidation is the hard part.',
  ratio: TEMPLATE_RATIO.field,
  ground: '#101014',
  ink: '#f0ece4',
};

const screenshot: Visual = {
  kind: 'image',
  source: 'shared',
  originalKey: 'k/orig',
  remoteUrl: null,
  variants: { grid: { key: 'k/orig', w: 600, h: 900, bytes: 0, mime: 'image/webp' }, detail: null },
  width: 600,
  height: 900,
  thumbhash: 'AAAAAA',
  dominant: ['#111111', '#222222', '#333333'],
  alt: 'x',
  attribution: null,
};

function card(over: Partial<Card> = {}): Card {
  return Card.parse({
    id: newId(),
    createdAt: NOW - 90 * DAY_MS,
    updatedAt: NOW - 90 * DAY_MS,
    deletedAt: LIVE,
    title: 'Saved',
    url: null,
    note: null,
    keywords: [],
    boardIds: [],
    visual: quote,
    lastSeenAt: null,
    viewCount: 0,
    stability: 1,
    dhash: null,
    ...over,
  });
}

describe('facets', () => {
  it('knows what kind of thing a card is without the user saying so', () => {
    expect(kindOf(card({ url: 'https://youtu.be/dQw4w9WgXcQ' }))).toBe('kind:video');
    expect(kindOf(card({ url: 'https://github.com/owner/repo' }))).toBe('kind:repo');
    expect(kindOf(card({ url: 'https://www.linkedin.com/posts/someone-123' }))).toBe('kind:post');
    expect(kindOf(card({ url: 'https://example.com/an-article' }))).toBe('kind:link');
    expect(kindOf(card())).toBe('kind:note');
    // A shared screenshot is a screenshot even when the share also carried a link.
    expect(kindOf(card({ url: 'https://example.com/post', visual: screenshot }))).toBe(
      'kind:screenshot',
    );
  });

  it('adds has:note only for a note with content, and boards only to diversity', () => {
    const boardId = newId();
    const noted = card({ keywords: ['octopus'], note: 'why it mattered', boardIds: [boardId] });
    expect(affinityTags(noted)).toEqual(['octopus', 'kind:note', 'has:note']);
    expect(affinityTags(card({ note: '   ' }))).not.toContain('has:note');
    expect(diversityTags(noted)).toEqual(['octopus', `board:${boardId}`, 'kind:note']);
  });
});

describe('filters', () => {
  it('admits a card on any listed keyword, ignoring case, and honours the tri-state flags', () => {
    const c = card({ keywords: ['octopus'], url: 'https://example.com/a' });
    expect(matchesFilters(c, NO_FILTERS)).toBe(true);
    expect(matchesFilters(c, { ...NO_FILTERS, anyKeywords: ['Moss', 'OCTOPUS'] })).toBe(true);
    expect(matchesFilters(c, { ...NO_FILTERS, anyKeywords: ['moss'] })).toBe(false);
    expect(matchesFilters(c, { ...NO_FILTERS, hasUrl: true })).toBe(true);
    expect(matchesFilters(c, { ...NO_FILTERS, hasUrl: false })).toBe(false);
    expect(matchesFilters(c, { ...NO_FILTERS, hasNote: true })).toBe(false);
    expect(matchesFilters(c, { ...NO_FILTERS, boardIds: [newId()] })).toBe(false);
  });

  it('layers a view over a mode field by field, so saving the view stores what is on screen', () => {
    const mode = { ...NO_FILTERS, hasUrl: true, anyKeywords: ['cache'] };
    expect(effectiveFilters(mode, {})).toEqual(mode);
    expect(effectiveFilters(mode, { anyKeywords: ['moss'], hasNote: true })).toEqual({
      ...mode,
      anyKeywords: ['moss'],
      hasNote: true,
    });
  });
});

describe('orderFeed', () => {
  const build = {
    tagWeights: { 'kind:repo': 1, 'kind:note': 0.6, 'has:note': 0.4, project: 0.7 },
    weights: { affinity: 1, staleness: 0.3, quality: 0.25, jitter: 0.05, lambda: 0.8 },
  };

  it('ranks only the cards the filters admit, each exactly once', () => {
    const cards = [
      ...Array.from({ length: 12 }, () => card({ url: 'https://example.com/x' })),
      ...Array.from({ length: 8 }, () => card()),
    ];
    const order = orderFeed({
      cards,
      mode: build,
      filters: { ...NO_FILTERS, hasUrl: true },
      seed: 7,
      now: NOW,
      recentlyShown: [],
    });
    expect(order).toHaveLength(12);
    expect(new Set(order)).toEqual(new Set(cards.slice(0, 12).map((c) => c.id)));
  });

  it('lets Build find repos, which no associative keyword would ever have matched', () => {
    const repos = Array.from({ length: 10 }, () =>
      card({ url: 'https://github.com/o/r', keywords: ['octopus'] }),
    );
    const links = Array.from({ length: 10 }, () =>
      card({ url: 'https://example.com/post', keywords: ['octopus'] }),
    );
    const order = orderFeed({
      cards: [...links, ...repos],
      mode: build,
      filters: NO_FILTERS,
      seed: 3,
      now: NOW,
      recentlyShown: [],
    });
    const repoIds = new Set(repos.map((c) => c.id));
    expect(order.slice(0, 10).every((id) => repoIds.has(id))).toBe(true);
  });
});

describe('seeded modes', () => {
  beforeEach(async () => {
    await db.delete();
    await db.open();
  });

  it('weights only facets a card can carry, or plain keywords', async () => {
    const modes = await seedModes();
    expect(modes.map((m) => m.name).sort()).toEqual(['Build', 'Learn', 'Skim', 'Wander']);
    for (const mode of modes) {
      expect(mode.seedRevision).toBe(SEED_REVISION);
      for (const tag of Object.keys(mode.tagWeights)) {
        expect(FACETS.includes(tag as never) || /^[a-z]+$/.test(tag)).toBe(true);
      }
    }
  });

  it('upgrades a seeded row from an older revision, and leaves the user’s own modes alone', async () => {
    const legacy = {
      id: newId(),
      createdAt: 1,
      updatedAt: 1,
      deletedAt: LIVE,
      name: 'Build',
      palette: { ground: '#0d1117', ink: '#e6edf3', accent: '#ff7b39' },
      tagWeights: { project: 1, repo: 0.9 },
      filters: NO_FILTERS,
      weights: { affinity: 1, staleness: 0.3, quality: 0.25, jitter: 0.05, lambda: 0.8 },
      isSeeded: true,
    } as unknown as Mode;
    const mine: Mode = {
      ...legacy,
      id: newId(),
      name: 'Weekend',
      isSeeded: false,
      seedRevision: 1,
    };
    await db.modes.bulkPut([legacy, mine]);

    const modes = await seedModes();
    const build = modes.find((m) => m.name === 'Build');
    expect(build?.id).toBe(legacy.id);
    expect(build?.tagWeights['kind:repo']).toBe(1);
    expect((await db.modes.get(legacy.id))?.seedRevision).toBe(SEED_REVISION);
    expect(await db.modes.get(mine.id)).toEqual(mine);

    const again = await db.modes.toArray();
    await seedModes();
    expect(await db.modes.toArray()).toEqual(again);
  });
});
