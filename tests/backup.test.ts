import {
  LOCAL_HEADER,
  METHOD_DEFLATE,
  METHOD_STORE,
  crc32,
  dataOffset,
  planArchive,
  readArchive,
} from '@/core/algo/zip';
import { db } from '@/core/db/db';
import { newId } from '@/core/db/ids';
import { DexieJobQueue } from '@/core/db/jobs';
import {
  BUNDLE_VERSION,
  type Board,
  Card,
  type ExportBundle,
  LIVE,
  Mode,
  TEMPLATE_RATIO,
} from '@/core/db/models';
import { DexieRepository, type StoredRows } from '@/core/db/repo';
import { seedModes } from '@/core/db/seed';
import { deleteBlob, getBlob, hasBlob, putBlob } from '@/core/storage/blobs';
import { isCardScoped, sniffImage, sniffMatches } from '@/features/backup/bundle';
import { exportLibrary } from '@/features/backup/export';
import { planMerge } from '@/features/backup/merge';
import { type RestoreDeps, restoreLibrary } from '@/features/backup/restore';
import { modeFromView } from '@/features/feed/modes';
import fc from 'fast-check';
import { beforeEach, describe, expect, it } from 'vitest';

const repo = new DexieRepository(db);
const jobs = new DexieJobQueue(db);

const T0 = Date.UTC(2026, 6, 1);
const EXPORTED_AT = Date.UTC(2026, 8, 13);

type Bytes = Uint8Array<ArrayBuffer>;
const encode = (s: string): Bytes => new TextEncoder().encode(s);
const bytes = (...parts: (string | number[])[]): Bytes =>
  new Uint8Array(parts.flatMap((p) => (typeof p === 'string' ? [...encode(p)] : p)));
const webp = (n: number): Blob =>
  new Blob([bytes('RIFF', [n, 0, 0, 0], 'WEBPVP8 ', [n, n])], { type: 'image/webp' });
const png = (n: number): Blob =>
  new Blob([bytes([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], [n, 7])], {
    type: 'image/png',
  });

function must<T>(value: T | null | undefined): T {
  if (value === null || value === undefined) throw new Error('expected a value');
  return value;
}

// ─── A library ───────────────────────────────────────────────────────────────

function quoteCard(over: Partial<Card> = {}): Card {
  return Card.parse({
    id: newId(),
    createdAt: T0,
    updatedAt: T0,
    deletedAt: LIVE,
    title: 'On caching',
    url: 'https://example.com/cache',
    note: 'Cache invalidation is the hard part.',
    keywords: ['octopus'],
    boardIds: [],
    visual: {
      kind: 'quote',
      template: 'field',
      text: 'Cache invalidation is the hard part.',
      ratio: TEMPLATE_RATIO.field,
      ground: '#101014',
      ink: '#f0ece4',
    },
    visualLocked: false,
    lastSeenAt: T0 + 5_000,
    viewCount: 3,
    openCount: 1,
    stability: 2.744,
    dhash: null,
    ...over,
  });
}

function imageCard(source: 'shared' | 'og', over: Partial<Card> = {}, tag = 'k1'): Card {
  const id = over.id ?? newId();
  const shared = source === 'shared';
  return quoteCard({
    title: shared ? 'A screenshot' : 'A post',
    url: shared ? null : 'https://example.com/post',
    note: null,
    visual: {
      kind: 'image',
      source,
      originalKey: shared ? `${id}/orig` : null,
      remoteUrl: shared ? null : 'https://example.com/og.png',
      variants: {
        grid: { key: `${id}/grid-${tag}`, w: 400, h: 300, bytes: 12, mime: 'image/webp' },
        detail: shared
          ? { key: `${id}/detail-${tag}`, w: 1600, h: 1200, bytes: 12, mime: 'image/webp' }
          : null,
      },
      width: 1600,
      height: 1200,
      thumbhash: '1QcSHQRnh493V4dIh4eXh1h4kJUI',
      dominant: ['#112233', '#445566', '#778899'],
      alt: 'A picture — octopus',
      attribution: null,
    },
    visualLocked: shared,
    dhash: '0f0f0f0f0f0f0f0f',
    ...over,
    id,
  });
}

