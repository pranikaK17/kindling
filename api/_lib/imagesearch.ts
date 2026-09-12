import { z } from 'zod';

/**
 * Keyword image search (§6.3): the provider seam and the wire contract.
 *
 * The contract is shared by both sides of the boundary. The route parses what
 * the provider returned, and the client parses the route's response again —
 * the service worker replays cached copies, and a cached body is still an
 * untrusted boundary. Nothing here touches Node or the DOM, so both sides can
 * import it (the api project compiles it with no DOM lib).
 */

/**
 * Control characters have no business in a title or a query and can corrupt
 * log output, so matching them is the whole point of this pattern.
 */
// biome-ignore lint/suspicious/noControlCharactersInRegex: stripping them is the intent
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/g;

const isHttp = (value: string): boolean => {
  try {
    const { protocol } = new URL(value);
    return protocol === 'http:' || protocol === 'https:';
  } catch {
    return false;
  }
};

/**
 * `z.string().url()` accepts `javascript:` and `data:`. These URLs reach
 * `<img src>`, the image proxy, and — for the licence credit — links.
 */
export const HttpUrl = z.string().max(2048).url().refine(isHttp, 'must be http(s)');

export const ImageCandidate = z.object({
  /** Provider-scoped, for dedup across the widened queries. */
  id: z.string().min(1).max(120),
  provider: z.literal('openverse'),
  url: HttpUrl,
  thumbnail: HttpUrl,
  /** The original's size, when the provider reports one. Often absent. */
  width: z.number().int().positive().nullable(),
  height: z.number().int().positive().nullable(),
  title: z.string().max(300).nullable(),
  creator: z.string().max(200).nullable(),
  license: z.string().max(40),
  licenseUrl: HttpUrl.nullable(),
  landingUrl: HttpUrl.nullable(),
  attribution: z.string().max(1000).nullable(),
});
export type ImageCandidate = z.infer<typeof ImageCandidate>;

export const ImageSearchResponse = z.object({
  query: z.string(),
  results: z.array(ImageCandidate),
});
export type ImageSearchResponse = z.infer<typeof ImageSearchResponse>;

/** §6.3: Openverse for v1, with Unsplash and Pexels slotting in behind this for v2. */
export interface ImageSearchProvider {
  readonly name: ImageCandidate['provider'];
  /** The upstream URL for a query; the route fetches it through the SSRF guard. */
  requestUrl(query: string): string;
  /** Raw JSON in, validated candidates out. Drops items it cannot trust. */
  parse(body: unknown): ImageCandidate[];
}

/**
 * Operators in Openverse's query syntax (Elasticsearch simple_query_string:
 * `+` `|` `-` quotes, `*` prefix, parentheses, `~` fuzziness).
 *
 * Keywords are associations, not queries. Left in, a keyword like "-cats"
 * silently becomes an exclusion and "c++" a malformed query; stripped, two
 * keywords remain the plain intersection F-7 asks for.
 */
const QUERY_OPERATORS = /[+|"*()~\\-]/g;

/** Two keywords of up to 60 characters each, plus a separator. */
export const MAX_QUERY_LENGTH = 121;

export function normaliseQuery(raw: string): string | null {
  const query = raw
    .replace(CONTROL_CHARS, ' ')
    .replace(QUERY_OPERATORS, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
  return query.length === 0 || query.length > MAX_QUERY_LENGTH ? null : query;
}

/** Trim, strip control characters, cap; empty becomes null. */
export function cleanText(value: string | null | undefined, max: number): string | null {
  if (!value) return null;
  const text = value.replace(CONTROL_CHARS, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
  return text.length > 0 ? text : null;
}

export const httpOrNull = (value: string | null | undefined): string | null =>
  value && HttpUrl.safeParse(value).success ? value : null;
