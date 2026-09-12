import { mulberry32 } from '@/core/algo/prng';
import { planVariants } from '@/core/algo/resize';
import { type KindlingDB, createDB } from '@/core/db/db';
import { newId } from '@/core/db/ids';
import { Card, type Job, LIVE, type Visual } from '@/core/db/models';
import { DexieRepository } from '@/core/db/repo';
import { DeferError, PermanentError, TransientError } from '@/core/jobs/runner';
import type {
  EncodedVariant,
  FingerprintOutcome,
  ImageProcessor,
  ProcessOutcome,
  ProcessedImage,
} from '@/core/workers/image-types';
import {
  PENDING_THUMBHASH,
  proxiedUrl,
  resolveVisual,
  youtubeThumbUrl,
} from '@/features/visual/ladder';
import { type PipelineDeps, createHandlers, pickCandidate } from '@/features/visual/pipeline';
import { meetsQualityBar } from '@/features/visual/quality';
import { buildQuoteVisual } from '@/features/visual/quote';
import { MAX_CANDIDATES, findCandidates, queriesFor } from '@/features/visual/search';
import { beforeEach, describe, expect, it } from 'vitest';
import type { ImageCandidate } from '../api/_lib/imagesearch';

/**
 * The pipeline's decision tree, with the worker and the network faked. What the
 * fake cannot cover — real decoding and encoding — is checked in Chromium by
 * `npm run check:worker`.
 */

// ─── Fixtures ────────────────────────────────────────────────────────────────

const THUMBHASH = 'YJqGPQw7sFlslqhFafSE+Q6oJ1h2iHB2Rw';

function processed(width: number, height: number, dhash: string): ProcessedImage {
  const plan = planVariants(width, height);
  const variant = (w: number, h: number, bytes: number): EncodedVariant => ({
    blob: new Blob([new Uint8Array(bytes)], { type: 'image/webp' }),
    width: w,
    height: h,
    mime: 'image/webp',
  });
  return {
    width,
    height,
    grid: variant(plan.grid.width, plan.grid.height, 40),
    detail: plan.detail ? variant(plan.detail.width, plan.detail.height, 250) : null,
    thumbhash: THUMBHASH,
    dominant: ['#112233', '#445566', '#778899'],
    dhash,
  };
}

const ok = (image: ProcessedImage): ProcessOutcome => ({ ok: true, image });

/** Deterministic, well-separated 64-bit hashes. */
const hashes = (() => {
  const rand = mulberry32(7);
  return Array.from({ length: 60 }, () =>
    Array.from({ length: 16 }, () => Math.floor(rand() * 16).toString(16)).join(''),
  );
})();
const hashAt = (i: number): string => hashes[i] ?? '0'.repeat(16);

const flip = (hex: string, bits: readonly number[]): string => {
  let v = BigInt(`0x${hex}`);
  for (const b of bits) v ^= 1n << BigInt(b);
  return v.toString(16).padStart(16, '0');
};

const job = (cardId: Card['id'], kind: Job['kind'] = 'enrich'): Job => ({
  id: newId(),
  kind,
  cardId,
  state: 'running',
  payload: {},
  attempts: 1,
  lastError: null,
  createdAt: 0,
  runAfter: 0,
});

function cardWith(visual: Visual, over: Partial<Card> = {}): Card {
  const now = Date.now();
  return Card.parse({
    id: newId(),
    createdAt: now,
    updatedAt: now,
    deletedAt: LIVE,
    title: 'Distributed caching',
    url: null,
    note: null,
    keywords: ['octopus'],
    boardIds: [],
    visual,
    lastSeenAt: null,
    viewCount: 0,
    stability: 1,
    dhash: null,
    ...over,
  });
}

// ─── Harness ─────────────────────────────────────────────────────────────────

let database: KindlingDB;
let repo: DexieRepository;
let stored: Map<string, EncodedVariant>;
let deleted: string[];
let originals: Map<string, Blob>;
let byUrl: Map<string, ProcessOutcome>;
let blobOutcome: ProcessOutcome;
let fingerprints: Map<string, FingerprintOutcome>;
let metadata: { image: string | null } | Error;
let metadataCalls: number;
let isOnline: boolean;
let beforeProcess: ((url: string) => Promise<void>) | null;
let deps: PipelineDeps;

