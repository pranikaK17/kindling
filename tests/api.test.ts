import { describe, expect, it } from 'vitest';
import { ImageSearchResponse, normaliseQuery } from '../api/_lib/imagesearch';
import { openverse } from '../api/_lib/openverse';
import {
  MAX_PER_WINDOW,
  MemoryRateLimiter,
  type RateLimiter,
  createRateLimiter,
} from '../api/_lib/ratelimit';
import { type GetOptions, LIMITS, type SafeResponse } from '../api/_lib/ssrf';
import { createImageHandler } from '../api/image';
import { createImagesHandler } from '../api/images';
import { createMetadataHandler } from '../api/metadata';

/**
 * Route handlers with the network replaced. The SSRF guard itself is covered by
 * ssrf.test.ts and the loopback integration suite; these tests are about what
 * the handlers do with an upstream's answer.
 */

type Get = (url: string, opts: GetOptions) => Promise<SafeResponse>;

const upstream = (over: Partial<SafeResponse> & { body?: string | Buffer }): Get => {
  const { body = '', ...rest } = over;
  return async (url) => ({
    url,
    status: 200,
    contentType: 'application/json',
    truncated: false,
    bytes: Buffer.isBuffer(body) ? body : Buffer.from(body),
    ...rest,
  });
};

const openLimiter: RateLimiter = {
  check: async () => ({ allowed: true, remaining: 99, resetAt: Date.now() + 60_000 }),
};

const get = (path: string, ip = '203.0.113.9') =>
  new Request(`https://kindling.test${path}`, { headers: { 'x-real-ip': ip } });

/** Shape copied from a live Openverse response, 2026-09-11. */
const openverseResult = (over: Record<string, unknown> = {}) => ({
  id: '15079d07-097c-43da-b67f-608911a4ee69',
  title: 'Cape Meares Lighthouse, Oregon',
  foreign_landing_url: 'https://www.flickr.com/photos/9502513@N02/4345532450',
  url: 'https://live.staticflickr.com/2727/4345532450_014f364052_b.jpg',
  creator: 'Michael & Sherry Martin',
  license: 'by-nc-nd',
  license_version: '2.0',
  license_url: 'https://creativecommons.org/licenses/by-nc-nd/2.0/',
  provider: 'flickr',
  filetype: null,
  attribution:
    '"Cape Meares Lighthouse, Oregon" by Michael & Sherry Martin is licensed under CC BY-NC-ND 2.0.',
  mature: false,
  height: 876,
  width: 1024,
  thumbnail: 'https://api.openverse.org/v1/images/15079d07-097c-43da-b67f-608911a4ee69/thumb/',
  ...over,
});

describe('keyword query normalisation (F-7)', () => {
  it('keeps two keywords as a plain intersection', () => {
    expect(normaliseQuery('  Octopus   Lighthouse ')).toBe('octopus lighthouse');
  });

  it('strips query operators so a keyword cannot become an exclusion', () => {
    expect(normaliseQuery('-cats')).toBe('cats');
    expect(normaliseQuery('c++ "tide pool" | ~2')).toBe('c tide pool 2');
  });

  it('refuses empty and oversized queries', () => {
    expect(normaliseQuery('  +++  ')).toBeNull();
    expect(normaliseQuery('a'.repeat(122))).toBeNull();
  });
});

describe('Openverse provider', () => {
  it('maps a live-shaped result onto the candidate contract', () => {
    const [c] = openverse.parse({ results: [openverseResult()] });
    expect(c).toMatchObject({
      provider: 'openverse',
      width: 1024,
      height: 876,
      license: 'by-nc-nd 2.0',
      creator: 'Michael & Sherry Martin',
    });
    expect(c?.attribution).toContain('CC BY-NC-ND');
  });

  it('drops what the picker could never show or should never show', () => {
    const results = openverse.parse({
      results: [
        openverseResult({ id: 'svg-by-type', filetype: 'svg' }),
        openverseResult({ id: 'svg-by-ext', url: 'https://x.org/a.svg?w=1' }),
        openverseResult({ id: 'script', url: 'javascript:alert(1)' }),
        openverseResult({ id: 'mature', mature: true }),
        { id: 'malformed' },
        openverseResult({ id: 'kept' }),
      ],
    });
    expect(results.map((r) => r.id)).toEqual(['kept']);
  });

  it('tolerates missing dimensions and a missing thumbnail', () => {
    const [c] = openverse.parse({
      results: [openverseResult({ width: null, height: 0, thumbnail: null })],
    });
    expect(c).toMatchObject({ width: null, height: null });
    expect(c?.thumbnail).toBe(c?.url);
  });

  it('never lets a non-http link through as credit', () => {
    const [c] = openverse.parse({
      results: [openverseResult({ foreign_landing_url: 'javascript:alert(1)' })],
    });
    expect(c?.landingUrl).toBeNull();
  });

  it('asks for a page large enough to survive the F-9 guard', () => {
    const url = new URL(openverse.requestUrl('octopus lighthouse'));
    expect(url.hostname).toBe('api.openverse.org');
    expect(url.searchParams.get('q')).toBe('octopus lighthouse');
    expect(Number(url.searchParams.get('page_size'))).toBeGreaterThanOrEqual(9);
  });
});

