import { type KindlingDB, db } from './db';
import { newId } from './ids';
import {
  type Board,
  Card,
  type Id,
  LIVE,
  type Mode,
  type OutboxEntry,
  type Visual,
} from './models';

/**
 * The storage seam.
 *
 * Every read and write in the app goes through this interface, and nothing
 * above it imports Dexie. That boundary exists for two concrete reasons rather
 * than as generic good hygiene:
 *
 *  1. The deferred v2 sync (§3) replaces the write path, not the read path. An
 *     outbox-and-LWW scheme or a CRDT both slot in behind these methods.
 *  2. If the library ever outgrows IndexedDB — the ADR puts that boundary far
 *     past v1's expected scale — swapping in SQLite-WASM is an adapter, not a
 *     refactor of the feature code.
 *
 * It is a narrow interface on purpose. Exposing Dexie's query builder here
 * would leak the engine straight back through the seam.
 */

/**
 * Who is writing a visual, which decides whether the write may land.
 *
 *  user    The candidate picker (F-8) or an explicit replace (F-6). Always
 *          applies, and locks the card.
 *  auto    Enrichment choosing a *different* image — an OG image, a YouTube
 *          fallback thumbnail. Refused once the card is locked.
 *  derive  Derived data — variants, ThumbHash, colours, dHash — for the *same*
 *          image. Allowed on a locked card, since it does not change which
 *          image the card is; refused if the image changed underneath it.
 *
 * The check runs inside the write transaction. Enrichment reads a card, spends
 * seconds on the network and in the worker, then writes, and the user can pick
 * an image in that window. Checking before the transaction would let the stale
 * enrichment land on top of the user's choice — the one thing F-6 forbids.
 */
export type VisualWriteMode = 'user' | 'auto' | 'derive';

export interface VisualChange {
  visual: Visual;
  dhash: string | null;
  mode: VisualWriteMode;
}

export type VisualWriteResult = 'applied' | 'locked' | 'image-changed' | 'missing';

/** Which image a visual *is*, independent of anything derived from it. */
export function visualIdentity(visual: Visual): string {
  return visual.kind === 'quote'
    ? `quote:${visual.template}:${visual.text}`
    : `image:${visual.source}:${visual.originalKey ?? ''}:${visual.remoteUrl ?? ''}`;
}

export interface Repository {
  // Cards
  getCard(id: Id): Promise<Card | undefined>;
  /** All live cards. The feed ranker genuinely needs the full set (§7.1). */
  allCards(): Promise<Card[]>;
  cardsByKeyword(keyword: string): Promise<Card[]>;
  cardsByBoard(boardId: Id): Promise<Card[]>;
  putCard(card: Card): Promise<Id>;
  /** Soft delete — writes a tombstone so a v2 sync can propagate it. */
  deleteCard(id: Id): Promise<void>;
  countCards(): Promise<number>;

  /** §7.1 step 1: record a view and grow the card's stability. */
  markSeen(id: Id, at?: number): Promise<void>;

  /** The only write path for a card's visual, so F-6 is enforced in one place. */
  setVisual(id: Id, change: VisualChange): Promise<VisualWriteResult>;

  // Boards & modes
  allBoards(): Promise<Board[]>;
  putBoard(board: Board): Promise<Id>;
  allModes(): Promise<Mode[]>;
  putMode(mode: Mode): Promise<Id>;

  // §7.2 repeat suppression
  recentlyShown(limit?: number): Promise<Id[]>;
  pushShown(ids: readonly Id[]): Promise<void>;
}

/** §7.1: S <- S * 1.4 on each view, clamped. */
const STABILITY_GROWTH = 1.4;
const STABILITY_MAX = 365;
const STABILITY_SEED = 1;

/** §7.2: rolling LRU of the last ~40 shown cards. */
export const SHOWN_WINDOW = 40;

export function growStability(current: number): number {
  return Math.min(STABILITY_MAX, current * STABILITY_GROWTH);
}

export const seedStability = (): number => STABILITY_SEED;

/** Live rows only. Every read path must exclude tombstones. */
const live = <T extends { deletedAt: number }>(rows: T[]): T[] =>
  rows.filter((r) => r.deletedAt === LIVE);

export class DexieRepository implements Repository {
  constructor(private readonly database: KindlingDB = db) {}

  // ── Cards ──

  async getCard(id: Id): Promise<Card | undefined> {
    const row = await this.database.cards.get(id);
    return row && row.deletedAt === LIVE ? row : undefined;
  }

