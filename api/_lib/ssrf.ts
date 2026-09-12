import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import type { LookupFunction } from 'node:net';
import type { Readable } from 'node:stream';
import { classifyIp } from './ip';

/**
 * SSRF-guarded outbound fetch (§9.3).
 *
 * The controls the PRD requires, and where each one lives:
 *
 *   allowlist http/https .................. validateUrl
 *   reject private/link-local/loopback .... guardedLookup  ← at connect time
 *   cap redirects ......................... safeGet, re-validating each hop
 *   cap response size ..................... readCapped
 *   enforce a timeout ..................... safeGet, one deadline for all hops
 *   strip credentials ..................... validateUrl
 */

export const LIMITS = {
  maxRedirects: 3,
  /** Enough for any plausible <head>; we also stop early once it closes. */
  maxBytes: 512 * 1024,
  /** Total budget across every redirect hop, not per-request. */
  totalTimeoutMs: 6_000,
  perSocketTimeoutMs: 4_000,
} as const;

export class BlockedRequestError extends Error {
  constructor(
    readonly reason: string,
    /** Safe to show a user; never contains resolved addresses. */
    readonly publicMessage = 'That URL could not be fetched.',
  ) {
    super(reason);
    this.name = 'BlockedRequestError';
  }
}

/** Only the two ports a normal web page is served from. */
const ALLOWED_PORTS = new Set(['', '80', '443']);

/**
 * Static checks on the URL itself. Everything here is cheap and happens before
 * any DNS or network activity.
 */
export function validateUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new BlockedRequestError('unparseable URL', 'That does not look like a URL.');
  }

  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new BlockedRequestError(
      `scheme not allowed: ${url.protocol}`,
      'Only http and https links can be fetched.',
    );
  }

  // Credentials in a fetched URL are only ever an attempt to authenticate to
  // something internal, and they must not end up in logs either.
  if (url.username !== '' || url.password !== '') {
    throw new BlockedRequestError('credentials in URL');
  }

  if (!ALLOWED_PORTS.has(url.port)) {
    throw new BlockedRequestError(`port not allowed: ${url.port}`);
  }

  if (url.hostname.length === 0 || url.hostname.length > 253) {
    throw new BlockedRequestError('invalid hostname length');
  }

  // A bare IP literal can be judged immediately, with no resolver involved.
  const literal = url.hostname.replace(/^\[|\]$/g, '');
  if (/^[\d.]+$/.test(literal) || literal.includes(':')) {
    const verdict = classifyIp(literal);
    if (!verdict.allowed) {
      // The address belongs in `reason` (server logs only) — without it, a
      // blocked-request log line cannot tell you *what* was blocked. It must
      // never reach publicMessage; see the BlockedRequestError contract.
      throw new BlockedRequestError(`blocked IP literal ${literal}: ${verdict.reason}`);
    }
  }

  // `.localhost` is guaranteed loopback by RFC 6761 and may never reach DNS.
  if (/(?:^|\.)localhost$/i.test(url.hostname)) {
    throw new BlockedRequestError('localhost hostname');
  }

  return url;
}

/**
 * The control that actually stops SSRF.
 *
 * Validating a hostname and *then* connecting by hostname is a time-of-check /
 * time-of-use bug: the connection re-resolves, so an attacker's DNS can answer
 * with a public address for our check and a private one for the connect. This
 * is DNS rebinding, and it defeats every guard that validates up front.
 *
 * Passing a custom `lookup` closes the window, because the socket connects to
 * exactly the address this function hands back — there is no second resolution.
 */
const guardedLookup: LookupFunction = (hostname, options, callback) => {
  dns.lookup(hostname, { ...options, all: true, verbatim: true }, (err, addresses) => {
    if (err) {
      callback(err, '', 0);
      return;
    }

    const safe = addresses.filter((a) => classifyIp(a.address).allowed);
    if (safe.length === 0) {
      const why = addresses.map((a) => classifyIp(a.address).reason).join(', ');
      callback(new BlockedRequestError(`all addresses blocked for ${hostname}: ${why}`), '', 0);
      return;
    }

    if (options.all === true) {
      // Cast: Node's LookupFunction overloads do not narrow on options.all.
      (callback as unknown as (e: null, a: typeof safe) => void)(null, safe);
      return;
    }

    const first = safe[0];
    if (!first) {
      callback(new BlockedRequestError(`no usable address for ${hostname}`), '', 0);
      return;
    }
    callback(null, first.address, first.family);
  });
};

export interface SafeResponse {
  url: string;
  status: number;
  contentType: string;
  /** Raw bytes. Callers that want HTML do `.toString('utf8')` themselves, so
   *  the image proxy can reuse this whole path without a lossy decode. */
  bytes: Buffer;
  truncated: boolean;
}

export interface GetOptions {
  accept: string;
  allowedContentTypes: readonly string[];
  maxBytes?: number;
  /** Stop reading as soon as this appears — used to bail after </head>. */
  stopAt?: string;
  /**
   * Replaces both the total deadline and the per-socket timeout. For a known
   * slow upstream only: an uncached Openverse search takes 7–9s to answer.
   */
  timeoutMs?: number;
}

