import {
  LOCAL_HEADER,
  METHOD_DEFLATE,
  TAIL_BYTES,
  type ZipEntry,
  ZipError,
  crc32,
  dataOffset,
  readCentralDirectory,
  readEndOfCentralDirectory,
} from '@/core/algo/zip';
import { type JobQueue, jobs } from '@/core/db/jobs';
import { BUNDLE_VERSION, ExportBundle, type Id } from '@/core/db/models';
import { type ImportResult, type Repository, repo } from '@/core/db/repo';
import { deleteBlob, hasBlob, putBlob } from '@/core/storage/blobs';
import { z } from 'zod';
import {
  BUNDLE_FILE,
  SNIFF_BYTES,
  bundleProblems,
  isDurableKey,
  namedKeys,
  sniffMatches,
} from './bundle';
import { planMerge } from './merge';

/**
 * Import (§9.4): refuse a backup whole, or merge it whole (ADR 0011).
 *
 * An archive is untrusted input from any device, so everything is checked
 * before anything is written: the container, each entry's size and CRC, the
 * bundle's schema, that every picture belongs to the card naming it, and that
 * its bytes are the type it claims. Pictures are stored before the rows that
 * name them, as the save path orders it, and removed again if the rows are not
 * written.
 */

export interface RestoreDeps {
  repo: Repository;
  jobs: JobQueue;
  hasBlob(key: string): Promise<boolean>;
  putBlob(key: string, data: Blob, opts: { durable: boolean; mime: string }): Promise<void>;
  deleteBlob(key: string): Promise<void>;
}

const defaults: RestoreDeps = { repo, jobs, hasBlob, putBlob, deleteBlob };

export type RestoreOutcome = { ok: true } | { ok: false; reason: string };

/**
 * Ceilings on what an entry may claim, enforced before it is read and again as
 * it inflates, so a small archive cannot expand to fill memory.
 */
const MAX_BUNDLE_BYTES = 64 * 1024 * 1024;
const MAX_IMAGE_BYTES = 256 * 1024 * 1024;

class RestoreError extends Error {}

async function bytesAt(file: Blob, start: number, end: number): Promise<Uint8Array> {
  return new Uint8Array(await file.slice(start, end).arrayBuffer());
}

/** The central directory, read from the end: a File is sliced, never loaded whole. */
async function listEntries(file: Blob): Promise<ZipEntry[]> {
  const tail = await bytesAt(file, Math.max(0, file.size - TAIL_BYTES), file.size);
  const directory = readEndOfCentralDirectory(tail, file.size);
  const bytes = await bytesAt(file, directory.offset, directory.offset + directory.size);
  return readCentralDirectory(bytes, directory.count, file.size);
}

/** An entry's bytes, inflated if need be, and held to their declared size and CRC. */
async function readEntry(file: Blob, entry: ZipEntry, limit: number): Promise<Blob> {
  if (entry.size > limit) throw new RestoreError(`${entry.name} is larger than a backup allows.`);
  const local = await bytesAt(file, entry.offset, entry.offset + LOCAL_HEADER);
  const start = dataOffset(entry, local, file.size);
  const stored = file.slice(start, start + entry.storedSize);
  const deflated = entry.method === METHOD_DEFLATE;
  const stream = deflated
    ? stored.stream().pipeThrough(new DecompressionStream('deflate-raw'))
    : stored.stream();

  const reader = stream.getReader();
  const parts: Uint8Array<ArrayBuffer>[] = [];
  let size = 0;
  let crc = 0;
  try {
    for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
      size += chunk.value.length;
      if (size > entry.size) throw new RestoreError(`${entry.name} holds more than it declares.`);
      crc = crc32(chunk.value, crc);
      if (deflated) parts.push(chunk.value);
    }
  } catch (error) {
    if (error instanceof RestoreError) throw error;
    throw new RestoreError(`${entry.name} is damaged.`);
  } finally {
    void reader.cancel().catch(() => {});
  }
  if (size !== entry.size || crc !== entry.crc) throw new RestoreError(`${entry.name} is damaged.`);
  return deflated ? new Blob(parts) : stored;
}

/**
 * The bundle, wherever it sits. Zipping the unzipped folder again puts
 * everything under that folder, and macOS adds `__MACOSX/` beside it.
 */
function findBundle(entries: readonly ZipEntry[]): ZipEntry {
  const found = entries.filter(
    (e) =>
      (e.name === BUNDLE_FILE || e.name.endsWith(`/${BUNDLE_FILE}`)) &&
      !e.name.startsWith('__MACOSX/'),
  );
  const [only] = found;
  if (only && found.length === 1) return only;
  if (found.length === 0) {
    throw new RestoreError(`This is not a Kindling backup: it has no ${BUNDLE_FILE}.`);
  }
  throw new RestoreError('This archive holds more than one Kindling backup.');
}

const Header = z.object({ format: z.literal('kindling.export'), version: z.number() });

