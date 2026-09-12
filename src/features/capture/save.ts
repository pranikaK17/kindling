import { newId } from '@/core/db/ids';
import { jobs } from '@/core/db/jobs';
import { type Card, type Id, type JobKind, LIVE } from '@/core/db/models';
import { normalise, repo, seedStability } from '@/core/db/repo';
import { onFirstSave } from '@/core/platform/boot';
import { putBlob } from '@/core/storage/blobs';
import { variantKey } from '@/core/storage/keys';
import { type VisualDraft, imageDimensions, resolveVisual } from '@/features/visual/ladder';
import { type CaptureDraft, draftRefs } from './draft';
import { canonicalUrl, parseUrl } from './infer';

/**
 * The save path (§9.1: save → card visible in under 300ms).
 *
 * "Optimistic" here means the card is written and returned from a synchronous
 * ladder rung, and everything that needs a network round trip or a decode is
 * queued. The queue is persisted (§7.7), so closing the tab mid-enrichment
 * loses nothing — the work resumes on next boot.
 *
 * Order matters and is chosen to keep the card durable before anything slower
 * can fail:
 *   1. Dedup check    — cheap, and avoids doing the rest at all.
 *   2. Store bytes    — must precede the card, or the card references nothing.
 *   3. Write the card — after this point the save has succeeded.
 *   4. Queue jobs     — best-effort; a failure here costs quality, not data.
 */

export interface SaveResult {
  card: Card;
  /** Set when the URL was already in the library (§7.4 gives this for free). */
  duplicateOf: Id | null;
  rung: number;
  queued: JobKind[];
}

export interface SaveInput {
  draft: CaptureDraft;
  /** Bytes from a share or an upload, if any. */
  image?: Blob;
  /** F-7: one or two associative keywords, which become the tags (F-10). */
  keywords?: readonly string[];
}

/**
 * Find an existing card with the same canonical URL.
 *
 * This catches the most common duplicate by far — the same link shared twice
 * from different surfaces, differing only in tracking parameters — before any
 * network work. The perceptual hash (§7.4) catches the rest once the image
 * pipeline has run.
 */
export async function findDuplicate(url: string | null): Promise<Id | null> {
  if (!url) return null;
  const parsed = parseUrl(url);
  if (!parsed) return null;

  const canonical = canonicalUrl(parsed);
  for (const card of await repo.allCards()) {
    if (!card.url) continue;
    const other = parseUrl(card.url);
    if (other && canonicalUrl(other) === canonical) return card.id;
  }
  return null;
}

export async function saveCard(input: SaveInput): Promise<SaveResult> {
  const { draft } = input;
  const now = Date.now();
  const cardId = newId();

  const duplicateOf = await findDuplicate(draft.url);

  // F-10: the keyword is the tag. There is no separate tagging step anywhere.
  const keywords = [...new Set((input.keywords ?? draft.keywords).map(normalise))]
    .filter((k) => k.length > 0)
    .slice(0, 12);

  // ── Store incoming bytes first, so the card never points at nothing ──
  let image: VisualDraft['image'];
  if (input.image) {
    const dims = await imageDimensions(input.image);
    if (dims) {
      const key = variantKey(cardId, 'orig');
      await putBlob(key, input.image, {
        // Irreplaceable: a shared screenshot exists nowhere else (ADR 0003).
        durable: true,
        mime: input.image.type || 'image/jpeg',
      });
      image = { blob: input.image, width: dims.width, height: dims.height, key };
    }
    // If the bytes would not decode we deliberately do not store them, and the
    // ladder falls through to a quote card rather than minting a broken visual.
  }

  const { url, ref } = draftRefs(draft);
  const resolution = resolveVisual({
    type: draft.type,
    ref,
    url,
    title: draft.title,
    quoteText: draft.quoteText,
    keywords,
    ...(image ? { image } : {}),
  });

  const card: Card = {
    id: cardId,
    createdAt: now,
    updatedAt: now,
    deletedAt: LIVE,
    title: draft.title,
    url: draft.url,
    note: draft.note,
    keywords,
    boardIds: [],
    visual: resolution.visual,
    // Auto-resolved, so background enrichment may still upgrade it. Only the
    // candidate picker (F-8) or an explicit replace sets this true.
    visualLocked: false,
    lastSeenAt: null,
    viewCount: 0,
    openCount: 0,
    stability: seedStability(),
    dhash: null,
  };

  await repo.putCard(card);

  // ── Everything past this point is best-effort ──

  const queued = await queueEnrichment(cardId, {
    hasImage: image !== undefined,
    enrichable: resolution.enrichable,
    hasUrl: draft.url !== null,
  });

  // §7.8: ask for persistence after a deliberate save, not at boot, when the
  // grant is far likelier to be given.
  void onFirstSave();

  return { card, duplicateOf, rung: resolution.rung, queued };
}

/**
 * Enqueue the §7.7 pipeline. Durable, so a closed tab resumes rather than
 * silently dropping the work.
 */
async function queueEnrichment(
  cardId: Id,
  flags: { hasImage: boolean; enrichable: boolean; hasUrl: boolean },
): Promise<JobKind[]> {
  const kinds: JobKind[] = [];

  if (flags.hasImage) {
    // One worker pass produces the variants, ThumbHash, colours and dHash.
    kinds.push('derive-variants');
    // F-3: OCR shared screenshots so a LinkedIn post becomes findable without
    // typing. No handler exists until OCR lands; the runner parks these
    // without charging an attempt, so today's screenshots are indexed then.
    kinds.push('ocr');
  }
  // Rung 5 (keyword search) is deliberately not a job: F-8 forbids assigning a
  // search result without the user's tap. See ADR 0007.
  if (flags.enrichable && flags.hasUrl) kinds.push('enrich');

  try {
    return await jobs.enqueue(cardId, kinds);
  } catch {
    // A failed enqueue costs image quality and searchability, not the card.
    return [];
  }
}
