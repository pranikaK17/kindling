import type { Variant, Visual } from '@/core/db/models';
import { type SourceRef, type SourceType, canonicalUrl } from '@/features/capture/infer';
import { buildQuoteVisual } from './quote';

/**
 * The visual resolution ladder (§6.2).
 *
 * Evaluated in order; the first success wins. F-5 makes this total — every
 * path must terminate in a valid visual, and a card with a broken image is a
 * P0 bug — which is why rung 6 (a typeset quote card) is unconditional and
 * cannot fail.
 *
 * The rungs split into two groups, and the split is what makes the 300ms save
 * budget (§9.1) achievable:
 *
 *   SYNCHRONOUS  rungs 1–3 and 6. Dimensions are either known a priori (the
 *                CDN sizes are fixed) or cheap to read locally. No network, so
 *                these resolve inside the save transaction.
 *
 *   DEFERRED     rungs 4–5. An OG image or a keyword search needs a round trip
 *                *and* a decode before its aspect ratio is known, and storing
 *                a visual without real dimensions means cumulative layout
 *                shift (§7.3). So the card is saved on a synchronous rung and
 *                a job upgrades it — but only while `visualLocked` is false.
 */

export interface VisualDraft {
  type: SourceType;
  ref: SourceRef;
  url: URL | null;
  title: string;
  /** Text to typeset if we fall through to rung 6. */
  quoteText: string;
  /** A shared or uploaded image: rung 1 / rung 7. */
  image?: { blob: Blob; width: number; height: number; key: string };
  keywords: readonly string[];
}

export interface Resolution {
  visual: Visual;
  /** Which rung produced it, for diagnostics and tests. */
  rung: 1 | 2 | 3 | 4 | 5 | 6 | 7;
  /**
   * True when a higher-quality rung is reachable asynchronously, so the save
   * path should enqueue an enrichment job.
   */
  enrichable: boolean;
}

/** YouTube CDN thumbnails, largest first. */
const YT_THUMBS = [
  { name: 'maxresdefault', w: 1280, h: 720 },
  { name: 'hq720', w: 1280, h: 720 },
  { name: 'mqdefault', w: 320, h: 180 },
] as const;

/**
 * All three candidates are 16:9.
 *
 * This matters more than it looks. The PRD's rung 2 falls back from
 * `maxresdefault` to `hqdefault` on a 404, but `hqdefault` is 4:3 (480×360)
 * with letterboxing baked in. Swapping a 16:9 placeholder for a 4:3 image
 * after the grid has been packed *is* a layout shift, against a CLS budget of
 * 0.05. `hq720` and `mqdefault` keep the ratio, so the fallback is invisible.
 */
export const YOUTUBE_RATIO = 16 / 9;

/** How many sizes enrichment may step down through before giving up. */
export const YOUTUBE_THUMB_COUNT = YT_THUMBS.length;

export function youtubeThumbUrl(videoId: string, index = 0): string {
  const thumb = YT_THUMBS[Math.min(index, YT_THUMBS.length - 1)] ?? YT_THUMBS[0];
  return `https://i.ytimg.com/vi/${videoId}/${thumb.name}.jpg`;
}

export const githubCardUrl = (owner: string, repo: string): string =>
  `https://opengraph.githubassets.com/1/${owner}/${repo}`;

/**
 * Images are never hotlinked (§9.3) — every remote URL is rendered through our
 * own proxy so the user's IP never reaches a third-party host and the service
 * worker can cache the response. The unproxied URL stays on the record so the
 * export bundle holds real addresses.
 */
export const proxiedUrl = (remote: string): string =>
  `/api/image?url=${encodeURIComponent(remote)}`;

/** §9.2: alt text derived from title plus keywords, at save time. */
export function altFor(title: string, keywords: readonly string[]): string {
  const tags = keywords.filter((k) => k.length > 0);
  const base = title.trim().length > 0 ? title.trim() : 'Saved item';
  return tags.length > 0 ? `${base} — ${tags.join(', ')}` : base;
}

const variant = (key: string, w: number, h: number, mime: Variant['mime']): Variant => ({
  key,
  w,
  h,
  bytes: 0, // Filled in by the image worker once the variant actually exists.
  mime,
});

/**
 * Resolve synchronously. Never throws: the terminal rung cannot fail.
 */