interface Library {
  quote: Card;
  shared: Card;
  og: Card;
  board: Board;
  weekend: Mode;
}

async function seedLibrary(): Promise<Library> {
  await seedModes();
  const board: Board = {
    id: newId(),
    createdAt: T0,
    updatedAt: T0,
    deletedAt: LIVE,
    name: 'Kitchen',
    palette: { ground: '#101014', ink: '#f0ece4', accent: '#f2c14e' },
  };
  await repo.putBoard(board);
  const quote = quoteCard({ boardIds: [board.id] });
  const shared = imageCard('shared');
  const og = imageCard('og');
  for (const card of [quote, shared, og]) await repo.putCard(card);
  await putBlob(`${shared.id}/orig`, png(1), { durable: true, mime: 'image/png' });
  await putBlob(`${shared.id}/grid-k1`, webp(2), { durable: false, mime: 'image/webp' });
  await putBlob(`${shared.id}/detail-k1`, webp(3), { durable: false, mime: 'image/webp' });
  await putBlob(`${og.id}/grid-k1`, webp(4), { durable: false, mime: 'image/webp' });

  const wander = must((await repo.allModes()).find((m) => m.name === 'Wander'));
  const filters = { boardIds: [board.id], anyKeywords: ['octopus'], hasNote: null, hasUrl: null };
  const weekend = modeFromView(wander, 'Weekend', filters, T0);
  await repo.putMode(weekend);
  return { quote, shared, og, board, weekend };
}

async function wipe(): Promise<void> {
  await Promise.all(db.tables.map((table) => table.clear()));
}

beforeEach(async () => {
  await db.open();
  await wipe();
});

const deps = (over: Partial<RestoreDeps> = {}): RestoreDeps => ({
  repo,
  jobs,
  hasBlob,
  putBlob,
  deleteBlob,
  ...over,
});

const makeBackup = () => exportLibrary({ repo, readBlob: getBlob }, EXPORTED_AT);

/** A library, backed up, and then this device emptied. */
async function backedUp(): Promise<Library & { file: Blob }> {
  const library = await seedLibrary();
  const { file } = await makeBackup();
  await wipe();
  return { ...library, file };
}

const sortById = <T extends { id: string }>(rows: T[]): T[] =>
  [...rows].sort((a, b) => a.id.localeCompare(b.id));
const cardsNow = async (): Promise<Card[]> => sortById(await db.cards.toArray());
const modeNames = async (): Promise<string[]> =>
  (await db.modes.toArray()).map((m) => m.name).sort();

async function pictures(): Promise<Record<string, number[]>> {
  const out: Record<string, number[]> = {};
  const rows = (await db.blobs.toArray()).sort((a, b) => a.key.localeCompare(b.key));
  for (const row of rows) out[row.key] = [...new Uint8Array(await row.data.arrayBuffer())];
  return out;
}

// ─── Archives by hand ────────────────────────────────────────────────────────

interface Entry {
  name: string;
  data: Bytes;
  deflated?: Bytes;
  size?: number;
  crc?: number;
}

function pack(entries: readonly Entry[]): Blob {
  const plan = planArchive(
    entries.map((e) => ({
      name: e.name,
      crc: e.crc ?? crc32(e.data),
      size: e.size ?? e.data.length,
      storedSize: (e.deflated ?? e.data).length,
      method: e.deflated ? METHOD_DEFLATE : METHOD_STORE,
      modifiedAt: EXPORTED_AT,
    })),
  );
  const parts = entries.flatMap((e, i): BlobPart[] => [
    must(plan.headers[i]),
    e.deflated ?? e.data,
  ]);
  return new Blob([...parts, plan.trailer]);
}