/**
 * Single hop. Redirects are *not* followed by Node here; `safeGet` follows them
 * itself so every hop passes back through `validateUrl`. An automatic follower
 * would happily redirect to `http://169.254.169.254/`, which is the single most
 * common way a guarded fetcher gets bypassed.
 */
function hop(
  url: URL,
  deadline: number,
  opts: GetOptions,
): Promise<{ kind: 'response'; response: SafeResponse } | { kind: 'redirect'; location: string }> {
  return new Promise((resolve, reject) => {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      reject(new BlockedRequestError('deadline exceeded', 'That site took too long to respond.'));
      return;
    }

    const transport = url.protocol === 'https:' ? https : http;
    const request = transport.request(
      url,
      {
        method: 'GET',
        lookup: guardedLookup,
        timeout: Math.min(opts.timeoutMs ?? LIMITS.perSocketTimeoutMs, remaining),
        headers: {
          Accept: opts.accept,
          // Identify honestly. A spoofed browser UA to bypass bot protection
          // is not a fight a personal bookmarking tool should pick.
          'User-Agent': 'Kindling/0.1 (+https://github.com/kindling; personal bookmark tool)',
          'Accept-Encoding': 'identity',
        },
      },
      (res) => {
        const status = res.statusCode ?? 0;
        const location = res.headers.location;

        if (status >= 300 && status < 400 && location) {
          res.destroy();
          resolve({ kind: 'redirect', location });
          return;
        }

        const contentType = (res.headers['content-type'] ?? '').split(';')[0]?.trim() ?? '';
        if (!opts.allowedContentTypes.includes(contentType)) {
          res.destroy();
          reject(
            new BlockedRequestError(
              `content-type not allowed: ${contentType}`,
              'That link is not a readable page.',
            ),
          );
          return;
        }

        // Refuse on the declared length before reading a single byte, when the
        // server is honest enough to declare one.
        const declared = Number(res.headers['content-length'] ?? 0);
        const cap = opts.maxBytes ?? LIMITS.maxBytes;
        if (declared > cap) {
          res.destroy();
          reject(new BlockedRequestError(`content-length ${declared} over cap`));
          return;
        }

        readCapped(res, cap, opts.stopAt)
          .then(({ bytes, truncated }) =>
            resolve({
              kind: 'response',
              response: { url: url.toString(), status, contentType, bytes, truncated },
            }),
          )
          .catch(reject);
      },
    );

    const timer = setTimeout(() => {
      request.destroy(new BlockedRequestError('timeout', 'That site took too long to respond.'));
    }, remaining);

    request.on('timeout', () => request.destroy(new BlockedRequestError('socket timeout')));
    request.on('error', (err) => {
      clearTimeout(timer);
      // Never surface the underlying error text: ECONNREFUSED versus ETIMEDOUT
      // on an internal host is a port-scanning oracle even when the fetch fails.
      reject(
        err instanceof BlockedRequestError
          ? err
          : new BlockedRequestError(`transport error: ${err.message}`),
      );
    });
    request.on('close', () => clearTimeout(timer));
    request.end();
  });
}

/** Read at most `cap` bytes, stopping early at `stopAt` if it appears. */
function readCapped(
  stream: Readable,
  cap: number,
  stopAt?: string,
): Promise<{ bytes: Buffer; truncated: boolean }> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let truncated = false;

    let settled = false;
    const finish = (): void => {
      if (settled) return; // 'end' can still fire after an early destroy()
      settled = true;
      resolve({ bytes: Buffer.concat(chunks), truncated });
    };

    stream.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total > cap) {
        // Keep the prefix up to the cap — a truncated <head> is still useful.
        chunks.push(chunk.subarray(0, Math.max(0, chunk.length - (total - cap))));
        truncated = true;
        stream.destroy();
        finish();
        return;
      }
      chunks.push(chunk);

      if (stopAt !== undefined) {
        // Only scan the tail plus an overlap, so this stays linear overall.
        const tail = Buffer.concat(chunks.slice(-2)).toString('utf8');
        if (tail.includes(stopAt)) {
          stream.destroy();
          finish();
        }
      }
    });

    stream.on('end', finish);
    stream.on('error', reject);
  });
}

/**
 * Fetch a URL with every §9.3 control applied, following redirects manually so
 * each hop is re-validated from scratch.
 */
export async function safeGet(raw: string, opts: GetOptions): Promise<SafeResponse> {
  const deadline = Date.now() + (opts.timeoutMs ?? LIMITS.totalTimeoutMs);
  let url = validateUrl(raw);
  const seen = new Set<string>([url.toString()]);

  for (let redirects = 0; redirects <= LIMITS.maxRedirects; redirects += 1) {
    const result = await hop(url, deadline, opts);
    if (result.kind === 'response') return result.response;

    // Resolve relative Locations against the hop we were actually on.
    const next = validateUrl(new URL(result.location, url).toString());
    if (seen.has(next.toString())) {
      throw new BlockedRequestError('redirect loop', 'That link redirects in a loop.');
    }
    seen.add(next.toString());
    url = next;
  }

  throw new BlockedRequestError(
    `exceeded ${LIMITS.maxRedirects} redirects`,
    'That link redirects too many times.',
  );
}
