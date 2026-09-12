import { db } from '@/core/db/db';
import { BLOB_CACHE, type BlobKey, blobPath, cardKeyPrefix } from './keys';

/**
 * Two-tier blob storage.
 *
 * The tiering question is not "which API is best" — it is "what happens when
 * the browser reclaims this". That splits image bytes cleanly in two:
 *
 *  DURABLE (IndexedDB)  Bytes we cannot get back: shared screenshots and user
 *                       uploads. Losing these is data loss, so they live in the
 *                       same store as the records that reference them and are
 *                       covered by the same persistence grant. Never evicted by
 *                       us; only removed when their card is deleted.
 *
 *  EVICTABLE (Cache API) Bytes we can regenerate: anything refetchable from the
 *                       network (YouTube thumbnails, Openverse results, OG
 *                       images) and every *derived* variant, which the worker
 *                       can recompute from the original. The Cache API is the
 *                       right tier because it is what the service worker can
 *                       serve from directly, it stores Responses so MIME and
 *                       length come along for free, and eviction here is a
 *                       cache miss rather than a bug.
 *
 * Note on capability: `caches` is unavailable in some contexts (non-secure
 * origins, certain private modes, Node under test). Every call here degrades to
 * the durable tier rather than throwing, so the app works with one tier.
 */

const hasCacheStorage = (): boolean => typeof caches !== 'undefined';

async function cache(): Promise<Cache | null> {
  if (!hasCacheStorage()) return null;
  try {
    return await caches.open(BLOB_CACHE);
  } catch {
    return null;
  }
}

export interface PutOptions {
  /**
   * True when the bytes cannot be regenerated. Derive this from
   * `isReplaceable(source)` rather than passing a literal, so the routing rule
   * lives in one place.
   */
  durable: boolean;
  mime: string;
}

/** Store bytes under `key`, routed to the appropriate tier. */
export async function putBlob(key: BlobKey, data: Blob, opts: PutOptions): Promise<void> {
  if (opts.durable) {
    const now = Date.now();
    await db.blobs.put({
      key,
      data,
      mime: opts.mime,
      bytes: data.size,
      createdAt: now,
      lastAccessedAt: now,
    });
    return;
  }

  const c = await cache();
  if (c) {
    await c.put(
      new Request(blobPath(key)),
      new Response(data, {
        headers: {
          'Content-Type': opts.mime,
          'Content-Length': String(data.size),
          // Immutable: a key's bytes never change. Variants get new keys.
          'Cache-Control': 'public, max-age=31536000, immutable',
          'X-Kindling-Stored-At': String(Date.now()),
        },
      }),
    );
    return;
  }

  // No Cache API: fall back to the durable tier so the feature still works.
  await putBlob(key, data, { ...opts, durable: true });
}

/**
 * Read bytes back. Checks the evictable tier first — derived variants are what
 * the grid actually renders, and they are the overwhelming majority of reads.
 */
export async function getBlob(key: BlobKey): Promise<Blob | null> {
  const c = await cache();
  if (c) {
    const hit = await c.match(new Request(blobPath(key)));
    if (hit) return await hit.blob();
  }

  const row = await db.blobs.get(key);
  if (!row) return null;

  // Touch for LRU. Fire-and-forget: a failed touch must not fail a read.
  void db.blobs.update(key, { lastAccessedAt: Date.now() }).catch(() => {});
  return row.data;
}

export async function hasBlob(key: BlobKey): Promise<boolean> {
  const c = await cache();
  if (c && (await c.match(new Request(blobPath(key))))) return true;
  return (await db.blobs.where('key').equals(key).count()) > 0;
}

export async function deleteBlob(key: BlobKey): Promise<void> {
  const c = await cache();
  await Promise.all([
    c ? c.delete(new Request(blobPath(key))) : Promise.resolve(false),
    db.blobs.delete(key),
  ]);
}

/** Remove every blob belonging to a card, across both tiers. */
export async function deleteCardBlobs(cardId: string): Promise<void> {
  const prefix = cardKeyPrefix(cardId);
  const c = await cache();

  if (c) {
    const requests = await c.keys();
    await Promise.all(
      requests
        .filter((r) => new URL(r.url).pathname.includes(encodeURIComponent(prefix).slice(0, -3)))
        .map((r) => c.delete(r)),
    );
  }

  const durable = await db.blobs.where('key').startsWith(prefix).primaryKeys();
  await db.blobs.bulkDelete(durable);
}

// ─── Display URLs ────────────────────────────────────────────────────────────

/**
 * Blob URLs handed out when no service worker is controlling the page — a
 * first visit before the SW activates, or a browser with SW disabled. Tracked
 * so they can be revoked on card deletion rather than leaked for the session.
 */
const objectUrls = new Map<BlobKey, string>();

const swControls = (): boolean =>
  typeof navigator !== 'undefined' && navigator.serviceWorker?.controller != null;

/**
 * The URL to put in `<img src>`.
 *
 * With a controlling service worker this is synchronous and free — just the
 * synthetic path. Without one it has to materialise a `blob:` URL, which is why
 * the return type is a promise in both cases: callers should not branch on
 * whether the SW happens to be up yet.
 */
export async function displayUrl(
  key: BlobKey,
  { durable = false }: { durable?: boolean } = {},
): Promise<string | null> {
  const immediate = cachedDisplayUrl(key, { durable });
  if (immediate) return immediate;

  const data = await getBlob(key);
  if (!data) return null;

  const url = URL.createObjectURL(data);
  objectUrls.set(key, url);
  return url;
}

/**
 * The URL to render right now, without an async hop, or null if one must be
 * minted first.
 *
 * `durable` matters because the service worker serves only the Cache API tier
 * (ADR 0003). A durable key — a shared screenshot's original — lives in
 * IndexedDB, so its synthetic path would 404 even with the SW in control.
 */
export function cachedDisplayUrl(
  key: BlobKey,
  { durable = false }: { durable?: boolean } = {},
): string | null {
  if (!durable && swControls()) return blobPath(key);
  return objectUrls.get(key) ?? null;
}

export function releaseDisplayUrl(key: BlobKey): void {
  const url = objectUrls.get(key);
  if (!url) return;
  URL.revokeObjectURL(url);
  objectUrls.delete(key);
}

export function releaseAllDisplayUrls(): void {
  for (const url of objectUrls.values()) URL.revokeObjectURL(url);
  objectUrls.clear();
}
