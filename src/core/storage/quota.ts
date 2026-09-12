import { db } from '@/core/db/db';
import { deleteBlob } from './blobs';

/**
 * Quota management (§7.8).
 *
 * Browsers grant an origin a large but finite budget and, absent a persistence
 * grant, may reclaim it under pressure — "best-effort" storage. Two controls
 * matter, and they are different things:
 *
 *  1. `navigator.storage.persist()` moves the origin from best-effort to
 *     persistent, which stops opportunistic eviction entirely. Requested on
 *     first save rather than at boot: an install-adjacent user gesture with
 *     real intent behind it is far likelier to be granted, and in an installed
 *     PWA it is typically granted without a prompt at all.
 *
 *  2. Staying under the ceiling ourselves. Even with a grant, filling the disk
 *     is our problem to avoid, so we evict derived image variants before the
 *     browser has to make that decision for us.
 */

/** Start evicting once we pass this share of the reported quota. */
const HIGH_WATER = 0.8;
/** Evict down to this share, so we are not re-evicting on every save. */
const LOW_WATER = 0.65;

export interface StorageStatus {
  supported: boolean;
  persisted: boolean;
  usage: number;
  quota: number;
  /** 0–1, or null when the browser declines to report. */
  ratio: number | null;
}

export async function storageStatus(): Promise<StorageStatus> {
  if (typeof navigator === 'undefined' || !navigator.storage?.estimate) {
    return { supported: false, persisted: false, usage: 0, quota: 0, ratio: null };
  }

  const [estimate, persisted] = await Promise.all([
    navigator.storage.estimate(),
    navigator.storage.persisted?.() ?? Promise.resolve(false),
  ]);

  const usage = estimate.usage ?? 0;
  const quota = estimate.quota ?? 0;

  return {
    supported: true,
    persisted,
    usage,
    quota,
    ratio: quota > 0 ? usage / quota : null,
  };
}

/**
 * Ask for persistent storage. Idempotent and safe to call repeatedly — resolves
 * false rather than throwing when unsupported or denied.
 */
export async function requestPersistence(): Promise<boolean> {
  if (typeof navigator === 'undefined' || !navigator.storage?.persist) return false;
  try {
    if (await navigator.storage.persisted()) return true;
    return await navigator.storage.persist();
  } catch {
    return false;
  }
}

/**
 * Evict derived image variants, least-recently-*viewed* first.
 *
 * The eviction key is the card's `lastSeenAt` — the same field the feed's
 * retrievability decay already maintains (§7.1). This is deliberate: rather
 * than tracking blob access times separately (a write on every grid image, on
 * the hot scroll path), we reuse ranking state that is already being written.
 * A card the feed has not surfaced in months is exactly the card whose 1600px
 * detail variant is dead weight.
 *
 * Only `detail` variants are evicted, and only for cards whose original is
 * recoverable. `grid` variants are what the feed renders, they are ~40KB, and
 * losing them would make the library look broken while offline.
 */
export async function evictIfNeeded(): Promise<{ evicted: number; freed: number }> {
  const before = await storageStatus();
  if (before.ratio === null || before.ratio < HIGH_WATER) return { evicted: 0, freed: 0 };

  const target = before.quota * LOW_WATER;
  let usage = before.usage;
  let evicted = 0;
  const freed = 0;

  // Oldest-viewed first. Never-viewed cards (lastSeenAt null) are excluded:
  // they are the ones the feed is about to surface.
  const candidates = await db.cards.where('lastSeenAt').above(0).limit(500).toArray();

  candidates.sort((a, b) => (a.lastSeenAt ?? 0) - (b.lastSeenAt ?? 0));

  for (const card of candidates) {
    if (usage <= target) break;
    if (card.visual.kind !== 'image') continue;

    const detail = card.visual.variants.detail;
    if (!detail) continue;

    // The stored key, not a reconstructed one: variant keys carry a per-image
    // tag (features/visual/pipeline.ts), so `cardId/detail` names nothing.
    await deleteBlob(detail.key);
    await db.cards.update(card.id, {
      visual: { ...card.visual, variants: { ...card.visual.variants, detail: null } },
      updatedAt: Date.now(),
    });

    usage -= detail.bytes;
    evicted += 1;
  }

  const after = await storageStatus();
  return { evicted, freed: Math.max(0, before.usage - after.usage) || freed };
}
