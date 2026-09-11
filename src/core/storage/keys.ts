/**
 * Every byte of image data in Kindling is addressed by one synthetic URL:
 *
 *     /_kindling/blob/{key}
 *
 * The service worker owns that path and resolves it across both storage tiers
 * (§7.8). This is the single most load-bearing decision in the storage layer,
 * so it is worth stating why:
 *
 *  - Components render `<img src="/_kindling/blob/abc">` and nothing else. No
 *    `URL.createObjectURL` / `revokeObjectURL` lifecycle, which in a
 *    virtualised grid that mounts and unmounts hundreds of images is a leak
 *    waiting to happen.
 *  - The browser's own HTTP image cache and `loading="lazy"` work normally,
 *    because to the document these are ordinary same-origin URLs. A `blob:`
 *    URL defeats both.
 *  - The tier a blob actually lives in becomes an implementation detail the UI
 *    never sees, so eviction and rehydration are invisible to React.
 */
export const BLOB_PATH_PREFIX = '/_kindling/blob/';

/** Cache API bucket for replaceable + derived bytes. Version to invalidate. */
export const BLOB_CACHE = 'kindling-blobs-v1';

export type BlobKey = string;

export const blobPath = (key: BlobKey): string => `${BLOB_PATH_PREFIX}${encodeURIComponent(key)}`;

export function keyFromPath(pathname: string): BlobKey | null {
  if (!pathname.startsWith(BLOB_PATH_PREFIX)) return null;
  const raw = pathname.slice(BLOB_PATH_PREFIX.length);
  if (raw.length === 0) return null;
  try {
    return decodeURIComponent(raw);
  } catch {
    return null;
  }
}

export type VariantName = 'orig' | 'grid' | 'detail';

/** Content-addressed-ish: cardId scopes the key so deleting a card is a prefix sweep. */
export const variantKey = (cardId: string, variant: VariantName): BlobKey => `${cardId}/${variant}`;

export const cardKeyPrefix = (cardId: string): string => `${cardId}/`;
