/**
 * The ZIP container for the §9.4 backup: one archive holding the JSON bundle
 * and its image folder (ADR 0011).
 *
 * Bytes in, bytes out. Compression belongs to the caller, through
 * `DecompressionStream`; this file only encodes and decodes the container.
 *
 * Writes STORE only: the images are already WebP, JPEG or PNG, and deflating
 * them again costs time for almost nothing. Reads STORE and DEFLATE, so an
 * archive a person unzipped and zipped again on their laptop still imports.
 *
 * No ZIP64, so an archive holds under 4GB and at most 65,534 entries (65,535
 * is ZIP64's marker). A library too large for that is refused rather than
 * written corrupt.
 */

export const METHOD_STORE = 0;
export const METHOD_DEFLATE = 8;

const LOCAL_SIG = 0x04034b50;
const CENTRAL_SIG = 0x02014b50;
const END_SIG = 0x06054b50;

/** Fixed part of a local file header. */
export const LOCAL_HEADER = 30;
const CENTRAL_HEADER = 46;
const END_RECORD = 22;

const MAX_U16 = 0xffff;
const MAX_U32 = 0xffffffff;

/** Trailing bytes that can hold the end record: its fixed part plus the longest comment. */
export const TAIL_BYTES = END_RECORD + MAX_U16;

/** 2.0: the version that introduced DEFLATE. */
const VERSION = 20;
const FLAG_ENCRYPTED = 0x0001;
const FLAG_UTF8 = 0x0800;

export class ZipError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ZipError';
  }
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const view = (bytes: Uint8Array): DataView =>
  new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

// ─── CRC-32 ──────────────────────────────────────────────────────────────────

let table: Uint32Array | null = null;

function crcTable(): Uint32Array {
  if (table) return table;
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  table = t;
  return t;
}

/** CRC-32 (IEEE 802.3). Pass the previous result to continue over the next chunk. */
export function crc32(bytes: Uint8Array, previous = 0): number {
  const t = crcTable();
  let c = (previous ^ MAX_U32) >>> 0;
  for (let i = 0; i < bytes.length; i += 1) {
    c = (t[(c ^ (bytes[i] ?? 0)) & 0xff] ?? 0) ^ (c >>> 8);
  }
  return (c ^ MAX_U32) >>> 0;
}

/**
 * MS-DOS date and time, in UTC. The format has no zone; UTC keeps an archive's
 * bytes a function of its contents rather than of the exporting device's zone.
 */
export function dosDateTime(ms: number): { time: number; date: number } {
  const d = new Date(ms);
  const year = Math.min(Math.max(d.getUTCFullYear(), 1980), 2107);
  return {
    time: (d.getUTCHours() << 11) | (d.getUTCMinutes() << 5) | (d.getUTCSeconds() >> 1),
    date: ((year - 1980) << 9) | ((d.getUTCMonth() + 1) << 5) | d.getUTCDate(),
  };
}

// ─── Writing ─────────────────────────────────────────────────────────────────

export interface ArchiveEntry {
  name: string;
  crc: number;
  /** Uncompressed length. */
  size: number;
  /** Length as stored in the archive; equal to `size` for STORE. */
  storedSize: number;
  method: number;
  modifiedAt: number;
}

export interface ArchivePlan {
  /** One local header per entry, each to be followed by that entry's stored bytes. */
  headers: Uint8Array<ArrayBuffer>[];
  /** The central directory and end record, written after the last entry's bytes. */
  trailer: Uint8Array<ArrayBuffer>;
  /** Length of the whole archive. */
  size: number;
}

/**
 * Every header of an archive, given what each entry holds.
 *
 * The caller writes `headers[i]`, then entry i's bytes, for each entry, then
 * `trailer`. Keeping the bytes out of this function is what lets the export
 * compose an archive from Blobs it never copies into memory.
 */
