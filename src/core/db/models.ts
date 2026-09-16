import { z } from 'zod';

/**
 * Parse, don't validate. Every value that crosses a boundary — share-target
 * payload, scraped metadata, an imported backup — is parsed into these types
 * before it is allowed near the database.
 */

// ─── Primitives ──────────────────────────────────────────────────────────────

/**
 * UUIDv7: time-sortable, so `id` doubles as a creation-order index and stays
 * stable across devices. Autoincrement keys would make the v2 sync migration
 * (§3, deferred) a rewrite rather than a migration.
 */
const UUID_ANY_VERSION = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// NOTE: not z.string().uuid() — Zod's built-in rejects version nibble 7, and
// v7 is the whole point (time-sortable). Validate shape, not version.
export const Id = z.string().regex(UUID_ANY_VERSION).brand<'Id'>();
export type Id = z.infer<typeof Id>;

/** Epoch millis. Stored as a number so IndexedDB can index and range-query it. */
export const Timestamp = z.number().int().nonnegative();

export const HexColor = z.string().regex(/^#[0-9a-f]{6}$/i);

/**
 * Tombstone sentinel.
 *
 * `deletedAt` is a number, not `number | null`, and 0 means "live". This is not
 * cosmetic: IndexedDB omits a record from an index entirely when the indexed
 * field is `null`, so with a nullable tombstone the live rows — every row that
 * matters — would be invisible to `where('deletedAt')`. A sentinel keeps the
 * hottest query in the app on an index instead of a full scan.
 */
export const LIVE = 0;

/** Epoch millis, or LIVE. */
export const DeletedAt = Timestamp;

/**
 * dHash (§7.4) as 16 lowercase hex chars = 64 bits.
 *
 * The PRD says "stored as a BigInt". That does not survive contact with the
 * platform: BigInt is not a valid IndexedDB key type, and it is not
 * JSON-serialisable, which breaks the §9.4 export guarantee. We store hex and
 * widen to BigInt only inside the comparison hot loop, where it is free.
 */
export const DHash = z.string().regex(/^[0-9a-f]{16}$/);

/** ThumbHash (§7.3), base64 of ~25 bytes. Decoded to a placeholder at paint. */
export const ThumbHash = z.string().min(1).max(64);

// ─── Visual ──────────────────────────────────────────────────────────────────

export const VisualSource = z.enum([
  'shared', // 1. shared image  — irreplaceable
  'youtube', // 2. i.ytimg.com   — refetchable
  'github', // 3. opengraph     — refetchable
  'og', // 4. scraped OG    — refetchable
  'search', // 5. Openverse     — refetchable
  'upload', // 7. user upload   — irreplaceable
]);
export type VisualSource = z.infer<typeof VisualSource>;

/**
 * Which sources we can regenerate from the network. This single predicate
 * decides whether bytes go in durable IndexedDB or in the evictable Cache API.
 */
export const REPLACEABLE_SOURCES: ReadonlySet<VisualSource> = new Set<VisualSource>([
  'youtube',
  'github',
  'og',
  'search',
]);

export const isReplaceable = (source: VisualSource): boolean => REPLACEABLE_SOURCES.has(source);

/** A stored image variant. `w`/`h` are mandatory — see CLS note on Visual. */
export const Variant = z.object({
  key: z.string().min(1),
  w: z.number().int().positive(),
  h: z.number().int().positive(),
  bytes: z.number().int().nonnegative(),
  mime: z.enum(['image/webp', 'image/avif', 'image/jpeg', 'image/png']),
});
export type Variant = z.infer<typeof Variant>;

export const QuoteTemplate = z.enum(['shout', 'field', 'essay', 'depth', 'mark', 'steps']);
export type QuoteTemplate = z.infer<typeof QuoteTemplate>;

/** F-12: template determines aspect ratio, which supplies the grid's rhythm. */
export const TEMPLATE_RATIO: Readonly<Record<QuoteTemplate, number>> = {
  shout: 1, // square, huge type
  field: 4 / 5,
  essay: 3 / 4,
  depth: 2 / 3,
  mark: 1,
  steps: 3 / 5,
};

/**
 * An absolute http(s) URL. `z.string().url()` alone accepts `javascript:` and
 * `data:`, and a card's link becomes an `href` (features/feed/CardView.tsx).
 * Every URL the app mints is http(s) already; a restored backup (§9.4) is the
 * input that could carry another scheme.
 */
export const HttpUrl = z
  .string()
  .url()
  .refine((s) => {
    try {
      const { protocol } = new URL(s);
      return protocol === 'http:' || protocol === 'https:';
    } catch {
      return false;
    }
  }, 'must be an http or https URL');

const ImageVisual = z.object({
  kind: z.literal('image'),
  source: VisualSource,
  /** Durable-store key for the original. Null when the source is refetchable. */
  originalKey: z.string().min(1).nullable(),
  /** Refetch address for replaceable sources. Null for shared/upload. */
  remoteUrl: HttpUrl.nullable(),
  variants: z.object({ grid: Variant, detail: Variant.nullable() }),
  /**
   * Intrinsic dimensions, required. §7.3: masonry heights are computed from
   * known aspect ratios *before paint*. Without these you get cumulative
   * layout shift and blow the CLS < 0.05 budget.
   */
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  thumbhash: ThumbHash,
  /** k-means (k=3) dominant colours, for placeholder tint and board palette. */
  dominant: z.array(HexColor).length(3),
  alt: z.string(), // §9.2: derived from title + keywords at save time
  /**
   * Credit line for a CC-licensed search result (§6.3); null for every other
   * source.
   *
   * The PRD calls Openverse "no attribution friction". That is true of the API
   * (no key) but not of the licences: CC BY and BY-SA, most of its index,
   * require attribution whenever the work is shared, and the §9.4 export is a
   * copy leaving the device. It is stored at pick time because it cannot be
   * reconstructed later from a URL. Defaulted, so Phase 1 rows still parse.
   */
  attribution: z.string().max(1000).nullable().default(null),
});

const QuoteVisual = z.object({
  kind: z.literal('quote'),
  template: QuoteTemplate,
  /** F-11: a pull quote of <=140 chars, chosen by the user from their note. */
  text: z.string().min(1).max(140),
  ratio: z.number().positive(),
  ground: HexColor,
  ink: HexColor,
});

export const Visual = z.discriminatedUnion('kind', [ImageVisual, QuoteVisual]);
export type Visual = z.infer<typeof Visual>;

/** Aspect ratio (w/h) of any visual, uniformly. The masonry packer's only input. */
export function visualRatio(visual: Visual): number {
  return visual.kind === 'quote' ? visual.ratio : visual.width / visual.height;
}

// ─── Card ────────────────────────────────────────────────────────────────────

export const Card = z.object({
  id: Id,
  createdAt: Timestamp,
  updatedAt: Timestamp,
  /** Tombstone; LIVE (0) when not deleted. Soft delete so a v2 sync can
   *  propagate deletions. See the note on LIVE for why this is not nullable. */
  deletedAt: DeletedAt,

  title: z.string().max(500),
  url: HttpUrl.nullable(),
  note: z.string().max(10_000).nullable(),

  /**
   * F-10: the image-search keyword *is* the tag. There is no separate tagging
   * step anywhere in the product; this is how "nobody tags things" is solved.
   * Normalised (lowercase, trimmed) so the multi-entry index is stable.
   */
  keywords: z.array(z.string().min(1).max(60)).max(12),
  boardIds: z.array(Id).max(50),

  /** F-5 / F-6: mandatory and immutable once chosen. */
  visual: Visual,

  /**
   * True once the *user* has chosen this visual — via the candidate picker
   * (F-8) or an explicit replace (F-6).
   *
   * F-6 makes a visual immutable because the image is the card's identity. But
   * §9.1 also demands the card be visible within 300ms of saving, with
   * enrichment async, which means the first visual is often a fallback the
   * user has never seen. Distinguishing the two is what lets background
   * enrichment upgrade a placeholder without ever overwriting a real choice:
   * every auto-resolution path must refuse to touch a locked visual.
   */
  visualLocked: z.boolean().default(false),

  // ── Ranking state (§7.1) ──
  lastSeenAt: Timestamp.nullable(),
  viewCount: z.number().int().nonnegative(),
  /**
   * Deliberate opens of the card view. Distinct from `viewCount`, which the
   * feed increments whenever a card rests on screen: §7.1's quality prior
   * rewards "opened more than once", and counting feed views instead would
   * reward the ranker for its own output.
   *
   * Defaulted so older rows parse. Dexie hands rows back raw, though, so code
   * reading a stored card must still treat this as possibly absent.
   */
  openCount: z.number().int().nonnegative().default(0),
  /**
   * Per-card stability S in R(t) = exp(-t / S). Grows on each view
   * (S <- S * 1.4, clamped). Seeded at 1 day for a never-seen card.
   */
  stability: z.number().positive(),

  /** §7.4, F-9. Null for quote cards, which have no raster to fingerprint. */
  dhash: DHash.nullable(),
});
export type Card = z.infer<typeof Card>;

// ─── Board / Mode ────────────────────────────────────────────────────────────

export const Palette = z.object({
  ground: HexColor,
  ink: HexColor,
  accent: HexColor,
});
export type Palette = z.infer<typeof Palette>;

export const Board = z.object({
  id: Id,
  createdAt: Timestamp,
  updatedAt: Timestamp,
  deletedAt: DeletedAt,
  name: z.string().min(1).max(80),
  palette: Palette,
});
export type Board = z.infer<typeof Board>;

export const ModeFilters = z.object({
  boardIds: z.array(Id),
  /** Cards must carry at least one of these to be eligible. Empty = no filter. */
  anyKeywords: z.array(z.string()),
  hasNote: z.boolean().nullable(),
  hasUrl: z.boolean().nullable(),
});
export type ModeFilters = z.infer<typeof ModeFilters>;

export const Mode = z.object({
  id: Id,
  createdAt: Timestamp,
  updatedAt: Timestamp,
  deletedAt: DeletedAt,
  name: z.string().min(1).max(40),
  palette: Palette,
  /** Sparse tag-weight vector; cosine'd against the card's tag vector (§7.1.2). */
  tagWeights: z.record(z.string(), z.number()),
  filters: ModeFilters,
  /** §7.1.3 composite weights, per-mode so Wander can be tuned independently. */
  weights: z.object({
    affinity: z.number().nonnegative(),
    staleness: z.number().nonnegative(),
    quality: z.number().nonnegative(),
    jitter: z.number().nonnegative(),
    /** MMR lambda (§7.1.4). 1 = pure relevance, 0 = pure diversity. */
    lambda: z.number().min(0).max(1),
  }),
  isSeeded: z.boolean(),
  /**
   * The revision of the seeded spec (core/db/seed.ts) this row was written
   * from. Absent on rows from before revisions existed, which are revision 1.
   */
  seedRevision: z.number().int().nonnegative().default(1),
  /**
   * The seeded mode this one began as, kept after an edit clears `isSeeded`
   * (ADR 0012). Seeding matches on it, so a renamed Wander is not seeded again
   * beside itself. Null for a mode the user made; absent on rows from before
   * modes could be edited, where a seeded row's name is its seed.
   */
  seedName: z.string().nullable().default(null),
});
export type Mode = z.infer<typeof Mode>;

// ─── Job queue (§7.7) ────────────────────────────────────────────────────────

/**
 * `thumbhash` and `dhash` remain only so rows queued by Phase 1 still parse.
 * Phase 2 derives both in the same worker pass as the variants — one decode,
 * not three — so the runner treats them as aliases of `derive-variants` and
 * nothing enqueues them any more. Removing them would strand those rows.
 */
export const JobKind = z.enum(['derive-variants', 'thumbhash', 'dhash', 'ocr', 'enrich']);
export type JobKind = z.infer<typeof JobKind>;

/** `done` is unused: completed jobs are deleted (see core/db/jobs.ts). */
export const JobState = z.enum(['pending', 'running', 'done', 'failed']);
export type JobState = z.infer<typeof JobState>;

/**
 * Persisted so worker pipeline work survives a tab close and resumes on next
 * boot (§7.7). `runAfter` is overloaded by state: for `pending` it is when the
 * backoff expires; for `running` it is when the lease expires, after which
 * another runner may reclaim the job.
 */
export const Job = z.object({
  id: Id,
  kind: JobKind,
  cardId: Id,
  state: JobState,
  payload: z.record(z.string(), z.unknown()),
  attempts: z.number().int().nonnegative(),
  lastError: z.string().nullable(),
  createdAt: Timestamp,
  runAfter: Timestamp,
});
export type Job = z.infer<typeof Job>;

// ─── Blob record (durable tier) ──────────────────────────────────────────────

/**
 * Irreplaceable bytes only — shared screenshots and user uploads. Replaceable
 * and derived bytes live in the Cache API, which the browser may evict.
 */
export const BlobRecord = z.object({
  key: z.string().min(1),
  mime: z.string().min(1),
  bytes: z.number().int().nonnegative(),
  createdAt: Timestamp,
  lastAccessedAt: Timestamp,
});
export type BlobRecord = z.infer<typeof BlobRecord>;

/**
 * The Dexie row. `data` is held outside the Zod contract deliberately: a Blob
 * is not JSON-serialisable, and structured-clone stores it by reference rather
 * than copying its bytes into the record — so keeping it off the validated
 * metadata shape costs nothing and keeps BlobRecord usable for export.
 */
export type StoredBlob = BlobRecord & { data: Blob };

// ─── Repeat suppression (§7.2) ───────────────────────────────────────────────

/** Rolling LRU of recently-shown cards. Applied as a score penalty, never a
 *  hard filter — a hard filter starves small libraries. */
export const ShownCard = z.object({
  cardId: Id,
  shownAt: Timestamp,
});
export type ShownCard = z.infer<typeof ShownCard>;

// ─── Inbox (share target) ────────────────────────────────────────────────────

/**
 * The service worker cannot hand a POST body to a client that does not exist
 * yet, so a share lands here first and the SPA drains it on boot. See sw.ts.
 */
export const InboxItem = z.object({
  id: Id,
  receivedAt: Timestamp,
  title: z.string().nullable(),
  text: z.string().nullable(),
  url: z.string().nullable(),
  /** Durable-store key of the shared image, if one came with the share. */
  imageKey: z.string().nullable(),
  imageMime: z.string().nullable(),
});
export type InboxItem = z.infer<typeof InboxItem>;

// ─── Outbox (v2 sync seam) ───────────────────────────────────────────────────

/**
 * Intentionally unused in v1 and intentionally present. Writing mutations here
 * from day one is what makes the deferred sync a migration instead of a
 * rewrite; see docs/adr/0002.
 */
export const OutboxEntry = z.object({
  id: Id,
  table: z.enum(['cards', 'boards', 'modes']),
  rowId: Id,
  op: z.enum(['put', 'delete']),
  at: Timestamp,
});
export type OutboxEntry = z.infer<typeof OutboxEntry>;

// ─── Export bundle (§9.4) ────────────────────────────────────────────────────

/**
 * Raster types a backup may carry: what `createImageBitmap` decodes somewhere.
 * Never SVG, which can carry script, for the reason the image proxy refuses it
 * (§9.3): restored bytes are served from this origin.
 */
export const BackupImageMime = z.enum([
  'image/webp',
  'image/avif',
  'image/jpeg',
  'image/png',
  'image/gif',
  'image/bmp',
  'image/heic',
  'image/heif',
]);
export type BackupImageMime = z.infer<typeof BackupImageMime>;

/** The bundle version this app writes. Restore accepts it and every earlier one. */
export const BUNDLE_VERSION = 2;

/** Export *is* the backup story, so it must be versioned and parseable. */
export const ExportBundle = z.object({
  format: z.literal('kindling.export'),
  /** 2 added `Mode.seedName`. Every earlier version must still restore. */
  version: z.union([z.literal(1), z.literal(2)]),
  exportedAt: Timestamp,
  cards: z.array(Card),
  boards: z.array(Board),
  modes: z.array(Mode),
  /**
   * The image folder's manifest, by blob key. Keys are the storage keys
   * themselves, so a restored card's visual needs no rewriting; `path` is
   * derived from the key and checked, never trusted (ADR 0011).
   */
  images: z.record(
    z.string(),
    z.object({
      path: z.string().min(1),
      mime: BackupImageMime,
      bytes: z.number().int().nonnegative(),
    }),
  ),
});
export type ExportBundle = z.infer<typeof ExportBundle>;
