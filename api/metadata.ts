import { z } from 'zod';
import { extractMetadata } from './_lib/ogparse';
import { type RateLimiter, clientIp, createRateLimiter } from './_lib/ratelimit';
import { BlockedRequestError, type GetOptions, type SafeResponse, safeGet } from './_lib/ssrf';

/**
 * GET /api/metadata?url=... — F-4 metadata enrichment.
 *
 * One of only two server routes in the product. It exists for three reasons
 * the client cannot satisfy on its own: CORS makes cross-origin scraping
 * impossible from the browser, the response must be sanitised before it is
 * trusted, and the user's IP should not be exposed to every site they save.
 *
 * It holds no user data, which §8 makes an architectural guarantee rather than
 * a policy — nothing here reads or writes storage of any kind.
 */

export const config = {
  // Node, not Edge: the SSRF guard needs DNS resolution and a custom socket
  // `lookup` hook, neither of which exists in the Edge runtime.
  runtime: 'nodejs',
  maxDuration: 10,
};

const Query = z.object({
  url: z.string().min(1).max(2048),
});

const ALLOWED_CONTENT_TYPES = ['text/html', 'application/xhtml+xml'] as const;

const json = (body: unknown, status: number, headers: Record<string, string> = {}): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', ...headers },
  });

export interface MetadataDeps {
  get: (url: string, opts: GetOptions) => Promise<SafeResponse>;
  limiter: RateLimiter;
}

export function createMetadataHandler({ get, limiter }: MetadataDeps) {
  return async function handler(request: Request): Promise<Response> {
    if (request.method !== 'GET') {
      return json({ error: 'Method not allowed' }, 405, { Allow: 'GET' });
    }

    const parsed = Query.safeParse(Object.fromEntries(new URL(request.url).searchParams.entries()));
    if (!parsed.success) return json({ error: 'A `url` query parameter is required.' }, 400);

    const limit = await limiter.check(clientIp(request.headers));
    if (!limit.allowed) {
      return json({ error: 'Too many requests. Try again shortly.' }, 429, {
        'Retry-After': String(Math.max(1, Math.ceil((limit.resetAt - Date.now()) / 1000))),
      });
    }

    try {
      const response = await get(parsed.data.url, {
        accept: 'text/html,application/xhtml+xml',
        allowedContentTypes: ALLOWED_CONTENT_TYPES,
        // Everything we need is in the head, so stop as soon as it closes rather
        // than streaming a multi-megabyte article body we will discard.
        stopAt: '</head>',
      });

      // An error page's <head> describes the error page. Its og:image is
      // usually the site-wide default, which would become this card's visual.
      if (response.status < 200 || response.status >= 300) {
        return json({ error: 'That page returned an error.' }, 502, {
          'Cache-Control': 'no-store',
        });
      }

      const metadata = extractMetadata(response.bytes.toString('utf8'), response.url);

      return json(metadata, 200, {
        // The scrape cache is shared and keyed on the URL. Public because the
        // response contains nothing user-specific — that is the whole design.
        'Cache-Control': 'public, s-maxage=86400, stale-while-revalidate=604800',
        'X-RateLimit-Remaining': String(limit.remaining),
      });
    } catch (error) {
      if (error instanceof BlockedRequestError) {
        // Log the real reason; return only the sanitised message. The difference
        // between "connection refused" and "timed out" on an internal host is a
        // port-scanning oracle, and a blind SSRF is still an SSRF.
        console.warn('[metadata] blocked:', error.reason);
        return json({ error: error.publicMessage }, 400);
      }

      console.error('[metadata] unexpected:', error);
      return json({ error: 'Could not read that page.' }, 502);
    }
  };
}

// One limiter per instance, not per request — see api/image.ts.
export default createMetadataHandler({ get: safeGet, limiter: createRateLimiter(process.env) });