describe('GET /api/images', () => {
  const body = JSON.stringify({ results: [openverseResult(), openverseResult({ id: 'b' })] });

  it('returns validated candidates', async () => {
    const handler = createImagesHandler({
      provider: openverse,
      get: upstream({ body }),
      limiter: openLimiter,
    });
    const res = await handler(get('/api/images?q=octopus%20lighthouse'));
    expect(res.status).toBe(200);
    const payload = ImageSearchResponse.parse(await res.json());
    expect(payload.query).toBe('octopus lighthouse');
    expect(payload.results).toHaveLength(2);
  });

  it('requires a query', async () => {
    const handler = createImagesHandler({
      provider: openverse,
      get: upstream({ body }),
      limiter: openLimiter,
    });
    expect((await handler(get('/api/images'))).status).toBe(400);
  });

  it('reports Openverse throttling as temporary, with Retry-After', async () => {
    const handler = createImagesHandler({
      provider: openverse,
      get: upstream({ status: 429, body: '{}' }),
      limiter: openLimiter,
    });
    const res = await handler(get('/api/images?q=octopus'));
    expect(res.status).toBe(503);
    expect(res.headers.get('Retry-After')).toBe('60');
  });

  it('fails closed on an upstream error or an unparseable body', async () => {
    for (const up of [upstream({ status: 500, body }), upstream({ body: '<html>' })]) {
      const handler = createImagesHandler({ provider: openverse, get: up, limiter: openLimiter });
      expect((await handler(get('/api/images?q=octopus'))).status).toBe(502);
    }
  });

  it("gives an uncached search longer than the guard's default deadline", async () => {
    let timeoutMs: number | undefined;
    const handler = createImagesHandler({
      provider: openverse,
      get: async (url, opts) => {
        timeoutMs = opts.timeoutMs;
        return upstream({ body })(url, opts);
      },
      limiter: openLimiter,
    });
    await handler(get('/api/images?q=octopus'));
    expect(timeoutMs).toBeGreaterThan(LIMITS.totalTimeoutMs);
  });
});

describe('GET /api/image — upstream status', () => {
  it('does not serve an upstream 404 body as a cacheable image', async () => {
    const handler = createImageHandler({
      get: upstream({ status: 404, contentType: 'image/jpeg', body: Buffer.from([0xff, 0xd8]) }),
      limiter: openLimiter,
    });
    const res = await handler(
      get(`/api/image?url=${encodeURIComponent('https://i.ytimg.com/vi/x/maxresdefault.jpg')}`),
    );
    expect(res.status).toBe(404);
    expect(res.headers.get('Cache-Control')).toBe('no-store');
  });

  it('serves a real image immutably', async () => {
    const handler = createImageHandler({
      get: upstream({ contentType: 'image/jpeg', body: Buffer.from([0xff, 0xd8, 0xff]) }),
      limiter: openLimiter,
    });
    const res = await handler(get('/api/image?url=https%3A%2F%2Fexample.com%2Fa.jpg'));
    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toContain('immutable');
  });

  it('actually rate-limits with the in-memory limiter once it outlives a request', async () => {
    // Phase 1 built the limiter inside the handler, so each request got a
    // fresh counter and this loop would never see a 429.
    const handler = createImageHandler({
      get: upstream({ contentType: 'image/jpeg', body: Buffer.from([0xff]) }),
      limiter: new MemoryRateLimiter(),
    });
    const statuses: number[] = [];
    for (let i = 0; i <= MAX_PER_WINDOW; i += 1) {
      statuses.push(
        (await handler(get('/api/image?url=https%3A%2F%2Fexample.com%2Fa.jpg'))).status,
      );
    }
    expect(statuses.slice(0, MAX_PER_WINDOW).every((s) => s === 200)).toBe(true);
    expect(statuses[MAX_PER_WINDOW]).toBe(429);
  });

  it('asks upstream with a browser-style Accept, not the allowlist', async () => {
    // Openverse's /thumb/ answers "image/jpeg,image/png,…" (no */*) with a 406
    // JSON body. Found by the end-to-end run: every picker tile was blank.
    let accept = '';
    const handler = createImageHandler({
      get: async (url, opts) => {
        accept = opts.accept;
        return upstream({ contentType: 'image/webp', body: Buffer.from([1]) })(url, opts);
      },
      limiter: openLimiter,
    });
    await handler(
      get('/api/image?url=https%3A%2F%2Fapi.openverse.org%2Fv1%2Fimages%2Fx%2Fthumb%2F'),
    );
    expect(accept).toContain('*/*');
  });
});

describe('GET /api/metadata — upstream status', () => {
  it("refuses to scrape an error page's head", async () => {
    const handler = createMetadataHandler({
      get: upstream({
        status: 404,
        contentType: 'text/html',
        body: '<head><meta property="og:image" content="https://site/default.png"></head>',
      }),
      limiter: openLimiter,
    });
    const res = await handler(get('/api/metadata?url=https%3A%2F%2Fexample.com%2Fgone'));
    expect(res.status).toBe(502);
  });
});

describe('rate limiter configuration', () => {
  it('honours a per-route ceiling, so the proxy and the scraper can differ', async () => {
    const limiter = createRateLimiter({}, 3);
    const allowed: boolean[] = [];
    for (let i = 0; i < 4; i += 1) allowed.push((await limiter.check('203.0.113.9')).allowed);
    expect(allowed).toEqual([true, true, true, false]);
  });
});
