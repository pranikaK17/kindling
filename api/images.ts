import { type ImageSearchProvider, ImageSearchResponse, normaliseQuery } from './_lib/imagesearch';
import { openverse } from './_lib/openverse';
import { type RateLimiter, clientIp, createRateLimiter } from './_lib/ratelimit';
import { BlockedRequestError, type GetOptions, type SafeResponse, safeGet } from './_lib/ssrf';

/**
 * GET /api/images?q=... — keyword image search (§6.3, F-7).
 *
 * The second of the two server routes §8 allows. It holds no user data: the
 * query passes through to the provider and the response is not stored here.
 *
 * Why proxy a public, keyless API at all, rather than calling it from the
 * browser? The same reasons as the scraper: the user's IP and keywords should
 * not go to a third party directly (§9.3), and the response must be sanitised
 * before the client trusts it. The fetch reuses the SSRF-guarded client even
 * though the host is fixed — one outbound path to audit, not two.
 */

export const config = {
  runtime: 'nodejs',
  // Above the upstream timeout, so a slow search fails as a clean 502 rather
  // than the platform killing the function mid-request.
  maxDuration: 20,
};

/**
 * Measured 2026-09-11: an uncached Openverse search took 7–9s to first byte; a
 * cached one, 0.1s. The guard's 6s default would fail every query no one had
 * run before — which, for associative keywords, is most of them.
 */
export const SEARCH_TIMEOUT_MS = 15_000;

const json = (body: unknown, status: number, headers: Record<string, string> = {}): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', ...headers },
  });

export interface ImagesDeps {
  provider: ImageSearchProvider;
  get: (url: string, opts: GetOptions) => Promise<SafeResponse>;
  limiter: RateLimiter;
}

export function createImagesHandler({ provider, get, limiter }: ImagesDeps) {
  return async function handler(request: Request): Promise<Response> {
    if (request.method !== 'GET') {
      return json({ error: 'Method not allowed' }, 405, { Allow: 'GET' });
    }

    const query = normaliseQuery(new URL(request.url).searchParams.get('q') ?? '');
    if (!query) return json({ error: 'A `q` of one or two keywords is required.' }, 400);

    const limit = await limiter.check(`search:${clientIp(request.headers)}`);
    if (!limit.allowed) {
      return json({ error: 'Too many searches. Try again shortly.' }, 429, {
        'Retry-After': String(Math.max(1, Math.ceil((limit.resetAt - Date.now()) / 1000))),
      });
    }

    try {
      const upstream = await get(provider.requestUrl(query), {
        accept: 'application/json',
        allowedContentTypes: ['application/json'],
        maxBytes: 1024 * 1024,
        timeoutMs: SEARCH_TIMEOUT_MS,
      });

      if (upstream.status === 429) {
        // Openverse's anonymous quota, not ours. Surface it as a temporary
        // outage so the picker says "try again", not "you did something wrong".
        return json({ error: 'Image search is busy. Try again in a minute.' }, 503, {
          'Retry-After': '60',
        });
      }
      if (upstream.status < 200 || upstream.status >= 300 || upstream.truncated) {
        console.warn('[images] upstream status', upstream.status, 'truncated', upstream.truncated);
        return json({ error: 'Image search is unavailable.' }, 502);
      }

      const body: unknown = JSON.parse(upstream.bytes.toString('utf8'));
      const payload = ImageSearchResponse.parse({ query, results: provider.parse(body) });

      return json(payload, 200, {
        'Cache-Control': 'public, s-maxage=3600, stale-while-revalidate=86400',
        'X-RateLimit-Remaining': String(limit.remaining),
      });
    } catch (error) {
      if (error instanceof BlockedRequestError) {
        // The host is fixed, so a block here is a misconfiguration, not an attack.
        console.error('[images] blocked:', error.reason);
      } else {
        console.error('[images] unexpected:', error);
      }
      return json({ error: 'Image search is unavailable.' }, 502);
    }
  };
}

// One limiter per instance. Constructing it per request — as Phase 1's
// handlers did — gives the in-memory fallback a fresh counter every call.
export default createImagesHandler({
  provider: openverse,
  get: safeGet,
  limiter: createRateLimiter(process.env),
});