beforeEach(async () => {
  database = createDB(`kindling-pipeline-${Math.random().toString(36).slice(2)}`);
  await database.open();
  repo = new DexieRepository(database);
  stored = new Map();
  deleted = [];
  originals = new Map();
  byUrl = new Map();
  blobOutcome = { ok: false, reason: 'undecodable' };
  fingerprints = new Map();
  metadata = { image: null };
  metadataCalls = 0;
  isOnline = true;
  beforeProcess = null;

  const processor: ImageProcessor = {
    async process(input) {
      if (input.kind === 'blob') return blobOutcome;
      await beforeProcess?.(input.url);
      return byUrl.get(input.url) ?? { ok: false, reason: 'http', status: 404 };
    },
    async fingerprint(input) {
      if (input.kind === 'blob') return { ok: false, reason: 'undecodable' };
      return fingerprints.get(input.url) ?? { ok: false, reason: 'http', status: 404 };
    },
  };

  deps = {
    repo,
    processor,
    storeVariant: async (key, v) => void stored.set(key, v),
    deleteBlob: async (key) => {
      deleted.push(key);
      stored.delete(key);
    },
    readBlob: async (key) => originals.get(key) ?? null,
    fetchMetadata: async () => {
      metadataCalls += 1;
      if (metadata instanceof Error) throw metadata;
      return metadata;
    },
    online: () => isOnline,
  };
});

const handlers = () => createHandlers(deps);
const run = async (cardId: Card['id'], kind: Job['kind'] = 'enrich') => {
  const handler = handlers()[kind];
  if (!handler) throw new Error(`no handler for ${kind}`);
  await handler(job(cardId, kind));
};

async function sharedCard(locked = false): Promise<Card> {
  const id = newId();
  const key = `${id}/orig`;
  const blob = new Blob([new Uint8Array(1000)], { type: 'image/jpeg' });
  originals.set(key, blob);
  const { visual } = resolveVisual({
    type: 'text',
    ref: { kind: 'none' },
    url: null,
    title: 'Screenshot',
    quoteText: '',
    keywords: [],
    image: { blob, width: 4000, height: 3000, key },
  });
  const card = cardWith(visual, { id, visualLocked: locked });
  await repo.putCard(card);
  return card;
}

async function youtubeCard(videoId = 'dQw4w9WgXcQ'): Promise<Card> {
  const url = `https://youtube.com/watch?v=${videoId}`;
  const { visual } = resolveVisual({
    type: 'youtube',
    ref: { kind: 'youtube', videoId },
    url: new URL(url),
    title: 'A talk',
    quoteText: '',
    keywords: [],
  });
  const card = cardWith(visual, { url });
  await repo.putCard(card);
  return card;
}

async function quoteCard(over: Partial<Card> = {}): Promise<Card> {
  const card = cardWith(buildQuoteVisual({ text: 'Cache invalidation is the hard part.' }), {
    url: 'https://blog.example.com/caching',
    ...over,
  });
  await repo.putCard(card);
  return card;
}

const reload = async (card: Card): Promise<Card> => {
  const fresh = await repo.getCard(card.id);
  if (!fresh) throw new Error('card vanished');
  return fresh;
};

// ─── derive-variants ─────────────────────────────────────────────────────────

describe('derive-variants (rung 1)', () => {
  it('derives variants, ThumbHash, colours and dHash, and keeps the original', async () => {
    const card = await sharedCard();
    blobOutcome = ok(processed(4000, 3000, hashAt(0)));

    await run(card.id, 'derive-variants');
    const after = await reload(card);
    if (after.visual.kind !== 'image') throw new Error('expected an image');

    expect(after.visual.originalKey).toBe(`${card.id}/orig`);
    expect(after.visual.thumbhash).not.toBe(PENDING_THUMBHASH);
    expect(after.visual.variants.grid).toMatchObject({ w: 600, h: 450, bytes: 40 });
    expect(after.visual.variants.detail).toMatchObject({ w: 1600, h: 1200, bytes: 250 });
    expect(after.dhash).toBe(hashAt(0));
    expect(stored.size).toBe(2);
    // The grid placeholder pointed at the original's key; it must not be swept.
    expect(deleted).not.toContain(`${card.id}/orig`);
  });

  it('derives onto a locked card, because it is still the same image', async () => {
    const card = await sharedCard(true);
    blobOutcome = ok(processed(4000, 3000, hashAt(1)));
    await run(card.id, 'derive-variants');
    const after = await reload(card);
    expect(after.dhash).toBe(hashAt(1));
    expect(after.visualLocked).toBe(true);
  });

  it('treats the Phase 1 thumbhash and dhash jobs as the same work, done once', async () => {
    const card = await sharedCard();
    blobOutcome = ok(processed(4000, 3000, hashAt(2)));
    await run(card.id, 'derive-variants');
    blobOutcome = { ok: false, reason: 'undecodable' }; // would throw if re-run
    await expect(run(card.id, 'thumbhash')).resolves.toBeUndefined();
    await expect(run(card.id, 'dhash')).resolves.toBeUndefined();
  });

  it('fails permanently when the original bytes are gone', async () => {
    const card = await sharedCard();
    originals.clear();
    await expect(run(card.id, 'derive-variants')).rejects.toBeInstanceOf(PermanentError);
  });
});

