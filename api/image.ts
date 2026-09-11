import { z } from 'zod';
import { clientIp, createRateLimiter } from './_lib/ratelimit';
import { BlockedRequestError, safeGet } from './_lib/ssrf';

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
 *    work on a plane.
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

export default async function handler(request: Request): Promise<Response> {
  if (request.method !== 'GET') {
    return new Response('Method not allowed', { status: 405, headers: { Allow: 'GET' } });
  }

  const parsed = Query.safeParse(Object.fromEntries(new URL(request.url).searchParams.entries()));
  if (!parsed.success) return new Response('A `url` query parameter is required.', { status: 400 });

  const limiter = createRateLimiter(process.env);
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
    const response = await safeGet(parsed.data.url, {
      accept: ALLOWED_CONTENT_TYPES.join(','),
      allowedContentTypes: ALLOWED_CONTENT_TYPES,
      maxBytes: MAX_IMAGE_BYTES,
    });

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
}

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