async function unpack(file: Blob): Promise<Map<string, Bytes>> {
  const archive = new Uint8Array(await file.arrayBuffer());
  const files = new Map<string, Bytes>();
  for (const entry of readArchive(archive)) {
    const local = archive.subarray(entry.offset, entry.offset + LOCAL_HEADER);
    const start = dataOffset(entry, local, archive.length);
    files.set(entry.name, archive.slice(start, start + entry.storedSize));
  }
  return files;
}

async function deflate(data: Bytes): Promise<Bytes> {
  const stream = new Blob([data]).stream().pipeThrough(new CompressionStream('deflate-raw'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

const bundleOf = (files: Map<string, Bytes>): ExportBundle =>
  JSON.parse(new TextDecoder().decode(files.get('kindling.json'))) as ExportBundle;

async function tamper(
  file: Blob,
  edit: (bundle: ExportBundle, files: Map<string, Bytes>) => void,
): Promise<Blob> {
  const files = await unpack(file);
  const bundle = bundleOf(files);
  edit(bundle, files);
  files.set('kindling.json', encode(JSON.stringify(bundle)));
  return pack([...files].map(([name, data]) => ({ name, data })));
}

async function expectRefused(
  file: Blob,
  reason: RegExp,
  over: Partial<RestoreDeps> = {},
): Promise<void> {
  const outcome = await restoreLibrary(file, deps(over));
  expect(outcome).toEqual({ ok: false, reason: expect.stringMatching(reason) });
  expect(await db.cards.count()).toBe(0);
  expect(await db.blobs.count()).toBe(0);
}

// ─── Round trip ──────────────────────────────────────────────────────────────

describe('export and restore (§9.4)', () => {
  it('restores every card, board, mode and picture exactly as they were', async () => {
    const library = await seedLibrary();
    const cards = await cardsNow();
    const boards = sortById(await db.boards.toArray());
    const before = await pictures();
    const names = await modeNames();
    const { file, skipped } = await makeBackup();
    expect(skipped).toEqual([]);

    // Another device: empty, with seeded modes of its own under other ids.
    await wipe();
    await seedModes();
    expect(await restoreLibrary(file, deps())).toEqual({ ok: true });

    expect(await cardsNow()).toEqual(cards);
    expect(sortById(await db.boards.toArray())).toEqual(boards);
    expect(await pictures()).toEqual(before);
    expect(await modeNames()).toEqual(names);
    expect((await db.modes.toArray()).find((m) => m.name === 'Weekend')).toEqual(library.weekend);
  });

  it('writes the same bytes for the same library', async () => {
    await seedLibrary();
    const a = new Uint8Array(await (await makeBackup()).file.arrayBuffer());
    const b = new Uint8Array(await (await makeBackup()).file.arrayBuffer());
    expect(a).toEqual(b);
  });

  it('is a plain ZIP: kindling.json first, then the pictures under images/', async () => {
    const { shared } = await seedLibrary();
    const files = await unpack((await makeBackup()).file);
    const names = [...files.keys()];
    expect(names[0]).toBe('kindling.json');
    expect(names.slice(1).every((n) => n.startsWith('images/'))).toBe(true);

    const bundle = bundleOf(files);
    expect(bundle).toMatchObject({
      format: 'kindling.export',
      version: BUNDLE_VERSION,
      exportedAt: EXPORTED_AT,
    });
    expect(bundle.images[`${shared.id}/orig`]).toEqual({
      path: `images/${shared.id}/orig.png`,
      mime: 'image/png',
      bytes: 10,
    });
    expect(files.has(`images/${shared.id}/orig.png`)).toBe(true);
  });

  it('fills the fields an old row predates, so a bundle does not lean on defaults', async () => {
    const { openCount: _openCount, visualLocked: _visualLocked, ...old } = quoteCard();
    await db.cards.put(old as Card);
    const [card] = bundleOf(await unpack((await makeBackup()).file)).cards;
    expect(card).toMatchObject({ openCount: 0, visualLocked: false });
  });

  it('leaves out a picture the browser evicted, and still restores its card', async () => {
    const { og } = await seedLibrary();
    await deleteBlob(`${og.id}/grid-k1`);
    const cards = await cardsNow();
    const { file } = await makeBackup();
    expect(Object.keys(bundleOf(await unpack(file)).images)).not.toContain(`${og.id}/grid-k1`);

    await wipe();
    expect(await restoreLibrary(file, deps())).toEqual({ ok: true });
    expect(await cardsNow()).toEqual(cards);
  });

  it('stores an original as durable and every derived variant as evictable (ADR 0003)', async () => {
    const { file, shared, og } = await backedUp();
    const tiers: Record<string, boolean> = {};
    const outcome = await restoreLibrary(
      file,
      deps({
        putBlob: async (key, data, opts) => {
          tiers[key] = opts.durable;
          await putBlob(key, data, opts);
        },
      }),
    );
    expect(outcome).toEqual({ ok: true });
    expect(tiers).toEqual({
      [`${shared.id}/orig`]: true,
      [`${shared.id}/grid-k1`]: false,
      [`${shared.id}/detail-k1`]: false,
      [`${og.id}/grid-k1`]: false,
    });
  });

  it('queues variants and OCR for restored originals, and nothing that could change a visual', async () => {
    const { file, shared } = await backedUp();
    await restoreLibrary(file, deps());
    const queued = (await db.jobs.toArray())
      .map((j) => `${j.cardId === shared.id ? 'shared' : j.cardId}:${j.kind}`)
      .sort();
    expect(queued).toEqual(['shared:derive-variants', 'shared:ocr']);
  });

  it('accepts a backup unzipped and zipped again: in a folder, deflated, beside __MACOSX', async () => {
    const { shared } = await seedLibrary();
    const cards = await cardsNow();
    const files = await unpack((await makeBackup()).file);
    await wipe();

    const json = must(files.get('kindling.json'));
    const entries: Entry[] = [
      { name: '__MACOSX/Kindling backup/._kindling.json', data: bytes([0, 5, 22, 7]) },
      { name: 'Kindling backup/kindling.json', data: json, deflated: await deflate(json) },
      ...[...files]
        .filter(([name]) => name !== 'kindling.json')
        .map(([name, data]) => ({ name: `Kindling backup/${name}`, data })),
    ];
    expect(await restoreLibrary(pack(entries), deps())).toEqual({ ok: true });
    expect(await cardsNow()).toEqual(cards);
    expect(await hasBlob(`${shared.id}/orig`)).toBe(true);
  });
});

// ─── Into a library that is not empty ────────────────────────────────────────

describe('restoring into a library that is not empty', () => {
  it('keeps a copy changed here after the backup', async () => {
    const { quote } = await seedLibrary();
    const { file } = await makeBackup();
    await db.cards.update(quote.id, { title: 'Changed here', updatedAt: T0 + 1 });
    expect(await restoreLibrary(file, deps())).toEqual({ ok: true });
    expect((await db.cards.get(quote.id))?.title).toBe('Changed here');
  });

  it('replaces a copy older than the backup', async () => {
    const { file, quote } = await backedUp();
    await db.cards.put({ ...quote, title: 'An older copy', updatedAt: T0 - 1 });
    expect(await restoreLibrary(file, deps())).toEqual({ ok: true });
    expect((await db.cards.get(quote.id))?.title).toBe('On caching');
  });

  it('leaves a card deleted here after the backup deleted', async () => {
    const { quote } = await seedLibrary();
    const { file } = await makeBackup();
    await db.cards.update(quote.id, { deletedAt: T0 + 5, updatedAt: T0 + 5 });
    expect(await restoreLibrary(file, deps())).toEqual({ ok: true });
    expect(await repo.getCard(quote.id)).toBeUndefined();
  });

  it('writes nothing when the same backup is restored twice', async () => {
    const { file } = await backedUp();
    await restoreLibrary(file, deps());
    const cards = await cardsNow();
    const blobs = await pictures();
    const outbox = await db.outbox.count();

    expect(await restoreLibrary(file, deps())).toEqual({ ok: true });
    expect(await cardsNow()).toEqual(cards);
    expect(await pictures()).toEqual(blobs);
    expect(await db.outbox.count()).toBe(outbox);
  });

  it('deletes the variants only a replaced copy named, and never an original', async () => {
    const id = newId();
    await repo.putCard(imageCard('shared', { id, updatedAt: T0 }, 'new'));
    await putBlob(`${id}/orig`, png(1), { durable: true, mime: 'image/png' });
    await putBlob(`${id}/grid-new`, webp(5), { durable: false, mime: 'image/webp' });
    const { file } = await makeBackup();
    await wipe();

    await repo.putCard(imageCard('shared', { id, updatedAt: T0 - 10 }, 'old'));
    await putBlob(`${id}/orig`, png(1), { durable: true, mime: 'image/png' });
    await putBlob(`${id}/grid-old`, webp(6), { durable: false, mime: 'image/webp' });
    await putBlob(`${id}/detail-old`, webp(7), { durable: false, mime: 'image/webp' });

    expect(await restoreLibrary(file, deps())).toEqual({ ok: true });
    expect(Object.keys(await pictures())).toEqual([`${id}/grid-new`, `${id}/orig`]);
  });

  it('never deletes an original, even one the newer copy no longer names', async () => {
    const id = newId();
    await repo.putCard(imageCard('og', { id, updatedAt: T0 }, 'new'));
    await putBlob(`${id}/grid-new`, webp(5), { durable: false, mime: 'image/webp' });
    const { file } = await makeBackup();
    await wipe();

    // Here, an older copy: the screenshot the card held before a picture replaced it.
    await repo.putCard(imageCard('shared', { id, updatedAt: T0 - 10 }, 'old'));
    await putBlob(`${id}/orig`, png(1), { durable: true, mime: 'image/png' });
    await putBlob(`${id}/grid-old`, webp(6), { durable: false, mime: 'image/webp' });

    expect(await restoreLibrary(file, deps())).toEqual({ ok: true });
    expect(Object.keys(await pictures())).toEqual([`${id}/grid-new`, `${id}/orig`]);
  });

  it('removes pictures it stored for a card this device holds in a newer copy', async () => {
    const { og } = await seedLibrary();
    const { file } = await makeBackup();
    await wipe();
    await repo.putCard(imageCard('og', { id: og.id, updatedAt: T0 + 1 }, 'here'));
    await putBlob(`${og.id}/grid-here`, webp(8), { durable: false, mime: 'image/webp' });

    expect(await restoreLibrary(file, deps())).toEqual({ ok: true });
    expect(await hasBlob(`${og.id}/grid-k1`)).toBe(false);
    expect(await hasBlob(`${og.id}/grid-here`)).toBe(true);
  });
});

// ─── Refusals ────────────────────────────────────────────────────────────────

describe('a restore refuses, and writes nothing, when the file is', () => {
  it('not a ZIP', async () => {
    await expectRefused(
      new Blob([encode('hello, not an archive')]),
      /not a backup Kindling can read/,
    );
  });

  it('a ZIP with no kindling.json', async () => {
    const entry = { name: 'images/a.webp', data: bytes('RIFF', [0, 0, 0, 0], 'WEBP') };
    await expectRefused(pack([entry]), /no kindling\.json/);
  });

  it('a bundle that is not JSON', async () => {
    await expectRefused(
      pack([{ name: 'kindling.json', data: encode('{"format":') }]),
      /not valid JSON/,
    );
  });

  it('JSON that is not a backup', async () => {
    const entry = { name: 'kindling.json', data: encode('{"cards":[]}') };
    await expectRefused(pack([entry]), /not a Kindling backup/);
  });

  it('from a newer version of the app', async () => {
    const { file } = await backedUp();
    const newer = await tamper(file, (b) => {
      (b as { version: number }).version = BUNDLE_VERSION + 1;
    });
    await expectRefused(newer, /newer version/);
  });

  it('a card whose link is not http(s)', async () => {
    const { file, quote } = await backedUp();
    const tampered = await tamper(file, (b) => {
      must(b.cards.find((c) => c.id === quote.id)).url = 'javascript:alert(document.domain)';
    });
    await expectRefused(tampered, /damaged \(cards\.\d+\.url/);
  });

  it('a picture declared as SVG', async () => {
    const { file, og } = await backedUp();
    const tampered = await tamper(file, (b) => {
      (must(b.images[`${og.id}/grid-k1`]) as { mime: string }).mime = 'image/svg+xml';
    });
    await expectRefused(tampered, /damaged \(images\./);
  });

  it('a picture no card names', async () => {
    const { file } = await backedUp();
    const key = `${newId()}/grid-stray`;
    const tampered = await tamper(file, (b, files) => {
      b.images[key] = { path: `images/${key}.webp`, mime: 'image/webp', bytes: 4 };
      files.set(`images/${key}.webp`, bytes('RIFF'));
    });
    await expectRefused(tampered, /belongs to no card/);
  });

  it("a card naming a picture in another card's storage", async () => {
    const { file, og, shared } = await backedUp();
    const tampered = await tamper(file, (b) => {
      const card = must(b.cards.find((c) => c.id === og.id));
      if (card.visual.kind === 'image') card.visual.variants.grid.key = `${shared.id}/grid-k1`;
    });
    await expectRefused(tampered, /outside its card's storage/);
  });

  it('a picture filed somewhere its key does not lead', async () => {
    const { file, og } = await backedUp();
    const tampered = await tamper(file, (b) => {
      must(b.images[`${og.id}/grid-k1`]).path = '../../escape.webp';
    });
    await expectRefused(tampered, /is filed at/);
  });

  it('missing a picture its manifest lists', async () => {
    const { file, og } = await backedUp();
    const tampered = await tamper(file, (_, files) => {
      files.delete(`images/${og.id}/grid-k1.webp`);
    });
    await expectRefused(tampered, /missing from the archive/);
  });

  it('a picture whose bytes are not what the manifest declares', async () => {
    const { file, og } = await backedUp();
    const html = encode('<!doctype html><script>alert(1)</script>');
    const tampered = await tamper(file, (b, files) => {
      files.set(`images/${og.id}/grid-k1.webp`, html);
      must(b.images[`${og.id}/grid-k1`]).bytes = html.length;
    });
    await expectRefused(tampered, /not the picture the backup describes/);
  });

  it('an entry that fails its CRC', async () => {
    const entry = { name: 'kindling.json', data: encode('{}'), crc: 1 };
    await expectRefused(pack([entry]), /kindling\.json is damaged/);
  });

  it('an entry that inflates past its declared size', async () => {
    const big = encode('a'.repeat(50_000));
    const entry = { name: 'kindling.json', data: big, deflated: await deflate(big), size: 100 };
    await expectRefused(pack([entry]), /holds more than it declares/);
  });

  it('an entry declaring more than a backup allows', async () => {
    const json = encode('{}');
    const size = 64 * 1024 * 1024 + 1;
    const entry = { name: 'kindling.json', data: json, deflated: await deflate(json), size };
    await expectRefused(pack([entry]), /larger than a backup allows/);
  });

  it('interrupted while storing pictures, and leaves none behind', async () => {
    const { file } = await backedUp();
    let calls = 0;
    await expectRefused(file, /could not be restored/, {
      putBlob: async (key, data, opts) => {
        calls += 1;
        if (calls === 3) throw new Error('disk on fire');
        await putBlob(key, data, opts);
      },
    });
  });

  it('too large for the space left, and says so', async () => {
    const { file } = await backedUp();
    await expectRefused(file, /does not have room/, {
      putBlob: async () => {
        throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
      },
    });
  });

  it('failed while writing rows, and removes the pictures it stored', async () => {
    const { file } = await backedUp();
    const failing = Object.assign(Object.create(repo), {
      importRows: async () => {
        throw new Error('transaction aborted');
      },
    });
    await expectRefused(file, /could not be restored/, { repo: failing });
  });
});

// ─── The merge policy, pure ──────────────────────────────────────────────────

describe('the merge policy', () => {
  const ids = Array.from({ length: 10 }, () => newId());
  const template = quoteCard();
  const copies = fc
    .uniqueArray(fc.record({ slot: fc.nat(ids.length - 1), updatedAt: fc.nat(4) }), {
      selector: (r) => r.slot,
      maxLength: ids.length,
    })
    .map((rows) =>
      rows.map(({ slot, updatedAt }): Card => ({ ...template, id: must(ids[slot]), updatedAt })),
    );

  const stored = (cards: readonly Card[]): StoredRows => ({
    cards: new Map(cards.map((c) => [c.id, c])),
    boards: new Map(),
    modes: [],
  });
  const toWrite = (incoming: Card[], here: readonly Card[]): Card[] =>
    planMerge({ cards: incoming, boards: [], modes: [] }, stored(here)).cards;
  const apply = (here: readonly Card[], written: readonly Card[]): Card[] => {
    const rows = new Map(here.map((c) => [c.id, c]));
    for (const c of written) rows.set(c.id, c);
    return [...rows.values()];
  };

  it('writes a row only when it is newer than the stored copy, or there is none', () => {
    fc.assert(
      fc.property(copies, copies, (incoming, here) => {
        const current = new Map(here.map((c) => [c.id, c.updatedAt]));
        const newer = incoming.filter((c) => c.updatedAt > (current.get(c.id) ?? -1));
        expect(toWrite(incoming, here)).toEqual(newer);
      }),
    );
  });

  it('finds nothing to write the second time', () => {
    fc.assert(
      fc.property(copies, copies, (incoming, here) => {
        expect(toWrite(incoming, apply(here, toWrite(incoming, here)))).toEqual([]);
      }),
    );
  });

  it("converges: two devices restoring each other's backups agree on every row's version", () => {
    fc.assert(
      fc.property(copies, copies, (a, b) => {
        const versions = (rows: readonly Card[]) => new Map(rows.map((c) => [c.id, c.updatedAt]));
        expect(versions(apply(a, toWrite(b, a)))).toEqual(versions(apply(b, toWrite(a, b))));
      }),
    );
  });

  const mode = (over: Partial<Mode>): Mode =>
    Mode.parse({
      id: newId(),
      createdAt: T0,
      updatedAt: T0,
      deletedAt: LIVE,
      name: 'Weekend',
      palette: { ground: '#0b0b0f', ink: '#f0ece4', accent: '#f2c14e' },
      tagWeights: {},
      filters: { boardIds: [], anyKeywords: [], hasNote: null, hasUrl: null },
      weights: { affinity: 0, staleness: 1, quality: 0, jitter: 0.05, lambda: 0.65 },
      isSeeded: false,
      seedRevision: 0,
      ...over,
    });
  const modesToWrite = (incoming: Mode[], here: Mode[]): Mode[] =>
    planMerge(
      { cards: [], boards: [], modes: incoming },
      { cards: new Map(), boards: new Map(), modes: here },
    ).modes;

  it("keeps this device's seeded modes, deleted or not, over a backup's", () => {
    const wander = mode({ name: 'Wander', isSeeded: true });
    expect(
      modesToWrite([mode({ name: 'Wander', isSeeded: true, updatedAt: T0 + 9 })], [wander]),
    ).toEqual([]);
    const deleted = mode({ name: 'Skim', isSeeded: true, deletedAt: T0 });
    expect(modesToWrite([mode({ name: 'Skim', isSeeded: true })], [deleted])).toEqual([]);
  });

  it('renames a mode whose name a different mode here already has', () => {
    const here = [mode({ name: 'Weekend' }), mode({ name: 'weekend 2' })];
    expect(modesToWrite([mode({ name: 'WEEKEND' })], here).map((m) => m.name)).toEqual([
      'WEEKEND 3',
    ]);
  });

  it('renames within the name limit', () => {
    const long = 'A mode with a name forty characters long';
    expect(long).toHaveLength(40);
    const [renamed] = modesToWrite([mode({ name: long })], [mode({ name: long })]);
    expect(renamed?.name).toBe('A mode with a name forty characters lo 2');
  });

  it("does not let a deleted mode of the user's hold its name", () => {
    const [restored] = modesToWrite([mode({})], [mode({ deletedAt: T0 })]);
    expect(restored?.name).toBe('Weekend');
  });

  it('renames the second of two restored modes sharing a name', () => {
    const names = modesToWrite([mode({ name: 'Focus' }), mode({ name: 'Focus' })], []).map(
      (m) => m.name,
    );
    expect(names).toEqual(['Focus', 'Focus 2']);
  });

  it('updates a mode by id, keeping its own name', () => {
    const here = mode({});
    const [updated] = modesToWrite(
      [{ ...here, updatedAt: T0 + 1, tagWeights: { garden: 1 } }],
      [here],
    );
    expect(updated).toMatchObject({ name: 'Weekend', tagWeights: { garden: 1 } });
  });
});

describe('a backup from an earlier version of the app', () => {
  it('restores a version 1 bundle, whose modes have no seedName', async () => {
    const { file, weekend } = await backedUp();
    const v1 = await tamper(file, (b) => {
      (b as { version: number }).version = 1;
      for (const m of b.modes) Reflect.deleteProperty(m, 'seedName');
    });
    expect(await restoreLibrary(v1, deps())).toEqual({ ok: true });
    expect(await modeNames()).toEqual(['Build', 'Learn', 'Skim', 'Wander', 'Weekend']);
    expect(must(await db.modes.get(weekend.id)).seedName).toBeNull();
  });
});

// ─── What a restore trusts ───────────────────────────────────────────────────

describe('the formats a restore trusts', () => {
  it('accepts only http and https for a link or a remote image', () => {
    for (const url of [
      'javascript:alert(1)',
      ' javascript:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      'file:///etc/passwd',
    ]) {
      expect(() => quoteCard({ url })).toThrow();
    }
    const og = imageCard('og');
    const visual = { ...og.visual, remoteUrl: 'data:image/png;base64,AAAA' } as Card['visual'];
    expect(() => quoteCard({ ...og, visual })).toThrow();
    expect(quoteCard({ url: 'HTTPS://example.com/x' }).url).toBe('HTTPS://example.com/x');
  });

  it('recognises each picture type a backup carries by its bytes, and nothing else', () => {
    const cases: [Uint8Array, string | null][] = [
      [bytes([0xff, 0xd8, 0xff, 0xe0]), 'image/jpeg'],
      [bytes([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), 'image/png'],
      [bytes('GIF89a'), 'image/gif'],
      [bytes('RIFF', [1, 0, 0, 0], 'WEBPVP8 '), 'image/webp'],
      [bytes('BM', [0, 0]), 'image/bmp'],
      [bytes([0, 0, 0, 28], 'ftypavif'), 'image/avif'],
      [bytes([0, 0, 0, 28], 'ftypheic'), 'image/heic'],
      [bytes([0, 0, 0, 28], 'ftypmif1'), 'image/heif'],
      [bytes('<svg xmlns="http://www.w3.org/2000/svg">'), null],
      [bytes('<!doctype html><script>'), null],
      [bytes('RIFF', [1, 0, 0, 0], 'WAVEfmt '), null],
      [new Uint8Array(), null],
    ];
    for (const [head, mime] of cases) expect(sniffImage(head)).toBe(mime);
  });

  it('matches AVIF and HEIF to one another, since encoders vary the brand', () => {
    expect(sniffMatches(bytes([0, 0, 0, 28], 'ftypmif1'), 'image/avif')).toBe(true);
    expect(sniffMatches(bytes([0xff, 0xd8, 0xff]), 'image/png')).toBe(false);
  });

  it("keeps a picture's key inside its own card's storage", () => {
    const id = newId();
    expect(isCardScoped({ id }, `${id}/grid-3k2`)).toBe(true);
    for (const key of [
      `${newId()}/grid-1`,
      `${id}/../x`,
      `${id}/..`,
      `${id}/a/b`,
      `${id}/`,
      `${id}grid`,
      `x/${id}/grid`,
    ]) {
      expect(isCardScoped({ id }, key)).toBe(false);
    }
  });
});