// ─── enrich: YouTube and GitHub ──────────────────────────────────────────────

describe('enrich — rungs 2 and 3', () => {
  it('steps down the 16:9 chain when maxresdefault is missing', async () => {
    const card = await youtubeCard();
    const hq720 = youtubeThumbUrl('dQw4w9WgXcQ', 1);
    byUrl.set(proxiedUrl(hq720), ok(processed(1280, 720, hashAt(3))));

    await run(card.id);
    const after = await reload(card);
    if (after.visual.kind !== 'image') throw new Error('expected an image');
    expect(after.visual.remoteUrl).toBe(hq720);
    expect(after.visual.width / after.visual.height).toBeCloseTo(16 / 9);
    expect(after.dhash).toBe(hashAt(3));
  });

  it('falls back to a quote card when no thumbnail exists (F-5)', async () => {
    const card = await youtubeCard();
    await run(card.id);
    expect((await reload(card)).visual.kind).toBe('quote');
  });

  it('retries a network failure instead of concluding the thumbnail is gone', async () => {
    const card = await youtubeCard();
    byUrl.set(proxiedUrl(youtubeThumbUrl('dQw4w9WgXcQ', 0)), { ok: false, reason: 'network' });
    await expect(run(card.id)).rejects.toBeInstanceOf(TransientError);
    expect((await reload(card)).visual.kind).toBe('image');
  });

  it('defers a rate-limited fetch instead of spending retries inside the window', async () => {
    const card = await youtubeCard();
    byUrl.set(proxiedUrl(youtubeThumbUrl('dQw4w9WgXcQ', 0)), {
      ok: false,
      reason: 'http',
      status: 429,
    });
    const error = await run(card.id).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(DeferError);
    expect((error as DeferError).delayMs).toBeGreaterThanOrEqual(60_000);
  });

  it('defers while offline without burning an attempt', async () => {
    const card = await youtubeCard();
    isOnline = false;
    await expect(run(card.id)).rejects.toBeInstanceOf(DeferError);
  });
});

// ─── enrich: OG image ────────────────────────────────────────────────────────

