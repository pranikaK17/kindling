import { z } from 'zod';
import { type RateLimiter, clientIp, createRateLimiter } from './_lib/ratelimit';
import { BlockedRequestError, type GetOptions, type SafeResponse, safeGet } from './_lib/ssrf';

/**
 * GET /api/image?url=... — the image proxy.
 *
 * §9.3 requires proxying rather than hotlinking, for two distinct reasons:
 *
 *  - **Privacy.** A hotlinked `<img>` sends the user's IP, User-Agent and a
 *    Referer to every host they ever saved from. For a tool whose premise is
 *    that nothing leaves the device, silently leaking a browsing trail to
 *    ytimg, LinkedIn's CDN and a hundred blogs would contradict the product's
 *    central guarantee.
 *  - **Offline.** Third-party responses are opaque to a service worker unless
 *    the host sends permissive CORS headers, and most do not. Same-origin
 *    responses can be cached and replayed, which is what makes the library
 *    work on a plane. Same-origin is also what lets the image worker read the
 *    pixels at all: a cross-origin bitmap cannot be hashed.
 *
 * The service worker caches this route cache-first with an LRU ceiling, so in
 * steady state each image is fetched exactly once per device.
 */

export const config = {
  runtime: 'nodejs',
  maxDuration: 15,
};

const Query = z.object({
  url: z.string().min(1).max(2048),
});

/** Raster formats only. No SVG — see the note below. */
const ALLOWED_CONTENT_TYPES = [
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/avif',
  'image/gif',
] as const;

/** Generous enough for a 1600px source, far below the function's memory. */
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;

/**
 * What a browser sends for an image, not the allowlist. Openverse's thumbnail
 * endpoint content-negotiates, and answers an explicit list with no wildcard type
 * with 406 and a JSON body — which blanked every picker tile. The
 * content-type allowlist is the gate; Accept is only a preference.
 */
export const IMAGE_ACCEPT = 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8';

export interface ImageDeps {
  get: (url: string, opts: GetOptions) => Promise<SafeResponse>;
  limiter: RateLimiter;
}

export function createImageHandler({ get, limiter }: ImageDeps) {
  return async function handler(request: Request): Promise<Response> {
    if (request.method !== 'GET') {
      return new Response('Method not allowed', { status: 405, headers: { Allow: 'GET' } });
    }

    const parsed = Query.safeParse(Object.fromEntries(new URL(request.url).searchParams.entries()));
    if (!parsed.success) {
      return new Response('A `url` query parameter is required.', { status: 400 });
    }

    const limit = await limiter.check(`img:${clientIp(request.headers)}`);
    if (!limit.allowed) {
      return new Response('Too many requests.', {
        status: 429,
        headers: {
          'Retry-After': String(Math.max(1, Math.ceil((limit.resetAt - Date.now()) / 1000))),
        },
      });
    }

    try {
      const response = await get(parsed.data.url, {
        accept: IMAGE_ACCEPT,
        allowedContentTypes: ALLOWED_CONTENT_TYPES,
        maxBytes: MAX_IMAGE_BYTES,
      });

      // An upstream error body is not an image. Served as a 200 with the
      // immutable header below, YouTube's 404 placeholder for a missing
      // `maxresdefault` would be pinned into every cache between here and the
      // device — and the 404 that ladder rung 2 needs, to step down to the
      // next thumbnail, would never reach the client.
      if (response.status < 200 || response.status >= 300) {
        return new Response('Upstream image unavailable.', {
          status: response.status === 404 || response.status === 410 ? 404 : 502,
          headers: { 'Cache-Control': 'no-store' },
        });
      }

      if (response.truncated) {
        // A partial image decodes to a torn picture, and F-5 makes a broken
        // visual a P0 bug. Better to fail the rung and let the ladder fall
        // through to a quote card.
        return new Response('Image too large.', { status: 413 });
      }

      return new Response(new Uint8Array(response.bytes), {
        status: 200,
        headers: {
          'Content-Type': response.contentType,
          'Content-Length': String(response.bytes.byteLength),
          // Immutable: the key is the source URL, so the bytes never change
          // under it. This is what lets the SW serve it cache-first forever.
          'Cache-Control': 'public, max-age=31536000, s-maxage=31536000, immutable',
          // Defence in depth. These bytes are third-party and reach the page as
          // an <img>, so pin the type and forbid any active interpretation.
          'X-Content-Type-Options': 'nosniff',
          'Content-Security-Policy': "default-src 'none'; sandbox",
          'Cross-Origin-Resource-Policy': 'same-origin',
        },
      });
    } catch (error) {
      if (error instanceof BlockedRequestError) {
        console.warn('[image] blocked:', error.reason);
        return new Response(error.publicMessage, { status: 400 });
      }
      console.error('[image] unexpected:', error);
      return new Response('Could not fetch that image.', { status: 502 });
    }
  };
}

/**
 * Per IP, per minute. Sized to one picker session rather than to the scraper's
 * 20: up to three searches of 20 thumbnails fingerprinted (60), nine tiles
 * rendered if the service worker is not yet controlling (9), and the pick
 * itself with its thumbnail fallback (2) — about 70, doubled for enrichment
 * jobs running alongside. At 20, the working limiter throttled the app's own
 * first search.
 */
export const IMAGE_PROXY_MAX_PER_WINDOW = 150;

// One limiter per instance, not per request: a limiter constructed inside the
// handler starts every request with an empty counter and so never limits.
export default createImageHandler({
  get: safeGet,
  limiter: createRateLimiter(process.env, IMAGE_PROXY_MAX_PER_WINDOW),
});

/**
 * Why SVG is not in the allowlist.
 *
 * SVG is a document format, not an image format: it can carry <script>, embed
 * external references, and run on load. Proxying it makes it same-origin, which
 * is precisely what would turn a hostile SVG into stored XSS against the app's
 * own origin — and that origin holds the entire library in IndexedDB. Excluding
 * it costs a rung falling through to a quote card; including it would be the
 * single worst decision available in this codebase.
 */
