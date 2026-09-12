import { NEAR_DUPLICATE_DISTANCE, nearestDistance, parseDHash } from '@/core/algo/dhash';
import { hashString } from '@/core/algo/hash';
import type { Card, Id, Job, Variant, Visual } from '@/core/db/models';
import {
  type Repository,
  type VisualWriteMode,
  type VisualWriteResult,
  visualIdentity,
} from '@/core/db/repo';
import { DeferError, type HandlerMap, PermanentError, TransientError } from '@/core/jobs/runner';
import { cardKeyPrefix } from '@/core/storage/keys';
import type {
  EncodedVariant,
  ImageProcessor,
  LoadFailure,
  ProcessedImage,
} from '@/core/workers/image-types';
import { canonicalUrl, githubRepo, parseUrl, youtubeId } from '@/features/capture/infer';
import type { ImageCandidate } from '../../../api/_lib/imagesearch';
import {
  PENDING_DOMINANT,
  PENDING_THUMBHASH,
  YOUTUBE_THUMB_COUNT,
  altFor,
  githubCardUrl,
  proxiedUrl,
  youtubeThumbUrl,
} from './ladder';
import { meetsQualityBar } from './quality';
import { buildQuoteVisual } from './quote';

/**
 * The image pipeline's job handlers (§7.7), and the picker's write path (F-8).
 *
 * Every function here takes its I/O as `PipelineDeps`, so the whole decision
 * tree — which rung, which fallback, when to refuse — is tested in Node with a
 * fake worker. The real worker is wired in `start.ts`.
 */

type ImageVisual = Extract<Visual, { kind: 'image' }>;

export interface PipelineDeps {
  repo: Repository;
  processor: ImageProcessor;
  /** Derived variants are always recomputable, so always the evictable tier (ADR 0003). */
  storeVariant(key: string, variant: EncodedVariant): Promise<void>;
  deleteBlob(key: string): Promise<void>;
  readBlob(key: string): Promise<Blob | null>;
  /** Throws TransientError when worth retrying; `{ image: null }` when the page has none. */
  fetchMetadata(url: string): Promise<{ image: string | null }>;
  online(): boolean;
}

const OFFLINE_RETRY_MS = 5 * 60_000;

/** One fixed rate-limit window (api/_lib/ratelimit.ts). */
const RATE_LIMIT_RETRY_MS = 60_000;

// ─── Failure classification ──────────────────────────────────────────────────

const retryable = (f: LoadFailure): boolean =>
  f.reason === 'network' || (f.reason === 'http' && (f.status === 429 || f.status >= 500));

/**
 * A 429 is deferred, not retried. Backoff retries at 5s, 10s and 20s all land
 * inside the same one-minute window, so a card saved just after a picker
 * session exhausted its attempts against our own limiter and lost its OG
 * image for good. Found by the end-to-end run. "Not now" is not a failure.
 */
function toError(f: LoadFailure): Error {
  const detail =
    f.reason === 'http' ? `HTTP ${f.status}` : f.reason === 'unsupported' ? f.detail : f.reason;
  if (f.reason === 'http' && f.status === 429) return new DeferError(detail, RATE_LIMIT_RETRY_MS);
  return retryable(f) ? new TransientError(detail) : new PermanentError(detail);
}

// ─── Writing an image visual ─────────────────────────────────────────────────

/**
 * Variant keys are unique per image, not per card.
 *
 * With fixed `cardId/grid` keys, an enrichment job would store its OG image's
 * variants *before* `setVisual` refuses it for a locked card — overwriting the
 * bytes of the image the user had just picked, under a card record that still
 * points at them. Tagging keys with the image's identity makes a refused write
 * harmless (its blobs are simply deleted) and keeps the Cache API invariant
 * that a key's bytes never change (ADR 0003).
 */
const variantKeyFor = (cardId: Id, name: 'grid' | 'detail', visual: Visual): string =>
  `${cardKeyPrefix(cardId)}${name}-${hashString(visualIdentity(visual)).toString(36)}`;

const record = (key: string, v: EncodedVariant): Variant => ({
  key,
  w: v.width,
  h: v.height,
  bytes: v.blob.size,
  mime: v.mime,
});

/** Keys this pipeline may delete. Never the durable original — that is data. */
function derivedKeys(visual: Visual): string[] {
  if (visual.kind !== 'image') return [];
  return [visual.variants.grid.key, visual.variants.detail?.key]
    .filter((k): k is string => k !== undefined)
    .filter((k) => k !== visual.originalKey);
}

