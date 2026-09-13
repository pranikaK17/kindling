import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  type ArchiveEntry,
  LOCAL_HEADER,
  METHOD_DEFLATE,
  METHOD_STORE,
  ZipError,
  crc32,
  dataOffset,
  planArchive,
  readArchive,
} from '@/core/algo/zip';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

const MODIFIED = Date.UTC(2026, 8, 13, 12, 30, 44);
const text = (s: string): Uint8Array => new TextEncoder().encode(s);

function concat(parts: readonly Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

interface File {
  name: string;
  data: Uint8Array;
  /** Present for a DEFLATE entry: the stored, compressed bytes. */
  deflated?: Uint8Array;
}

function build(files: readonly File[]): Uint8Array {
  const entries: ArchiveEntry[] = files.map((f) => ({
    name: f.name,
    crc: crc32(f.data),
    size: f.data.length,
    storedSize: (f.deflated ?? f.data).length,
    method: f.deflated ? METHOD_DEFLATE : METHOD_STORE,
    modifiedAt: MODIFIED,
  }));
  const plan = planArchive(entries);
  const archive = concat([
    ...files.flatMap((f, i) => [plan.headers[i] as Uint8Array, f.deflated ?? f.data]),
    plan.trailer,
  ]);
  expect(archive.length).toBe(plan.size);
  return archive;
}

async function pipe(bytes: Uint8Array, transform: TransformStream): Promise<Uint8Array> {
  const stream = new Blob([bytes.slice()]).stream().pipeThrough(transform);
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/** Read every entry back, inflating and checking CRCs, as the import does. */
async function contents(archive: Uint8Array): Promise<Map<string, Uint8Array>> {
  const out = new Map<string, Uint8Array>();
  for (const entry of readArchive(archive)) {
    const start = dataOffset(
      entry,
      archive.subarray(entry.offset, entry.offset + LOCAL_HEADER),
      archive.length,
    );
    const stored = archive.subarray(start, start + entry.storedSize);
    const data =
      entry.method === METHOD_DEFLATE
        ? await pipe(stored, new DecompressionStream('deflate-raw'))
        : stored;
    expect(data.length).toBe(entry.size);
    expect(crc32(data)).toBe(entry.crc);
    out.set(entry.name, data);
  }
  return out;
}

/** Offset of the end record in an archive with no comment. */
const endRecord = (archive: Uint8Array): number => archive.length - 22;
const directoryStart = (archive: Uint8Array): number =>
  new DataView(archive.buffer, archive.byteOffset).getUint32(endRecord(archive) + 16, true);

const patch16 = (archive: Uint8Array, at: number, value: number): Uint8Array => {
  const copy = archive.slice();
  new DataView(copy.buffer).setUint16(at, value, true);
  return copy;
};

const has = (tool: string): boolean => {
  try {
    execFileSync('which', [tool], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
};

const names = fc.uniqueArray(fc.stringMatching(/^[a-z0-9][a-z0-9._/-]{0,40}$/), {
  minLength: 1,
  maxLength: 12,
});

describe('crc32', () => {
  it('matches the standard check value', () => {
    expect(crc32(text('123456789'))).toBe(0xcbf43926);
    expect(crc32(new Uint8Array())).toBe(0);
  });

  it('continues across chunks exactly as over the whole', () => {
    fc.assert(
      fc.property(fc.uint8Array({ maxLength: 500 }), fc.nat(), (bytes, cut) => {
        const at = bytes.length === 0 ? 0 : cut % bytes.length;
        expect(crc32(bytes.subarray(at), crc32(bytes.subarray(0, at)))).toBe(crc32(bytes));
      }),
    );
  });
});

describe('archive round trip', () => {
  it('reads back every entry it wrote, byte for byte', async () => {
    await fc.assert(
      fc.asyncProperty(
        names.chain((ns) =>
          fc.tuple(
            fc.constant(ns),
            fc.array(fc.uint8Array({ maxLength: 300 }), {
              minLength: ns.length,
              maxLength: ns.length,
            }),
          ),
        ),
        async ([ns, datas]) => {
          const files = ns.map((name, i) => ({ name, data: datas[i] as Uint8Array }));
          const back = await contents(build(files));
          expect([...back.keys()]).toEqual(ns);
          for (const f of files) expect(back.get(f.name)).toEqual(f.data);
        },
      ),
      { numRuns: 60 },
    );
  });

  it('reads DEFLATE entries beside STORE ones', async () => {
    const json = text(JSON.stringify({ cards: Array.from({ length: 50 }, (_, i) => ({ i })) }));
    const deflated = await pipe(json, new CompressionStream('deflate-raw'));
    expect(deflated.length).toBeLessThan(json.length);
    const image = new Uint8Array([0x52, 0x49, 0x46, 0x46, 1, 2, 3]);
    const back = await contents(
      build([
        { name: 'kindling.json', data: json, deflated },
        { name: 'images/a.webp', data: image },
      ]),
    );
    expect(back.get('kindling.json')).toEqual(json);
    expect(back.get('images/a.webp')).toEqual(image);
  });

  it('is byte-for-byte reproducible from the same entries', () => {
    const files = [
      { name: 'a', data: text('one') },
      { name: 'b/c', data: text('two') },
    ];
    expect(build(files)).toEqual(build(files));
  });

  it('finds the directory behind an archive comment', async () => {
    const archive = build([{ name: 'a', data: text('x') }]);
    const comment = text('#'.repeat(1000));
    const commented = concat([patch16(archive, endRecord(archive) + 20, comment.length), comment]);
    expect((await contents(commented)).get('a')).toEqual(text('x'));
  });

  it('keeps non-ASCII names', async () => {
    const back = await contents(build([{ name: 'images/café-☕.png', data: text('x') }]));
    expect([...back.keys()]).toEqual(['images/café-☕.png']);
  });
});

describe('a reader refuses what it cannot trust', () => {
  const sample = (): Uint8Array =>
    build([
      { name: 'a1', data: text('xx') },
      { name: 'a2', data: text('yy') },
    ]);

  const refuses = (archive: Uint8Array, message: RegExp): void => {
    expect(() => readArchive(archive)).toThrow(ZipError);
    expect(() => readArchive(archive)).toThrow(message);
  };

  it('bytes that are not an archive', () => {
    fc.assert(
      fc.property(fc.uint8Array({ maxLength: 400 }), (bytes) => {
        expect(() => readArchive(bytes)).toThrow(ZipError);
      }),
    );
  });

  it('a truncated archive', () => {
    const archive = sample();
    for (const cut of [1, 10, 22, 40, archive.length - 1]) {
      expect(() => readArchive(archive.subarray(0, archive.length - cut))).toThrow(ZipError);
    }
  });

  it('two entries with one name', () => {
    const archive = sample();
    // Rename a2 to a1 in both its local header and the directory.
    const copy = archive.slice();
    for (let i = 0; i < copy.length - 1; i += 1) {
      if (copy[i] === 0x61 && copy[i + 1] === 0x32) copy[i + 1] = 0x31;
    }
    refuses(copy, /appears twice/);
  });

  it('an encrypted entry', () => {
    const archive = sample();
    refuses(patch16(archive, directoryStart(archive) + 8, 0x0801), /encrypted/);
  });

  it('a compression method other than STORE or DEFLATE', () => {
    const archive = sample();
    refuses(patch16(archive, directoryStart(archive) + 10, 12), /compression method/);
  });

  it('ZIP64 markers', () => {
    const archive = sample();
    refuses(patch16(archive, endRecord(archive) + 10, 0xffff), /ZIP64/);
  });

  it('an entry whose size runs past the end', () => {
    const archive = sample();
    const copy = archive.slice();
    const v = new DataView(copy.buffer);
    v.setUint32(directoryStart(archive) + 20, 1_000_000, true);
    v.setUint32(directoryStart(archive) + 24, 1_000_000, true);
    refuses(copy, /past the end/);
  });

  it('a local header that disagrees with the directory', () => {
    const archive = sample();
    const entry = readArchive(archive)[0];
    if (!entry) throw new Error('no entry');
    const tampered = patch16(archive, entry.offset + 8, METHOD_DEFLATE);
    expect(() =>
      dataOffset(
        entry,
        tampered.subarray(entry.offset, entry.offset + LOCAL_HEADER),
        tampered.length,
      ),
    ).toThrow(/disagrees/);
  });
});

describe('a writer refuses what it cannot encode', () => {
  const entry = (over: Partial<ArchiveEntry> = {}): ArchiveEntry => ({
    name: 'a',
    crc: 0,
    size: 0,
    storedSize: 0,
    method: METHOD_STORE,
    modifiedAt: MODIFIED,
    ...over,
  });

  it('more entries than the format counts', () => {
    const many = Array.from({ length: 0xffff }, (_, i) => entry({ name: String(i) }));
    expect(() => planArchive(many)).toThrow(/at most/);
  });

  it('an entry of 4GB or more', () => {
    expect(() => planArchive([entry({ size: 2 ** 32, storedSize: 2 ** 32 })])).toThrow(/larger/);
  });

  it('an archive past 4GB in total', () => {
    const big = 2 ** 31;
    expect(() =>
      planArchive([
        entry({ name: 'a', size: big, storedSize: big }),
        entry({ name: 'b', size: big, storedSize: big }),
      ]),
    ).toThrow(/4GB/);
  });

  it('an empty or repeated name', () => {
    expect(() => planArchive([entry({ name: '' })])).toThrow(ZipError);
    expect(() => planArchive([entry(), entry()])).toThrow(/twice/);
  });
});

describe('interoperability with Info-ZIP', () => {
  it.skipIf(!has('unzip'))('unzip reads and verifies an archive this module wrote', () => {
    const dir = mkdtempSync(join(tmpdir(), 'kindling-zip-'));
    try {
      const path = join(dir, 'backup.zip');
      writeFileSync(
        path,
        build([
          { name: 'kindling.json', data: text('{"format":"kindling.export"}') },
          { name: 'images/0190/grid-1.webp', data: new Uint8Array([1, 2, 3, 250]) },
        ]),
      );
      expect(execFileSync('unzip', ['-t', path], { encoding: 'utf8' })).toMatch(/No errors/);
      expect(execFileSync('unzip', ['-p', path, 'kindling.json'], { encoding: 'utf8' })).toBe(
        '{"format":"kindling.export"}',
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.skipIf(!has('zip'))(
    'this module reads a streamed, deflated archive with data descriptors, as zip writes to a pipe',
    async () => {
      const dir = mkdtempSync(join(tmpdir(), 'kindling-zip-'));
      try {
        const json = JSON.stringify({ words: Array.from({ length: 400 }, (_, i) => `w${i % 7}`) });
        writeFileSync(join(dir, 'kindling.json'), json);
        writeFileSync(join(dir, 'image.bin'), new Uint8Array([9, 8, 7, 6, 5]));
        execFileSync('sh', ['-c', 'zip -q -X - kindling.json image.bin | cat > out.zip'], {
          cwd: dir,
        });
        const archive = new Uint8Array(readFileSync(join(dir, 'out.zip')));
        const entries = readArchive(archive);
        expect(entries.find((e) => e.name === 'kindling.json')?.method).toBe(METHOD_DEFLATE);
        const back = await contents(archive);
        expect(new TextDecoder().decode(back.get('kindling.json'))).toBe(json);
        expect(back.get('image.bin')).toEqual(new Uint8Array([9, 8, 7, 6, 5]));
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );
});