export function planArchive(entries: readonly ArchiveEntry[]): ArchivePlan {
  if (entries.length > MAX_U16 - 1) {
    throw new ZipError(`an archive holds at most ${MAX_U16 - 1} entries`);
  }

  const names = entries.map((e) => encoder.encode(e.name));
  const seen = new Set<string>();
  const headers: Uint8Array<ArrayBuffer>[] = [];
  const offsets: number[] = [];
  let offset = 0;

  entries.forEach((entry, i) => {
    const name = names[i] as Uint8Array;
    if (name.length === 0 || name.length > MAX_U16) throw new ZipError('an entry needs a name');
    if (seen.has(entry.name)) throw new ZipError(`${entry.name} appears twice`);
    seen.add(entry.name);
    if (entry.size > MAX_U32 || entry.storedSize > MAX_U32 - 1) {
      throw new ZipError(`${entry.name} is larger than an archive entry can be`);
    }
    if (offset > MAX_U32 - 1) throw new ZipError('the archive would be larger than 4GB');

    offsets.push(offset);
    const header = new Uint8Array(LOCAL_HEADER + name.length);
    const v = view(header);
    const { time, date } = dosDateTime(entry.modifiedAt);
    v.setUint32(0, LOCAL_SIG, true);
    v.setUint16(4, VERSION, true);
    v.setUint16(6, FLAG_UTF8, true);
    v.setUint16(8, entry.method, true);
    v.setUint16(10, time, true);
    v.setUint16(12, date, true);
    v.setUint32(14, entry.crc, true);
    v.setUint32(18, entry.storedSize, true);
    v.setUint32(22, entry.size, true);
    v.setUint16(26, name.length, true);
    header.set(name, LOCAL_HEADER);
    headers.push(header);
    offset += header.length + entry.storedSize;
  });

  const directoryLength = names.reduce((n, name) => n + CENTRAL_HEADER + name.length, 0);
  if (offset + directoryLength > MAX_U32 - 1) {
    throw new ZipError('the archive would be larger than 4GB');
  }

  const trailer = new Uint8Array(directoryLength + END_RECORD);
  const v = view(trailer);
  let p = 0;
  entries.forEach((entry, i) => {
    const name = names[i] as Uint8Array;
    const { time, date } = dosDateTime(entry.modifiedAt);
    v.setUint32(p, CENTRAL_SIG, true);
    v.setUint16(p + 4, VERSION, true);
    v.setUint16(p + 6, VERSION, true);
    v.setUint16(p + 8, FLAG_UTF8, true);
    v.setUint16(p + 10, entry.method, true);
    v.setUint16(p + 12, time, true);
    v.setUint16(p + 14, date, true);
    v.setUint32(p + 16, entry.crc, true);
    v.setUint32(p + 20, entry.storedSize, true);
    v.setUint32(p + 24, entry.size, true);
    v.setUint16(p + 28, name.length, true);
    v.setUint32(p + 42, offsets[i] as number, true);
    trailer.set(name, p + CENTRAL_HEADER);
    p += CENTRAL_HEADER + name.length;
  });

  v.setUint32(p, END_SIG, true);
  v.setUint16(p + 8, entries.length, true);
  v.setUint16(p + 10, entries.length, true);
  v.setUint32(p + 12, directoryLength, true);
  v.setUint32(p + 16, offset, true);

  return { headers, trailer, size: offset + trailer.length };
}

// ─── Reading ─────────────────────────────────────────────────────────────────

export interface ZipEntry {
  name: string;
  method: number;
  crc: number;
  size: number;
  storedSize: number;
  /** Where the entry's local header starts. */
  offset: number;
}

export interface CentralDirectory {
  count: number;
  offset: number;
  size: number;
}

/**
 * Find the end record in the archive's last bytes (`tail`, at most
 * `TAIL_BYTES`), and with it the central directory.
 *
 * The central directory, not the local headers, is the archive's index. A
 * streaming writer, such as Info-ZIP writing to a pipe (tests/zip.test.ts),
 * puts zero sizes in local headers and the real ones in a data descriptor, so walking
 * local headers from the front cannot find the entries' ends.
 */
export function readEndOfCentralDirectory(tail: Uint8Array, fileSize: number): CentralDirectory {
  const v = view(tail);
  const tailStart = fileSize - tail.length;

  for (let i = tail.length - END_RECORD; i >= 0; i -= 1) {
    if (v.getUint32(i, true) !== END_SIG) continue;
    // The comment must run exactly to the end, which rules out a signature
    // that merely occurs inside the comment or the last entry's bytes.
    if (i + END_RECORD + v.getUint16(i + 20, true) !== tail.length) continue;

    const count = v.getUint16(i + 10, true);
    const size = v.getUint32(i + 12, true);
    const offset = v.getUint32(i + 16, true);
    if (count === MAX_U16 || size === MAX_U32 || offset === MAX_U32) {
      throw new ZipError('ZIP64 archives are not supported');
    }
    if (v.getUint16(i + 4, true) !== 0 || v.getUint16(i + 6, true) !== 0) {
      throw new ZipError('multi-part archives are not supported');
    }
    if (v.getUint16(i + 8, true) !== count) {
      throw new ZipError('multi-part archives are not supported');
    }
    if (offset + size !== tailStart + i) {
      throw new ZipError('the archive is truncated or has data after its directory');
    }
    return { count, offset, size };
  }
  throw new ZipError('this is not a ZIP archive, or it is truncated');
}

