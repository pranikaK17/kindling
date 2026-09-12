import { z } from 'zod';
import { ImageCandidate, type ImageSearchProvider, cleanText, httpOrNull } from './imagesearch';

/**
 * Openverse (§6.3): CC-licensed, no API key.
 *
 * Verified against the live API on 2026-09-11. Anonymous limits are sent as
 * response headers: `anon_burst` 20/min and `anon_sustained` 200/day for
 * search, and 1000/day for the `/thumb/` endpoint — per IP, and every request
 * reaches Openverse from the deployment's IP. Registered client credentials
 * raise these; see HANDOFF.md.
 *
 * Openverse ANDs query terms ("octopus" 240 results, "lighthouse" 240,
 * "octopus lighthouse" 81), so F-7's intersection is the default behaviour and
 * needs no client-side logic.
 */

const ENDPOINT = 'https://api.openverse.org/v1/images/';

/** Enough to survive the F-9 guard and still fill a 9-tile picker. */
export const PAGE_SIZE = 20;

/** Lenient on purpose: a single odd item must not fail the whole search. */
const RawResult = z.object({
  id: z.string(),
  url: z.string(),
  thumbnail: z.string().nullish(),
  title: z.string().nullish(),
  creator: z.string().nullish(),
  width: z.number().nullish(),
  height: z.number().nullish(),
  license: z.string(),
  license_version: z.string().nullish(),
  license_url: z.string().nullish(),
  foreign_landing_url: z.string().nullish(),
  attribution: z.string().nullish(),
  filetype: z.string().nullish(),
  mature: z.boolean().nullish(),
});

const Page = z.object({ results: z.array(z.unknown()) });

const positiveInt = (n: number | null | undefined): number | null =>
  typeof n === 'number' && Number.isInteger(n) && n > 0 ? n : null;

export const openverse: ImageSearchProvider = {
  name: 'openverse',

  requestUrl(query: string): string {
    const url = new URL(ENDPOINT);
    url.searchParams.set('q', query);
    url.searchParams.set('page_size', String(PAGE_SIZE));
    return url.toString();
  },

  parse(body: unknown): ImageCandidate[] {
    const page = Page.safeParse(body);
    if (!page.success) throw new Error('Unexpected Openverse response shape');

    const out: ImageCandidate[] = [];
    for (const item of page.data.results) {
      const raw = RawResult.safeParse(item);
      if (!raw.success) continue;
      const r = raw.data;

      if (r.mature === true) continue;
      // The image proxy refuses SVG (ADR 0005), so an SVG candidate would be
      // a tile that can never load.
      if (r.filetype?.toLowerCase() === 'svg' || /\.svg(?:$|[?#])/i.test(r.url)) continue;

      const candidate = ImageCandidate.safeParse({
        id: r.id,
        provider: 'openverse',
        url: r.url,
        thumbnail: httpOrNull(r.thumbnail) ?? r.url,
        width: positiveInt(r.width),
        height: positiveInt(r.height),
        title: cleanText(r.title, 300),
        creator: cleanText(r.creator, 200),
        license: `${r.license} ${r.license_version ?? ''}`.trim().slice(0, 40),
        licenseUrl: httpOrNull(r.license_url),
        landingUrl: httpOrNull(r.foreign_landing_url),
        attribution: cleanText(r.attribution, 1000),
      });
      if (candidate.success) out.push(candidate.data);
    }
    return out;
  },
};