  async allCards(): Promise<Card[]> {
    // Index range on the tombstone sentinel rather than a scan-and-filter.
    return this.database.cards.where('deletedAt').equals(LIVE).toArray();
  }

  async cardsByKeyword(keyword: string): Promise<Card[]> {
    // Multi-entry index on `*keywords` — an index range, not a scan.
    return live(await this.database.cards.where('keywords').equals(normalise(keyword)).toArray());
  }

  async cardsByBoard(boardId: Id): Promise<Card[]> {
    return live(await this.database.cards.where('boardIds').equals(boardId).toArray());
  }

  async putCard(card: Card): Promise<Id> {
    // Parse at the boundary, so a malformed card from an import or a scraper
    // cannot reach storage and poison the feed on the next boot.
    const parsed = Card.parse({ ...card, keywords: card.keywords.map(normalise) });

    return this.database.transaction('rw', this.database.cards, this.database.outbox, async () => {
      await this.database.cards.put(parsed);
      await this.enqueueOutbox('cards', parsed.id, 'put');
      return parsed.id;
    });
  }

  async deleteCard(id: Id): Promise<void> {
    const now = Date.now();
    await this.database.transaction('rw', this.database.cards, this.database.outbox, async () => {
      await this.database.cards.update(id, { deletedAt: now, updatedAt: now });
      await this.enqueueOutbox('cards', id, 'delete');
    });
  }

  async countCards(): Promise<number> {
    // `deletedAt` is indexed precisely so this is not a full scan.
    return this.database.cards.where('deletedAt').equals(LIVE).count();
  }

  async markSeen(id: Id, at = Date.now()): Promise<void> {
    await this.database.transaction('rw', this.database.cards, async () => {
      const card = await this.database.cards.get(id);
      if (!card) return;
      await this.database.cards.update(id, {
        lastSeenAt: at,
        viewCount: card.viewCount + 1,
        stability: growStability(card.stability),
        updatedAt: at,
      });
    });
  }

  async setVisual(id: Id, { visual, dhash, mode }: VisualChange): Promise<VisualWriteResult> {
    const { cards, outbox } = this.database;
    return this.database.transaction('rw', cards, outbox, async () => {
      const card = await cards.get(id);
      if (!card || card.deletedAt !== LIVE) return 'missing';
      if (mode === 'auto' && card.visualLocked) return 'locked';
      if (mode === 'derive' && visualIdentity(card.visual) !== visualIdentity(visual)) {
        return 'image-changed';
      }

      const next = Card.parse({
        ...card,
        visual,
        dhash,
        visualLocked: mode === 'user' ? true : card.visualLocked,
        updatedAt: Date.now(),
      });
      await cards.put(next);
      await this.enqueueOutbox('cards', id, 'put');
      return 'applied';
    });
  }

  // ── Boards & modes ──

  async allBoards(): Promise<Board[]> {
    return live(await this.database.boards.toArray());
  }

  async putBoard(board: Board): Promise<Id> {
    await this.database.boards.put(board);
    return board.id;
  }

  async allModes(): Promise<Mode[]> {
    return live(await this.database.modes.toArray());
  }

  async putMode(mode: Mode): Promise<Id> {
    await this.database.modes.put(mode);
    return mode.id;
  }

  // ── Repeat suppression ──

  async recentlyShown(limit = SHOWN_WINDOW): Promise<Id[]> {
    const rows = await this.database.shown.orderBy('shownAt').reverse().limit(limit).toArray();
    return rows.map((r) => r.cardId);
  }

  async pushShown(ids: readonly Id[]): Promise<void> {
    const now = Date.now();
    await this.database.transaction('rw', this.database.shown, async () => {
      await this.database.shown.bulkPut(ids.map((cardId, i) => ({ cardId, shownAt: now + i })));

      // Trim to the window. Oldest-first, drop the excess.
      const total = await this.database.shown.count();
      if (total <= SHOWN_WINDOW) return;
      const stale = await this.database.shown
        .orderBy('shownAt')
        .limit(total - SHOWN_WINDOW)
        .primaryKeys();
      await this.database.shown.bulkDelete(stale);
    });
  }

  // ── v2 seam ──

  private async enqueueOutbox(
    table: OutboxEntry['table'],
    rowId: Id,
    op: OutboxEntry['op'],
  ): Promise<void> {
    await this.database.outbox.put({ id: newId(), table, rowId, op, at: Date.now() });
  }
}

/** Keywords are the tag vocabulary (F-10), so normalisation must be one function. */
export const normalise = (keyword: string): string => keyword.trim().toLowerCase();

export const repo: Repository = new DexieRepository();
