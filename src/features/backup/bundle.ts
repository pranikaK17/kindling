import {
  BackupImageMime,
  type Card,
  type ExportBundle,
  type Id,
  isReplaceable,
} from '@/core/db/models';
import { cardKeyPrefix } from '@/core/storage/keys';

/**
 * What a §9.4 backup holds, and the rules an archive must meet before any of it
 * is written (ADR 0011). Pure: reading and writing are in export.ts and
 * restore.ts.
 */

/** The bundle's name in the archive, beside the `images/` folder. */
export const BUNDLE_FILE = 'kindling.json';

const IMAGE_DIR = 'images/';

const EXTENSION: Readonly<Record<BackupImageMime, string>> = {
  'image/webp': 'webp',
  'image/avif': 'avif',
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/gif': 'gif',
  'image/bmp': 'bmp',
  'image/heic': 'heic',
  'image/heif': 'heif',
};

/** A key's part after the card's prefix, as the save path and the pipeline mint it. */
const KEY_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;

/** Every blob key a card's visual names, original first. */
export function namedKeys(card: Pick<Card, 'visual'>): string[] {
  const { visual } = card;
  if (visual.kind !== 'image') return [];
  const keys = [visual.originalKey, visual.variants.grid.key, visual.variants.detail?.key];
  return [...new Set(keys.filter((k): k is string => typeof k === 'string'))];
}

/**
 * Whether `key` lies under the card's own prefix. A key outside it would let
 * one card in a backup plant bytes under another card's picture, and would
 * escape the prefix sweep that deletes a card's blobs.
 */
export function isCardScoped(card: Pick<Card, 'id'>, key: string): boolean {
  const prefix = cardKeyPrefix(card.id);
  return key.startsWith(prefix) && KEY_NAME.test(key.slice(prefix.length));
}

/**
 * Whether the bytes under `key` are irreplaceable, and so durable: the
 * original, from a source that cannot be fetched again. The same predicate the
 * save path routes by (ADR 0003); every derived variant is evictable.
 */
export function isDurableKey(card: Pick<Card, 'visual'>, key: string): boolean {
  const { visual } = card;
  return visual.kind === 'image' && key === visual.originalKey && !isReplaceable(visual.source);
}

export const imagePath = (key: string, mime: BackupImageMime): string =>
  `${IMAGE_DIR}${key}.${EXTENSION[mime]}`;

// ─── What the bytes are ──────────────────────────────────────────────────────

/** Enough leading bytes to recognise every type a backup carries. */
export const SNIFF_BYTES = 16;

/** Major brands of the ISO media container that mark a still image. */
const ISOBMFF_IMAGE_BRANDS = new Set([
  'avif',
  'avis',
  'heic',
  'heix',
  'hevc',
  'hevx',
  'heim',
  'heis',
  'mif1',
  'msf1',
]);

const ISOBMFF = new Set<BackupImageMime>(['image/avif', 'image/heic', 'image/heif']);

const ascii = (head: Uint8Array, at: number, s: string): boolean =>
  [...s].every((c, i) => head[at + i] === c.charCodeAt(0));

/** What leading bytes are, among the types a backup may carry. */
export function sniffImage(head: Uint8Array): BackupImageMime | null {
  if (head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return 'image/jpeg';
  if (ascii(head, 0, '\x89PNG\r\n\x1a\n')) return 'image/png';
  if (ascii(head, 0, 'GIF87a') || ascii(head, 0, 'GIF89a')) return 'image/gif';
  if (ascii(head, 0, 'RIFF') && ascii(head, 8, 'WEBP')) return 'image/webp';
  if (ascii(head, 0, 'BM')) return 'image/bmp';
  if (ascii(head, 4, 'ftyp')) {
    const brand = String.fromCharCode(...head.subarray(8, 12));
    if (brand === 'avif' || brand === 'avis') return 'image/avif';
    if (brand === 'mif1' || brand === 'msf1') return 'image/heif';
    if (ISOBMFF_IMAGE_BRANDS.has(brand)) return 'image/heic';
  }
  return null;
}

/**
 * Whether leading bytes are the declared type. AVIF, HEIC and HEIF share one
 * container, and encoders disagree about which major brand to write, so those
 * three match one another.
 */
export function sniffMatches(head: Uint8Array, mime: BackupImageMime): boolean {
  const sniffed = sniffImage(head);
  return sniffed === mime || (sniffed !== null && ISOBMFF.has(sniffed) && ISOBMFF.has(mime));
}

/** The type to record for stored bytes: the declared one if the bytes agree, else what they are. */
export function imageMime(head: Uint8Array, declared: string): BackupImageMime | null {
  const parsed = BackupImageMime.safeParse(declared);
  return parsed.success && sniffMatches(head, parsed.data) ? parsed.data : sniffImage(head);
}

// ─── Consistency ─────────────────────────────────────────────────────────────

/**
 * Everything wrong with a parsed bundle against the archive's entry names,
 * relative to the bundle's folder. Empty means every picture belongs to the
 * card that names it, inside that card's storage, at the path its key derives.
 */
export function bundleProblems(bundle: ExportBundle, archived: ReadonlySet<string>): string[] {
  const problems: string[] = [];
  const repeats = (label: string, ids: readonly string[]): void => {
    if (new Set(ids).size !== ids.length) problems.push(`two ${label} share an id`);
  };
  repeats(
    'cards',
    bundle.cards.map((c) => c.id),
  );
  repeats(
    'boards',
    bundle.boards.map((b) => b.id),
  );
  repeats(
    'modes',
    bundle.modes.map((m) => m.id),
  );

  const owners = new Map<string, Id>();
  for (const card of bundle.cards) {
    for (const key of namedKeys(card)) {
      if (!Object.hasOwn(bundle.images, key)) continue;
      if (isCardScoped(card, key)) owners.set(key, card.id);
      else problems.push(`${key} lies outside its card's storage`);
    }
  }

  for (const [key, image] of Object.entries(bundle.images)) {
    if (!owners.has(key)) problems.push(`${key} belongs to no card`);
    else if (image.path !== imagePath(key, image.mime))
      problems.push(`${key} is filed at ${image.path}`);
    else if (!archived.has(image.path)) problems.push(`${image.path} is missing from the archive`);
  }
  return problems;
}
