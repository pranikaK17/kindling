/**
 * Per-IP rate limiting (§9.3).
 *
 * The PRD specifies Upstash Redis, which is the right answer in production:
 * serverless functions are horizontally scaled, so an in-process counter limits
 * each instance independently and therefore limits nothing in aggregate.
 *
 * The interface exists so local development and tests need no Redis, and so the
 * failure mode is a deliberate choice rather than an accident — see `failOpen`.
 */

export interface RateLimitResult {
  allowed: boolean;
  remaining: number;
  resetAt: number;
}

export interface RateLimiter {
  check(key: string): Promise<RateLimitResult>;
}

export const WINDOW_MS = 60_000;
export const MAX_PER_WINDOW = 20;

/** Fixed window, in process. Correct for one instance; used in dev and tests. */
export class MemoryRateLimiter implements RateLimiter {
  private readonly hits = new Map<string, { count: number; resetAt: number }>();

  constructor(
    private readonly max = MAX_PER_WINDOW,
    private readonly windowMs = WINDOW_MS,
  ) {}

  async check(key: string): Promise<RateLimitResult> {
    const now = Date.now();
    const entry = this.hits.get(key);

    if (!entry || entry.resetAt <= now) {
      const resetAt = now + this.windowMs;
      this.hits.set(key, { count: 1, resetAt });
      this.sweep(now);
      return { allowed: true, remaining: this.max - 1, resetAt };
    }

    entry.count += 1;
    return {
      allowed: entry.count <= this.max,
      remaining: Math.max(0, this.max - entry.count),
      resetAt: entry.resetAt,
    };
  }

  /** Bound memory: a serverless instance can be reused for a long time. */
  private sweep(now: number): void {
    if (this.hits.size < 1000) return;
    for (const [k, v] of this.hits) if (v.resetAt <= now) this.hits.delete(k);
  }
}

/**
 * Upstash via its REST API — no client library, so this adds nothing to the
 * function's cold start. INCR-then-PEXPIRE in a pipeline is the standard fixed
 * window; it can over-admit slightly at a window boundary, which is acceptable
 * for abuse prevention and much cheaper than a sliding log.
 */
export class UpstashRateLimiter implements RateLimiter {
  constructor(
    private readonly url: string,
    private readonly token: string,
    private readonly max = MAX_PER_WINDOW,
    private readonly windowMs = WINDOW_MS,
  ) {}

  async check(key: string): Promise<RateLimitResult> {
    const window = Math.floor(Date.now() / this.windowMs);
    const redisKey = `rl:${key}:${window}`;
    const resetAt = (window + 1) * this.windowMs;

    try {
      const res = await fetch(`${this.url}/pipeline`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${this.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify([
          ['INCR', redisKey],
          ['PEXPIRE', redisKey, String(this.windowMs)],
        ]),
        signal: AbortSignal.timeout(1500),
      });

      if (!res.ok) return this.failOpen(resetAt);

      const body = (await res.json()) as Array<{ result?: number }>;
      const count = body[0]?.result ?? 0;
      return { allowed: count <= this.max, remaining: Math.max(0, this.max - count), resetAt };
    } catch {
      return this.failOpen(resetAt);
    }
  }

  /**
   * Fail *open* when Redis is unreachable.
   *
   * A deliberate choice, and defensible only because of what this limiter
   * protects: abuse prevention for a personal tool's scraper, not an
   * authentication or authorisation control. Failing closed would mean a Redis
   * blip makes the user unable to save anything, which is worse than briefly
   * unmetered scraping. The SSRF guard — which *is* a security control — is
   * entirely independent of this and always applies.
   */
  private failOpen(resetAt: number): RateLimitResult {
    return { allowed: true, remaining: 0, resetAt };
  }
}

/**
 * `max` is per route, because the routes are not alike: one scrape is one
 * request, but one picker session proxies twenty-odd thumbnails through
 * /api/image. A single shared ceiling either throttles the picker or leaves
 * the scraper effectively unlimited.
 */
export function createRateLimiter(
  env: Record<string, string | undefined>,
  max = MAX_PER_WINDOW,
  windowMs = WINDOW_MS,
): RateLimiter {
  const url = env.UPSTASH_REDIS_REST_URL;
  const token = env.UPSTASH_REDIS_REST_TOKEN;
  return url && token
    ? new UpstashRateLimiter(url, token, max, windowMs)
    : new MemoryRateLimiter(max, windowMs);
}

/**
 * Client IP from the proxy chain.
 *
 * The *leftmost* x-forwarded-for entry is client-supplied and trivially
 * spoofed, so keying a limiter on it means no limit at all. On Vercel
 * `x-real-ip` is set by the platform and is preferred; the XFF fallback takes
 * the last hop, which is the one closest to our own infrastructure.
 */
export function clientIp(headers: Headers): string {
  const real = headers.get('x-real-ip');
  if (real) return real.trim();

  const forwarded = headers.get('x-forwarded-for');
  if (forwarded) {
    const parts = forwarded
      .split(',')
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
    const last = parts[parts.length - 1];
    if (last) return last;
  }
  return 'unknown';
}