export function resolveVisual(draft: VisualDraft): Resolution {
  const alt = altFor(draft.title, draft.keywords);

  // ── Rung 1 / 7: an image we already hold ──
  if (draft.image) {
    const { width, height, key } = draft.image;
    return {
      rung: draft.type === 'image' ? 7 : 1,
      enrichable: false, // We have the real bytes; nothing better exists.
      visual: {
        kind: 'image',
        source: 'shared',
        originalKey: key,
        remoteUrl: null,
        variants: { grid: variant(key, width, height, 'image/webp'), detail: null },
        width,
        height,
        thumbhash: PENDING_THUMBHASH,
        dominant: PENDING_DOMINANT,
        alt,
        attribution: null,
      },
    };
  }

  // ── Rung 2: YouTube ──
  if (draft.ref.kind === 'youtube') {
    const remote = youtubeThumbUrl(draft.ref.videoId);
    const { w, h } = YT_THUMBS[0];
    return {
      rung: 2,
      enrichable: true, // Verify maxres exists; step down the 16:9 chain if not.
      visual: {
        kind: 'image',
        source: 'youtube',
        originalKey: null,
        remoteUrl: remote,
        variants: { grid: variant(`yt/${draft.ref.videoId}`, w, h, 'image/jpeg'), detail: null },
        width: w,
        height: h,
        thumbhash: PENDING_THUMBHASH,
        dominant: PENDING_DOMINANT,
        alt,
        attribution: null,
      },
    };
  }

  // ── Rung 3: GitHub ──
  if (draft.ref.kind === 'github') {
    const { owner, repo } = draft.ref;
    const remote = githubCardUrl(owner, repo);
    return {
      rung: 3,
      enrichable: true,
      visual: {
        kind: 'image',
        source: 'github',
        originalKey: null,
        remoteUrl: remote,
        // The social card is a fixed 1280×640 for every repository.
        variants: { grid: variant(`gh/${owner}/${repo}`, 1280, 640, 'image/png'), detail: null },
        width: 1280,
        height: 640,
        thumbhash: PENDING_THUMBHASH,
        dominant: PENDING_DOMINANT,
        alt,
        attribution: null,
      },
    };
  }

  // ── Rungs 4–5 are deferred; fall through to the terminal rung ──
  //
  // A URL means an OG image (rung 4) is probably reachable, and any card with
  // keywords can reach image search (rung 5). Either way the card is saved now
  // and upgraded later.
  const enrichable = draft.url !== null || draft.keywords.length > 0;

  // ── Rung 6: typeset quote card. Terminal — this is why F-5 holds. ──
  return {
    rung: 6,
    enrichable,
    visual: buildQuoteVisual({
      text: draft.quoteText.trim().length > 0 ? draft.quoteText : draft.title,
      // Seed with the canonical URL so two saves of the same link look alike,
      // while two different links sharing a title do not.
      seed: draft.url ? canonicalUrl(draft.url) : '',
    }),
  };
}

/**
 * Whether to open the candidate picker (F-8) after a save.
 *
 * Rung 5 is offered, never assigned: search results reach a card only through
 * the user's tap. It is offered over a typeset placeholder, because that is the
 * card whose visual the user has not yet seen an image for, and only with
 * keywords to search on. A YouTube or GitHub card already has a recognisable
 * picture, and interrupting that save would cost the ten-second capture (§4).
 */
export const offersPicker = (visual: Visual, keywords: readonly string[]): boolean =>
  visual.kind === 'quote' && keywords.length > 0;

/**
 * Placeholders until the Phase 2 image worker computes the real values.
 *
 * ThumbHash is 25 bytes of *perceptual* data (§7.3) and cannot be invented
 * here — it needs a decoded bitmap, which needs a worker. A neutral value
 * renders as a flat tint rather than a wrong blur, which is the honest failure.
 */
export const PENDING_THUMBHASH = 'AAAAAA';
export const PENDING_DOMINANT: [string, string, string] = ['#1a1333', '#2b2244', '#0d0a1a'];

/** Read intrinsic dimensions from a blob. Required before paint (§7.3). */
export async function imageDimensions(
  blob: Blob,
): Promise<{ width: number; height: number } | null> {
  // createImageBitmap decodes off the main thread where supported and does not
  // need an element in the document, unlike the classic `new Image()` trick.
  if (typeof createImageBitmap === 'function') {
    try {
      const bitmap = await createImageBitmap(blob);
      const { width, height } = bitmap;
      bitmap.close();
      if (width > 0 && height > 0) return { width, height };
    } catch {
      // Fall through — an unsupported or corrupt format lands on the ladder's
      // terminal rung rather than producing a card with a broken image (F-5).
    }
  }
  return null;
}