describe('enrich — rung 4 (OG image)', () => {
  const OG = 'https://blog.example.com/og.jpg';

  it('upgrades a typeset card to the page image', async () => {
    const card = await quoteCard();
    metadata = { image: OG };
    byUrl.set(proxiedUrl(OG), ok(processed(1200, 630, hashAt(4))));

    await run(card.id);
    const after = await reload(card);
    if (after.visual.kind !== 'image') throw new Error('expected an image');
    expect(after.visual).toMatchObject({ source: 'og', remoteUrl: OG, width: 1200, height: 630 });
    expect(after.visualLocked).toBe(false);
  });

  it('keeps the typeset card when the OG image is below the quality bar (§12.5)', async () => {
    const card = await quoteCard();
    metadata = { image: OG };
    byUrl.set(proxiedUrl(OG), ok(processed(200, 200, hashAt(5))));
    await run(card.id);
    expect((await reload(card)).visual.kind).toBe('quote');
    expect(stored.size).toBe(0);
  });

  it("refuses a site's default OG image that is already in the library (F-9 on rung 4)", async () => {
    await repo.putCard(cardWith(buildQuoteVisual({ text: 'earlier post' }), { dhash: hashAt(6) }));
    const card = await quoteCard();
    metadata = { image: OG };
    byUrl.set(proxiedUrl(OG), ok(processed(1200, 630, flip(hashAt(6), [3, 30]))));

    await run(card.id);
    expect((await reload(card)).visual.kind).toBe('quote');
  });

  it('never touches a locked card, and does not even scrape for one (F-6)', async () => {
    const card = await quoteCard({ visualLocked: true });
    metadata = { image: OG };
    await run(card.id);
    expect(metadataCalls).toBe(0);
    expect((await reload(card)).visual.kind).toBe('quote');
  });

  it('loses to a pick made while it was in flight, and cleans up after itself', async () => {
    const card = await quoteCard();
    metadata = { image: OG };
    byUrl.set(proxiedUrl(OG), ok(processed(1200, 630, hashAt(7))));

    const chosen = cardWith(buildQuoteVisual({ text: 'the one I picked' })).visual;
    beforeProcess = async () => {
      await repo.setVisual(card.id, { visual: chosen, dhash: null, mode: 'user' });
    };

    await run(card.id);
    const after = await reload(card);
    expect(after.visual).toEqual(chosen);
    expect(after.visualLocked).toBe(true);
    // Its variants were stored before the refusal; they must not be left behind.
    expect(stored.size).toBe(0);
  });

  it('retries when the scrape itself fails transiently', async () => {
    const card = await quoteCard();
    metadata = new TransientError('502');
    await expect(run(card.id)).rejects.toBeInstanceOf(TransientError);
  });
});

// ─── The picker ──────────────────────────────────────────────────────────────

const candidate = (id: string, over: Partial<ImageCandidate> = {}): ImageCandidate => ({
  id,
  provider: 'openverse',
  url: `https://images.example.org/${id}.jpg`,
  thumbnail: `https://api.openverse.org/v1/images/${id}/thumb/`,
  width: 1024,
  height: 768,
  title: `Photo ${id}`,
  creator: 'someone',
  license: 'by 2.0',
  licenseUrl: 'https://creativecommons.org/licenses/by/2.0/',
  landingUrl: `https://flickr.example/${id}`,
  attribution: `"Photo ${id}" by someone is licensed under CC BY 2.0.`,
  ...over,
});

describe('pickCandidate (F-8)', () => {
  it('locks the card and records the credit and tag-derived alt text', async () => {
    const card = await quoteCard({ keywords: ['octopus', 'lighthouse'] });
    const c = candidate('a');
    byUrl.set(proxiedUrl(c.url), ok(processed(1024, 768, hashAt(8))));

    expect(await pickCandidate(deps, card.id, c)).toBe('applied');
    const after = await reload(card);
    if (after.visual.kind !== 'image') throw new Error('expected an image');
    expect(after.visualLocked).toBe(true);
    expect(after.visual).toMatchObject({ source: 'search', remoteUrl: c.url });
    expect(after.visual.attribution).toContain('CC BY 2.0');
    expect(after.visual.alt).toContain('octopus');
  });

  it("falls back to the provider's thumbnail when the original will not load", async () => {
    const card = await quoteCard();
    const c = candidate('b');
    byUrl.set(proxiedUrl(c.thumbnail), ok(processed(600, 450, hashAt(9))));
    expect(await pickCandidate(deps, card.id, c)).toBe('applied');
    const after = await reload(card);
    expect(after.visual.kind === 'image' && after.visual.remoteUrl).toBe(c.thumbnail);
  });

  it('replaces a shared image without ever deleting the original bytes', async () => {
    const card = await sharedCard();
    blobOutcome = ok(processed(4000, 3000, hashAt(10)));
    await run(card.id, 'derive-variants');
    const derived = await reload(card);
    const oldGrid = derived.visual.kind === 'image' ? derived.visual.variants.grid.key : '';

    const c = candidate('c');
    byUrl.set(proxiedUrl(c.url), ok(processed(1024, 768, hashAt(11))));
    await pickCandidate(deps, card.id, c);

    expect(deleted).toContain(oldGrid);
    expect(deleted).not.toContain(`${card.id}/orig`);
  });

  it('reports an image that cannot be fetched at all', async () => {
    const card = await quoteCard();
    expect(await pickCandidate(deps, card.id, candidate('gone'))).toBe('unavailable');
    expect((await reload(card)).visualLocked).toBe(false);
  });
});