async function writeImage(
  deps: PipelineDeps,
  card: Card,
  base: ImageVisual,
  image: ProcessedImage,
  mode: VisualWriteMode,
): Promise<VisualWriteResult> {
  const gridKey = variantKeyFor(card.id, 'grid', base);
  const detailKey = variantKeyFor(card.id, 'detail', base);

  await deps.storeVariant(gridKey, image.grid);
  if (image.detail) await deps.storeVariant(detailKey, image.detail);

  const visual: ImageVisual = {
    ...base,
    variants: {
      grid: record(gridKey, image.grid),
      detail: image.detail ? record(detailKey, image.detail) : null,
    },
    width: image.width,
    height: image.height,
    thumbhash: image.thumbhash,
    dominant: image.dominant ?? base.dominant,
  };

  const result = await deps.repo.setVisual(card.id, { visual, dhash: image.dhash, mode });
  const written = derivedKeys(visual);
  const stale =
    result === 'applied' ? derivedKeys(card.visual).filter((k) => !written.includes(k)) : written;
  await Promise.all(stale.map((k) => deps.deleteBlob(k).catch(() => {})));
  return result;
}

function remoteImage(
  source: ImageVisual['source'],
  remoteUrl: string,
  alt: string,
  attribution: string | null = null,
): ImageVisual {
  // Placeholder geometry never reaches storage: writeImage replaces every
  // derived field with values from the decoded image before `setVisual`.
  return {
    kind: 'image',
    source,
    originalKey: null,
    remoteUrl,
    variants: { grid: { key: 'pending', w: 1, h: 1, bytes: 0, mime: 'image/webp' }, detail: null },
    width: 1,
    height: 1,
    thumbhash: PENDING_THUMBHASH,
    dominant: [...PENDING_DOMINANT],
    alt,
    attribution,
  };
}

/** F-5: when a remote image is gone for good, the card still has a visual. */
async function fallBackToQuote(deps: PipelineDeps, card: Card): Promise<void> {
  const url = card.url ? parseUrl(card.url) : null;
  const visual = buildQuoteVisual({
    text: card.note?.trim() || card.title,
    seed: url ? canonicalUrl(url) : '',
  });
  await deps.repo.setVisual(card.id, { visual, dhash: null, mode: 'auto' });
  await Promise.all(derivedKeys(card.visual).map((k) => deps.deleteBlob(k).catch(() => {})));
}

/** Library fingerprints for F-9, excluding the card being resolved. */
export async function libraryDHashes(repo: Repository, excludeId?: Id): Promise<string[]> {
  return (await repo.allCards())
    .filter((c) => c.id !== excludeId)
    .map((c) => c.dhash)
    .filter((h): h is string => h !== null);
}

const alreadyDerived = (card: Card): boolean =>
  card.dhash !== null &&
  card.visual.kind === 'image' &&
  card.visual.thumbhash !== PENDING_THUMBHASH;

// ─── Handlers ────────────────────────────────────────────────────────────────

/** Rung 1/7: variants and fingerprints for bytes we already hold. */
async function deriveVariants(deps: PipelineDeps, job: Job): Promise<void> {
  const card = await deps.repo.getCard(job.cardId);
  if (!card || card.visual.kind !== 'image' || !card.visual.originalKey) return;
  // Phase 1 queued `thumbhash` and `dhash` as separate jobs for the same card.
  if (alreadyDerived(card)) return;

  const original = await deps.readBlob(card.visual.originalKey);
  if (!original) throw new PermanentError('original bytes are missing');

  const outcome = await deps.processor.process({ kind: 'blob', blob: original });
  if (!outcome.ok) throw toError(outcome);
  await writeImage(deps, card, card.visual, outcome.image, 'derive');
}

/** Rung 2: verify maxres exists, stepping down the 16:9 sizes if not. */
async function enrichYouTube(deps: PipelineDeps, card: Card, visual: ImageVisual): Promise<void> {
  const url = card.url ? parseUrl(card.url) : null;
  const videoId = url ? youtubeId(url) : null;
  if (!videoId) return fallBackToQuote(deps, card);

  for (let i = 0; i < YOUTUBE_THUMB_COUNT; i += 1) {
    const remote = youtubeThumbUrl(videoId, i);
    const outcome = await deps.processor.process({ kind: 'url', url: proxiedUrl(remote) });
    if (outcome.ok) {
      const mode = remote === visual.remoteUrl ? 'derive' : 'auto';
      await writeImage(deps, card, { ...visual, remoteUrl: remote }, outcome.image, mode);
      return;
    }
    // A network failure is not evidence the thumbnail is missing.
    if (retryable(outcome)) throw toError(outcome);
  }
  await fallBackToQuote(deps, card);
}