export function readCentralDirectory(
  bytes: Uint8Array,
  count: number,
  fileSize: number,
): ZipEntry[] {
  const v = view(bytes);
  const entries: ZipEntry[] = [];
  const seen = new Set<string>();
  let p = 0;

  for (let i = 0; i < count; i += 1) {
    if (p + CENTRAL_HEADER > bytes.length || v.getUint32(p, true) !== CENTRAL_SIG) {
      throw new ZipError('the archive directory is corrupt');
    }
    const flags = v.getUint16(p + 8, true);
    const method = v.getUint16(p + 10, true);
    const crc = v.getUint32(p + 16, true);
    const storedSize = v.getUint32(p + 20, true);
    const size = v.getUint32(p + 24, true);
    const nameLength = v.getUint16(p + 28, true);
    const end =
      p + CENTRAL_HEADER + nameLength + v.getUint16(p + 30, true) + v.getUint16(p + 32, true);
    const offset = v.getUint32(p + 42, true);
    if (end > bytes.length) throw new ZipError('the archive directory is corrupt');

    const name = decoder.decode(
      bytes.subarray(p + CENTRAL_HEADER, p + CENTRAL_HEADER + nameLength),
    );
    if (flags & FLAG_ENCRYPTED) throw new ZipError(`${name} is encrypted`);
    if (method !== METHOD_STORE && method !== METHOD_DEFLATE) {
      throw new ZipError(`${name} uses a compression method this app cannot read (${method})`);
    }
    if (storedSize === MAX_U32 || size === MAX_U32 || offset === MAX_U32) {
      throw new ZipError('ZIP64 archives are not supported');
    }
    if (method === METHOD_STORE && storedSize !== size) {
      throw new ZipError(`${name} has inconsistent sizes`);
    }
    if (offset + LOCAL_HEADER + storedSize > fileSize) {
      throw new ZipError(`${name} extends past the end of the archive`);
    }
    // Two entries under one name are how parser-differential attacks hide a
    // second payload: which one a reader sees depends on the reader.
    if (seen.has(name)) throw new ZipError(`${name} appears twice`);
    seen.add(name);

    entries.push({ name, method, crc, size, storedSize, offset });
    p = end;
  }
  return entries;
}

/**
 * Where an entry's stored bytes begin, from its local header (at least
 * `LOCAL_HEADER` bytes read at `entry.offset`).
 *
 * The local header's name and extra field lengths can differ from the central
 * directory's, so the offset has to come from here.
 */
export function dataOffset(entry: ZipEntry, local: Uint8Array, fileSize: number): number {
  if (local.length < LOCAL_HEADER) throw new ZipError(`${entry.name} is truncated`);
  const v = view(local);
  if (v.getUint32(0, true) !== LOCAL_SIG) throw new ZipError(`${entry.name} has no local header`);
  if (v.getUint16(8, true) !== entry.method) {
    throw new ZipError(`${entry.name} disagrees with the archive directory`);
  }
  const start = entry.offset + LOCAL_HEADER + v.getUint16(26, true) + v.getUint16(28, true);
  if (start + entry.storedSize > fileSize) {
    throw new ZipError(`${entry.name} extends past the end of the archive`);
  }
  return start;
}

/** The entries of an archive held wholly in memory. */
export function readArchive(bytes: Uint8Array): ZipEntry[] {
  const tail = bytes.subarray(Math.max(0, bytes.length - TAIL_BYTES));
  if (tail.length < END_RECORD) throw new ZipError('this is not a ZIP archive, or it is truncated');
  const directory = readEndOfCentralDirectory(tail, bytes.length);
  return readCentralDirectory(
    bytes.subarray(directory.offset, directory.offset + directory.size),
    directory.count,
    bytes.length,
  );
}
