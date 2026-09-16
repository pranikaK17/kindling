import { type ArchiveEntry, METHOD_STORE, crc32, planArchive } from '@/core/algo/zip';
import { BUNDLE_VERSION, ExportBundle } from '@/core/db/models';
import { type Repository, repo } from '@/core/db/repo';
import { getBlob } from '@/core/storage/blobs';
import { BUNDLE_FILE, SNIFF_BYTES, imageMime, imagePath, isCardScoped, namedKeys } from './bundle';

/**
 * Export (§9.4): the library as one ZIP, `kindling.json` beside an `images/`
 * folder (ADR 0011).
 *
 * The archive is a Blob composed of the stored Blobs themselves, so the
 * library's pictures are never copied into memory and nothing needs staging —
 * in OPFS or anywhere else. Only the CRC reads the bytes, a chunk at a time.
 */

export interface ExportDeps {
  repo: Repository;
  readBlob(key: string): Promise<Blob | null>;
}

const defaults: ExportDeps = { repo, readBlob: getBlob };

export interface Backup {
  file: Blob;
  /**
   * Keys whose bytes are not a picture a backup carries. Their cards are still
   * in the bundle, and still draw from their other sources (F-5).
   */
  skipped: string[];
}

const CHUNK = 4 * 1024 * 1024;

async function crcOf(blob: Blob): Promise<number> {
  let crc = 0;
  for (let at = 0; at < blob.size; at += CHUNK) {
    crc = crc32(new Uint8Array(await blob.slice(at, at + CHUNK).arrayBuffer()), crc);
  }
  return crc;
}

const byId = <T extends { id: string }>(a: T, b: T): number =>
  a.id < b.id ? -1 : a.id > b.id ? 1 : 0;

export async function exportLibrary(
  deps: ExportDeps = defaults,
  exportedAt = Date.now(),
): Promise<Backup> {
  const [cards, boards, modes] = await Promise.all([
    deps.repo.allCards().then((rows) => rows.sort(byId)),
    deps.repo.allBoards().then((rows) => rows.sort(byId)),
    deps.repo.allModes().then((rows) => rows.sort(byId)),
  ]);

  const images: ExportBundle['images'] = {};
  const pictures: { path: string; blob: Blob; crc: number }[] = [];
  const skipped: string[] = [];

  for (const card of cards) {
    for (const key of namedKeys(card)) {
      if (!isCardScoped(card, key)) continue;
      // An evicted or not-yet-derived variant: the card still restores (F-5).
      const blob = await deps.readBlob(key);
      if (!blob) continue;
      const head = new Uint8Array(await blob.slice(0, SNIFF_BYTES).arrayBuffer());
      const mime = imageMime(head, blob.type);
      if (!mime) {
        skipped.push(key);
        continue;
      }
      const path = imagePath(key, mime);
      images[key] = { path, mime, bytes: blob.size };
      pictures.push({ path, blob, crc: await crcOf(blob) });
    }
  }

  // Parsed on the way out. Rows come back from IndexedDB raw, without the
  // fields added later with a default (`openCount`, `visualLocked`,
  // `attribution`, `seedRevision`); parsing fills them, so a bundle never leans
  // on its reader's defaults, and every archive this writes is one restore
  // accepts.
  const bundle = ExportBundle.parse({
    format: 'kindling.export',
    version: BUNDLE_VERSION,
    exportedAt,
    cards,
    boards,
    modes,
    images,
  });
  const json = new TextEncoder().encode(`${JSON.stringify(bundle, null, 2)}\n`);

  const entry = (name: string, size: number, crc: number): ArchiveEntry => ({
    name,
    crc,
    size,
    storedSize: size,
    method: METHOD_STORE,
    modifiedAt: exportedAt,
  });
  const plan = planArchive([
    entry(BUNDLE_FILE, json.length, crc32(json)),
    ...pictures.map((p) => entry(p.path, p.blob.size, p.crc)),
  ]);

  const data: BlobPart[] = [json, ...pictures.map((p) => p.blob)];
  const parts = plan.headers.flatMap((header, i) => [header, data[i] as BlobPart]);
  return { file: new Blob([...parts, plan.trailer], { type: 'application/zip' }), skipped };
}