// ─── Candidate search ────────────────────────────────────────────────────────

describe('findCandidates (F-7, F-8, F-9)', () => {
  const fingerprint = (c: ImageCandidate, dhash: string, w = 600, h = 450) =>
    fingerprints.set(proxiedUrl(c.thumbnail), { ok: true, width: w, height: h, dhash });

  function searchDeps(byQuery: Record<string, ImageCandidate[]>, library: string[] = []) {
    const calls: string[] = [];
    return {
      calls,
      deps: {
        processor: deps.processor,
        libraryHashes: async () => library,
        search: async (q: string) => {
          calls.push(q);
          return byQuery[q] ?? [];
        },
      },
    };
  }

  it('intersects two keywords first, then each alone', () => {
    expect(queriesFor(['octopus', ' lighthouse '])).toEqual([
      'octopus lighthouse',
      'octopus',
      'lighthouse',
    ]);
    expect(queriesFor(['octopus'])).toEqual(['octopus']);
    expect(queriesFor(['  '])).toEqual([]);
  });

  it('returns at most nine, none already in the library, from one query when that suffices', async () => {
    const results = Array.from({ length: 20 }, (_, i) => candidate(`r${i}`));
    results.forEach((c, i) => fingerprint(c, hashAt(20 + i)));
    const library = [hashAt(20), hashAt(21)];
    const { deps: sd, calls } = searchDeps({ 'octopus lighthouse': results }, library);

    const found = await findCandidates(['octopus', 'lighthouse'], sd);
    expect(found.candidates).toHaveLength(MAX_CANDIDATES);
    expect(found.candidates.map((c) => c.id)).not.toContain('r0');
    expect(found.excludedAsInLibrary).toBe(2);
    expect(found.sufficient).toBe(true);
    expect(calls).toEqual(['octopus lighthouse']);
  });

  it('widens to each keyword when the intersection is too thin, keeping its results first', async () => {
    const inter = [candidate('i0'), candidate('i1')];
    const octo = Array.from({ length: 5 }, (_, i) => candidate(`o${i}`));
    [...inter, ...octo].forEach((c, i) => fingerprint(c, hashAt(40 + i)));
    const { deps: sd, calls } = searchDeps({
      'octopus lighthouse': inter,
      octopus: [inter[0] as ImageCandidate, ...octo], // repeats an id across queries
    });

    const found = await findCandidates(['octopus', 'lighthouse'], sd);
    expect(found.candidates.map((c) => c.id)).toEqual(['i0', 'i1', 'o0', 'o1', 'o2', 'o3', 'o4']);
    expect(found.sufficient).toBe(true);
    expect(calls).toEqual(['octopus lighthouse', 'octopus']);
  });

  it('drops candidates that fail to load or fall below the quality bar', async () => {
    const good = candidate('good');
    const tiny = candidate('tiny', { width: 120, height: 90 });
    const broken = candidate('broken');
    fingerprint(good, hashAt(50));
    fingerprint(tiny, hashAt(51), 120, 90);
    const { deps: sd } = searchDeps({ octopus: [good, tiny, broken] });

    const found = await findCandidates(['octopus'], sd);
    expect(found.candidates.map((c) => c.id)).toEqual(['good']);
    expect(found.unusable).toBe(2);
    expect(found.sufficient).toBe(false);
  });

  it('keeps what it found when a widening query fails', async () => {
    const inter = [candidate('i0')];
    fingerprint(inter[0] as ImageCandidate, hashAt(55));
    const sd = {
      processor: deps.processor,
      libraryHashes: async () => [],
      search: async (q: string) => {
        if (q === 'octopus lighthouse') return inter;
        throw new Error('503');
      },
    };
    const found = await findCandidates(['octopus', 'lighthouse'], sd);
    expect(found.candidates.map((c) => c.id)).toEqual(['i0']);
  });
});

describe('quality bar (§12.5)', () => {
  it('accepts ordinary photos and rejects slivers, banners and favicons', () => {
    expect(meetsQualityBar(1200, 630)).toBe(true);
    expect(meetsQualityBar(768, 1024)).toBe(true);
    expect(meetsQualityBar(200, 200)).toBe(false);
    expect(meetsQualityBar(1500, 400)).toBe(false);
    expect(meetsQualityBar(400, 1500)).toBe(false);
  });
});