/** Rung 3: the social card exists for public repos; a private one 404s. */
async function enrichGitHub(deps: PipelineDeps, card: Card, visual: ImageVisual): Promise<void> {
  const url = card.url ? parseUrl(card.url) : null;
  const ref = url ? githubRepo(url) : null;
  const remote = ref ? githubCardUrl(ref.owner, ref.repo) : visual.remoteUrl;
  if (!remote) return fallBackToQuote(deps, card);

  const outcome = await deps.processor.process({ kind: 'url', url: proxiedUrl(remote) });
  if (outcome.ok) {
    await writeImage(deps, card, { ...visual, remoteUrl: remote }, outcome.image, 'derive');
    return;
  }
  if (retryable(outcome)) throw toError(outcome);
  await fallBackToQuote(deps, card);
}

/**
 * Rung 4: upgrade a typeset card to the page's OG image.
 *
 * Declining is always safe here — the card already has a valid visual, and
 * rung 5 (the picker) remains available — so every doubt resolves to "keep the
 * quote card": no image, an image that will not load, one below the §12.5 bar,
 * or one already in the library.
 *
 * That last check applies F-9 to rung 4, which the PRD does not ask for. Sites
 * without a per-article image serve the same default OG image on every page, so
 * saving five posts from one blog would otherwise produce five identical tiles
 * — exactly the wallpaper failure F-9 exists to prevent, arriving by another
 * rung.
 */
async function enrichFromOg(deps: PipelineDeps, card: Card, pageUrl: string): Promise<void> {
  const { image: ogImage } = await deps.fetchMetadata(pageUrl);
  if (!ogImage) return;

  const outcome = await deps.processor.process({ kind: 'url', url: proxiedUrl(ogImage) });
  if (!outcome.ok) {
    if (retryable(outcome)) throw toError(outcome);
    return;
  }

  const { image } = outcome;
  if (!meetsQualityBar(image.width, image.height)) return;

  const library = (await libraryDHashes(deps.repo, card.id)).map(parseDHash);
  if (nearestDistance(parseDHash(image.dhash), library) < NEAR_DUPLICATE_DISTANCE) return;

  const visual = remoteImage('og', ogImage, altFor(card.title, card.keywords));
  await writeImage(deps, card, visual, image, 'auto');
}

async function enrich(deps: PipelineDeps, job: Job): Promise<void> {
  const card = await deps.repo.getCard(job.cardId);
  // F-6. setVisual enforces this again at the write; checking here as well
  // saves a scrape and a decode for a result that could never be used.
  if (!card || card.visualLocked) return;
  if (!deps.online()) throw new DeferError('offline', OFFLINE_RETRY_MS);

  const { visual } = card;
  if (visual.kind === 'image') {
    if (alreadyDerived(card)) return;
    if (visual.source === 'youtube') return enrichYouTube(deps, card, visual);
    if (visual.source === 'github') return enrichGitHub(deps, card, visual);
    return;
  }
  if (card.url) await enrichFromOg(deps, card, card.url);
}

export function createHandlers(deps: PipelineDeps): HandlerMap {
  const derive = (job: Job) => deriveVariants(deps, job);
  return {
    'derive-variants': derive,
    // Phase 1 aliases — see JobKind.
    thumbhash: derive,
    dhash: derive,
    enrich: (job) => enrich(deps, job),
  };
}

// ─── The picker's write (F-8) ────────────────────────────────────────────────

export type PickResult = 'applied' | 'missing' | 'unavailable';

const creditFor = (c: ImageCandidate): string =>
  c.attribution ?? `${c.title ?? 'Untitled'} by ${c.creator ?? 'unknown'} (${c.license})`;

/**
 * The user tapped a candidate. This is the encoding act (§2), so it locks the
 * card and no automatic path may replace the choice afterwards (F-6).
 *
 * Tries the full image, then the provider's thumbnail — an original can vanish
 * from its host, or exceed the proxy's size cap, and a smaller copy of the
 * picture the user chose beats telling them it cannot be had.
 */
export async function pickCandidate(
  deps: PipelineDeps,
  cardId: Id,
  candidate: ImageCandidate,
): Promise<PickResult> {
  const card = await deps.repo.getCard(cardId);
  if (!card) return 'missing';

  for (const remote of new Set([candidate.url, candidate.thumbnail])) {
    const outcome = await deps.processor.process({ kind: 'url', url: proxiedUrl(remote) });
    if (!outcome.ok) continue;

    const visual = remoteImage(
      'search',
      remote,
      altFor(card.title, card.keywords),
      creditFor(candidate),
    );
    const result = await writeImage(deps, card, visual, outcome.image, 'user');
    return result === 'applied' ? 'applied' : 'missing';
  }
  return 'unavailable';
}
