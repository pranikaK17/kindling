import { db } from '@/core/db/db';
import { deleteBlob, getBlob, hasBlob, putBlob } from '@/core/storage/blobs';
import { blobPath, cardKeyPrefix, keyFromPath, variantKey } from '@/core/storage/keys';
import { beforeEach, describe, expect, it } from 'vitest';

beforeEach(async () => {
  await db.open();
  await db.blobs.clear();
});

describe('blob keys', () => {
  it('round-trips a key through the synthetic path', () => {
    const key = variantKey('018f-abc', 'grid');
    expect(keyFromPath(new URL(blobPath(key), 'https://x').pathname)).toBe(key);
  });

  it('scopes keys under the card, so deletion is a prefix sweep', () => {
    expect(variantKey('card1', 'detail').startsWith(cardKeyPrefix('card1'))).toBe(true);
  });

  it('rejects paths it does not own', () => {
    expect(keyFromPath('/api/metadata')).toBeNull();
    expect(keyFromPath('/_kindling/blob/')).toBeNull();
  });
});

describe('durable tier', () => {
  it('stores and reads back irreplaceable bytes', async () => {
    const data = new Blob([new Uint8Array([1, 2, 3, 4])], { type: 'image/png' });
    await putBlob('card1/orig', data, { durable: true, mime: 'image/png' });

    expect(await hasBlob('card1/orig')).toBe(true);
    const back = await getBlob('card1/orig');
    expect(back).not.toBeNull();
    expect(await back?.arrayBuffer().then((b) => new Uint8Array(b))).toEqual(
      new Uint8Array([1, 2, 3, 4]),
    );
  });

  it('falls back to the durable tier when the Cache API is absent', async () => {
    // No `caches` in this environment, so a non-durable put must not vanish.
    const data = new Blob([new Uint8Array([9])], { type: 'image/webp' });
    await putBlob('card2/grid', data, { durable: false, mime: 'image/webp' });

    expect(await db.blobs.get('card2/grid')).toBeDefined();
    expect(await getBlob('card2/grid')).not.toBeNull();
  });

  it('records size and access metadata for LRU accounting', async () => {
    await putBlob('card3/orig', new Blob([new Uint8Array(128)]), {
      durable: true,
      mime: 'image/jpeg',
    });
    const row = await db.blobs.get('card3/orig');
    expect(row?.bytes).toBe(128);
    expect(row?.lastAccessedAt).toBeGreaterThan(0);
  });

  it('deletes across both tiers without throwing when one is missing', async () => {
    await putBlob('card4/orig', new Blob([new Uint8Array([1])]), {
      durable: true,
      mime: 'image/png',
    });
    await deleteBlob('card4/orig');
    expect(await hasBlob('card4/orig')).toBe(false);
    await expect(deleteBlob('never-existed')).resolves.toBeUndefined();
  });

  it('returns null for a miss rather than throwing on the scroll path', async () => {
    expect(await getBlob('absent')).toBeNull();
  });
});
