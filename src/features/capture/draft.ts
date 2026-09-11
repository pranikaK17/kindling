import type { InboxItem } from '@/core/db/models';
import { MAX_QUOTE_LENGTH } from '@/features/visual/quote';
import { z } from 'zod';
import { type SourceType, extractUrl, inferType, parseUrl, sourceRef } from './infer';

/**
 * Turning raw input into something saveable.
 *
 * Three entry points converge here — a share-target POST (F-1), a pasted
 * string (F-2), and a shared screenshot (F-3) — and all three produce the same
 * draft, so the save path and the UI have exactly one shape to handle.
 */

export const CaptureDraft = z.object({
  title: z.string().max(500),
  url: z.string().url().nullable(),
  note: z.string().max(10_000).nullable(),
  keywords: z.array(z.string().min(1).max(60)).max(12),
  /** Pull quote for the terminal rung (F-11). */
  quoteText: z.string().max(MAX_QUOTE_LENGTH),
  type: z.custom<SourceType>(),
  /** Durable-store key of an image that arrived with the capture. */
  imageKey: z.string().nullable(),
});
export type CaptureDraft = z.infer<typeof CaptureDraft>;

/**
 * A title for something that arrived without one.
 *
 * Never empty: the title is the accessible name of the card image (§9.2) and
 * the primary field in the search index (§7.21), so a blank one degrades both.
 */
function fallbackTitle(url: URL | null, text: string): string {
  const firstLine = text
    .split('\n')
    .map((l) => l.trim())
    .find((l) => l.length > 0 && !/^https?:\/\//i.test(l));
  if (firstLine) return firstLine.slice(0, 200);

  if (url) {
    const segments = url.pathname.split('/').filter((s) => s.length > 0);
    const last = segments[segments.length - 1];
    if (last) {
      // Slugs are the most common source of a usable title.
      const words = decodeURIComponent(last)
        .replace(/\.[a-z0-9]{1,5}$/i, '')
        .replace(/[-_+]+/g, ' ')
        .trim();
      if (words.length > 2) return words.slice(0, 200);
    }
    return url.hostname.replace(/^www\./, '');
  }
  return 'Untitled';
}

/**
 * Parse a pasted string (F-2).
 *
 * A single input handles both a URL and free text, and the type is inferred
 * from the hostname rather than asked about — one field, no mode switch, which
 * is what keeps the ten-second capture target (§4, job 1) reachable.
 */
export function draftFromText(raw: string): CaptureDraft {
  const text = raw.trim();
  const url = parseUrl(text) ?? extractUrl(text);
  const type: SourceType = url ? inferType(url) : 'text';

  // When the whole input was the URL there is no prose to quote; otherwise keep
  // the text, since the user's own words are the memory hook (§3).
  const prose = url && text === url.toString() ? '' : text.replace(/https?:\/\/\S+/gi, '').trim();

  return CaptureDraft.parse({
    title: fallbackTitle(url, prose),
    url: url?.toString() ?? null,
    note: prose.length > 0 ? prose : null,
    keywords: [],
    quoteText: prose.slice(0, MAX_QUOTE_LENGTH),
    type,
    imageKey: null,
  });
}

/**
 * Parse a drained share-target item (F-1, F-3).
 *
 * Android share sheets are inconsistent in a specific, well-known way: YouTube
 * puts the URL in `text` and nothing in `url`; Chrome fills both; many apps
 * send "Title https://link" as a single `text` blob. So the URL is taken from
 * whichever field actually has one rather than trusting the parameter names.
 */
export function draftFromInbox(item: InboxItem): CaptureDraft {
  const text = item.text ?? '';
  const url = parseUrl(item.url ?? '') ?? extractUrl(text) ?? parseUrl(text);

  const type: SourceType = item.imageKey !== null ? 'image' : url ? inferType(url) : 'text';

  // The shared title, or the text with the URL stripped out of it.
  const prose = text.replace(/https?:\/\/\S+/gi, '').trim();
  const title = item.title?.trim() || fallbackTitle(url, prose);

  return CaptureDraft.parse({
    title: title.slice(0, 500),
    url: url?.toString() ?? null,
    note: prose.length > 0 && prose !== title ? prose : null,
    keywords: [],
    quoteText: (prose.length > 0 ? prose : title).slice(0, MAX_QUOTE_LENGTH),
    type,
    imageKey: item.imageKey,
  });
}

/** The ladder needs the parsed URL and its source ref, not just the string. */
export function draftRefs(draft: CaptureDraft): {
  url: URL | null;
  ref: ReturnType<typeof sourceRef>;
} {
  const url = draft.url ? parseUrl(draft.url) : null;
  return { url, ref: url ? sourceRef(url, draft.type) : { kind: 'none' } };
}