function parseBundle(text: string): ExportBundle {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw new RestoreError(`${BUNDLE_FILE} is not valid JSON.`);
  }
  const header = Header.safeParse(json);
  if (!header.success) throw new RestoreError('This is not a Kindling backup.');
  if (header.data.version > BUNDLE_VERSION) {
    throw new RestoreError(
      'This backup was made by a newer version of Kindling. Update the app, then restore it.',
    );
  }
  const parsed = ExportBundle.safeParse(json);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const where = issue ? `${issue.path.join('.')}: ${issue.message}` : 'unreadable';
    throw new RestoreError(`This backup is damaged (${where}).`);
  }
  return parsed.data;
}

export async function restoreLibrary(
  file: Blob,
  deps: RestoreDeps = defaults,
): Promise<RestoreOutcome> {
  const stored: string[] = [];
  let result: ImportResult;
  try {
    const entries = await listEntries(file);
    const bundleEntry = findBundle(entries);
    const root = bundleEntry.name.slice(0, -BUNDLE_FILE.length);
    const bundle = parseBundle(await (await readEntry(file, bundleEntry, MAX_BUNDLE_BYTES)).text());

    const byPath = new Map(
      entries.filter((e) => e.name.startsWith(root)).map((e) => [e.name.slice(root.length), e]),
    );
    const [problem] = bundleProblems(bundle, new Set(byPath.keys()));
    if (problem) throw new RestoreError(`This backup is inconsistent: ${problem}.`);

    const owners = new Map(
      bundle.cards.flatMap((card) => namedKeys(card).map((key) => [key, card] as const)),
    );
    for (const [key, image] of Object.entries(bundle.images)) {
      // A key's bytes never change (ADR 0003): bytes already here are these.
      if (await deps.hasBlob(key)) continue;
      const entry = byPath.get(image.path);
      const card = owners.get(key);
      if (!entry || !card) throw new RestoreError(`${image.path} is missing from the archive.`);

      const blob = await readEntry(file, entry, MAX_IMAGE_BYTES);
      const head = new Uint8Array(await blob.slice(0, SNIFF_BYTES).arrayBuffer());
      if (blob.size !== image.bytes || !sniffMatches(head, image.mime)) {
        throw new RestoreError(`${image.path} is not the picture the backup describes.`);
      }
      stored.push(key);
      await deps.putBlob(key, new Blob([blob], { type: image.mime }), {
        durable: isDurableKey(card, key),
        mime: image.mime,
      });
    }

    result = await deps.repo.importRows(
      { cards: bundle.cards, boards: bundle.boards, modes: bundle.modes },
      planMerge,
    );
  } catch (error) {
    await Promise.all(stored.map((key) => deps.deleteBlob(key).catch(() => {})));
    return { ok: false, reason: reasonFor(error) };
  }

  // The rows are committed. What follows costs tidiness or pipeline work if it
  // fails, never the restore, so it must not undo the pictures above.
  await tidy(deps, stored, result);
  return { ok: true };
}

async function tidy(deps: RestoreDeps, stored: readonly string[], result: ImportResult) {
  const applied = new Map(result.written.cards.map((c) => [c.id, c]));
  const doomed: string[] = [];

  // Pictures stored for a card this device held in a newer copy, unless that
  // copy names them too — its own variant may have been evicted here.
  for (const key of stored) {
    const id = key.slice(0, key.indexOf('/')) as Id;
    if (applied.has(id)) continue;
    const current = await deps.repo.getCard(id);
    if (!current || !namedKeys(current).includes(key)) doomed.push(key);
  }

  // Derived pictures only the overwritten copy named. Never its original: the
  // pipeline's rule, since an original is data.
  for (const old of result.replaced) {
    const next = applied.get(old.id);
    if (!next || old.visual.kind !== 'image') continue;
    const keep = new Set(namedKeys(next));
    const { originalKey } = old.visual;
    doomed.push(...namedKeys(old).filter((k) => k !== originalKey && !keep.has(k)));
  }
  await Promise.all(doomed.map((key) => deps.deleteBlob(key).catch(() => {})));

  // Variants and OCR for pictures held as originals, as the save path queues
  // them. Never `enrich`, which may choose a different picture: a restored card
  // must look as it did.
  for (const card of result.written.cards) {
    if (card.visual.kind !== 'image' || !card.visual.originalKey) continue;
    await deps.jobs.enqueue(card.id, ['derive-variants', 'ocr']).catch(() => []);
  }
}

function reasonFor(error: unknown): string {
  if (error instanceof RestoreError) return error.message;
  if (error instanceof ZipError) {
    return `This file is not a backup Kindling can read: ${error.message}.`;
  }
  const named = error as { name?: unknown; inner?: { name?: unknown } } | null;
  if (named?.name === 'QuotaExceededError' || named?.inner?.name === 'QuotaExceededError') {
    return 'This device does not have room for this backup.';
  }
  console.warn('[backup] restore failed:', error);
  return 'This backup could not be restored.';
}
