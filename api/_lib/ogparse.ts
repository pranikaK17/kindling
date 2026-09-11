import { z } from 'zod';

/**
 * Open Graph extraction from a bounded HTML head.
 *
 * Deliberately not a full HTML parser. We read `<meta>` and `<title>` out of a
 * capped prefix of the document, which is all §6.2 rung 4 needs, and a real
 * parser would be both a dependency and a much larger surface for malformed
 * input than a bounded tokeniser.
 *
 * Everything extracted here is attacker-controlled and is Zod-parsed on the way
 * out — "parse, don't validate" at the one boundary where it matters most,
 * since these strings end up in IndexedDB and then in the DOM.
 */

const ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  hellip: '…',
  mdash: '—',
  ndash: '–',
  rsquo: '’',
  lsquo: '‘',
  rdquo: '”',
  ldquo: '“',
};

export function decodeEntities(text: string): string {
  return text.replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (whole, body: string) => {
    const key = body.toLowerCase();
    const named = ENTITIES[key];
    if (named !== undefined) return named;

    const numeric = key.startsWith('#x')
      ? Number.parseInt(key.slice(2), 16)
      : key.startsWith('#')
        ? Number.parseInt(key.slice(1), 10)
        : Number.NaN;

    if (!Number.isFinite(numeric) || numeric <= 0 || numeric > 0x10ffff) return whole;
    try {
      return String.fromCodePoint(numeric);
    } catch {
      return whole;
    }
  });
}

/** Parse an HTML tag's attributes into a lowercase-keyed map. */
export function tagAttributes(tag: string): Map<string, string> {
  const attrs = new Map<string, string>();
  // name="v" | name='v' | name=v | name
  const pattern = /([a-z_:][\w:.-]*)\s*(?:=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/gi;

  for (const m of tag.matchAll(pattern)) {
    const key = m[1]?.toLowerCase();
    if (!key) continue;
    const value = m[2] ?? m[3] ?? m[4] ?? '';
    // First occurrence wins, matching how browsers treat duplicate attributes.
    if (!attrs.has(key)) attrs.set(key, decodeEntities(value));
  }
  return attrs;
}

/**
 * Collect every meta tag keyed by its `property` or `name`.
 *
 * Attribute order is not fixed in the wild — `<meta content="x" property="og:title">`
 * is just as common as the other way round — so attributes are parsed into a
 * map rather than matched positionally. That is the bug most hand-rolled OG
 * scrapers actually ship.
 */
export function metaTags(html: string): Map<string, string> {
  const out = new Map<string, string>();

  for (const m of html.matchAll(/<meta\b([^>]*)>/gi)) {
    const body = m[1];
    if (!body) continue;
    const attrs = tagAttributes(body);
    const key = (attrs.get('property') ?? attrs.get('name'))?.toLowerCase();
    const content = attrs.get('content');
    if (key && content !== undefined && content.length > 0 && !out.has(key)) {
      out.set(key, content);
    }
  }
  return out;
}

export function documentTitle(html: string): string | null {
  const m = /<title\b[^>]*>([\s\S]{0,600}?)<\/title>/i.exec(html);
  const raw = m?.[1];
  if (!raw) return null;
  const text = decodeEntities(raw).replace(/\s+/g, ' ').trim();
  return text.length > 0 ? text : null;
}

export function canonicalLink(html: string): string | null {
  for (const m of html.matchAll(/<link\b([^>]*)>/gi)) {
    const body = m[1];
    if (!body) continue;
    const attrs = tagAttributes(body);
    if (attrs.get('rel')?.toLowerCase() === 'canonical') return attrs.get('href') ?? null;
  }
  return null;
}

/**
 * The contract the client receives. Sanitising here rather than client-side is
 * part of why the route exists at all: the browser never sees the raw page.
 */
export const Metadata = z.object({
  url: z.string().url(),
  canonical: z.string().url().nullable(),
  title: z.string().max(500).nullable(),
  description: z.string().max(2000).nullable(),
  /** Rung 4 of the ladder (§6.2). Absolute and http(s) only. */
  image: z.string().url().nullable(),
  siteName: z.string().max(200).nullable(),
  type: z.string().max(80).nullable(),
});
export type Metadata = z.infer<typeof Metadata>;

/**
 * Control characters have no business in a title and can corrupt log output,
 * so matching them is the whole point of this pattern.
 */
// biome-ignore lint/suspicious/noControlCharactersInRegex: stripping them is the intent
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/g;

const clean = (value: string | undefined, max: number): string | null => {
  if (value === undefined) return null;
  const text = value.replace(CONTROL_CHARS, ' ').replace(/\s+/g, ' ').trim();
  return text.length === 0 ? null : text.slice(0, max);
};

/** Resolve a possibly-relative URL, keeping only absolute http(s) results. */
function absolute(value: string | undefined, base: string): string | null {
  if (!value) return null;
  try {
    const url = new URL(value, base);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.toString() : null;
  } catch {
    return null;
  }
}

export function extractMetadata(html: string, finalUrl: string): Metadata {
  const meta = metaTags(html);
  const pick = (...keys: string[]): string | undefined => {
    for (const k of keys) {
      const v = meta.get(k);
      if (v !== undefined) return v;
    }
    return undefined;
  };

  return Metadata.parse({
    url: finalUrl,
    canonical: absolute(canonicalLink(html) ?? undefined, finalUrl),
    title: clean(pick('og:title', 'twitter:title'), 500) ?? documentTitle(html),
    description: clean(pick('og:description', 'twitter:description', 'description'), 2000),
    image: absolute(
      pick('og:image:secure_url', 'og:image:url', 'og:image', 'twitter:image', 'twitter:image:src'),
      finalUrl,
    ),
    siteName: clean(pick('og:site_name', 'application-name'), 200),
    type: clean(pick('og:type'), 80),
  });
}
