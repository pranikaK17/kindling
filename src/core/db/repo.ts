import { SHOWN_WINDOW } from '@/core/algo/rank';
import {
  STABILITY_SEED,
  daysSinceSeen,
  nextStability,
  retrievability,
} from '@/core/algo/retrievability';
import Dexie, { type ObservabilitySet, liveQuery } from 'dexie';
import { type KindlingDB, db } from './db';
import { newId } from './ids';
import { Board, Card, type Id, LIVE, Mode, type OutboxEntry, type Visual } from './models';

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
  /** The feed's batched form of `markSeen`: one transaction, not one per card. */
  markSeenMany(ids: readonly Id[], at?: number): Promise<void>;
  /** A deliberate open of the card view: a view, and a quality signal (§7.1 step 3). */
  markOpened(id: Id, at?: number): Promise<void>;

  /** The only write path for a card's visual, so F-6 is enforced in one place. */
  setVisual(id: Id, change: VisualChange): Promise<VisualWriteResult>;
  /**
   * Replace a card's keywords (F-10). A field update inside a transaction,
   * never a read-modify-`putCard`, which would write back a visual read before
   * enrichment changed it.
   */
  setKeywords(id: Id, keywords: readonly string[]): Promise<Card | undefined>;

  /**
   * Live copies of specific cards, re-delivered whenever any of them changes —
   * in this tab or another. Scoped to ids so the feed pays for the tiles it
   * has mounted, not a re-read of the whole library on every view it records.
   */
  observeCards(ids: readonly Id[], listener: (cards: Card[]) => void): () => void;
  /**
   * Called after any write to the cards, in this tab or another, with no detail
   * and no read. For consumers that re-read lazily, like the search index,
   * which must not pay for a query on every view the feed records.
   */
  observeLibraryChanges(listener: () => void): () => void;

  /**
   * Replace the boards a card is on. A field update inside a transaction, for
   * the reason `setKeywords` is one. Ids of boards not live here are dropped.
   */
  setCardBoards(id: Id, boardIds: readonly Id[]): Promise<Card | undefined>;

  // Boards & modes
  allBoards(): Promise<Board[]>;
  putBoard(board: Board): Promise<Id>;
  /**
   * Tombstone a board, and in the same transaction take it off every card and
   * out of every mode's filters (ADR 0012). Its cards stay in the library.
   */
  deleteBoard(id: Id): Promise<void>;
  allModes(): Promise<Mode[]>;
  putMode(mode: Mode): Promise<Id>;
  /** Tombstone a mode. Refused, returning false, for the last live one. */
  deleteMode(id: Id): Promise<boolean>;

  // §9.4 restore
  /**
   * Write rows from a backup in one transaction. `choose` is handed the rows
   * already stored under the same ids, tombstones included, and every stored
   * mode, and returns the rows to write. It runs inside the transaction, as
   * `setVisual`'s lock check does: a card edited while the archive was being
   * read is compared as it now is.
   */
  importRows(incoming: LibraryRows, choose: MergePolicy): Promise<ImportResult>;

  // §7.2 repeat suppression
  recentlyShown(limit?: number): Promise<Id[]>;
  pushShown(ids: readonly Id[]): Promise<void>;
}

/** The rows a backup carries (§9.4). */
export interface LibraryRows {
  cards: Card[];
  boards: Board[];
  modes: Mode[];
}

/** What is stored, as a merge policy sees it: raw rows, tombstones included. */
export interface StoredRows {
  cards: ReadonlyMap<Id, Card>;
  boards: ReadonlyMap<Id, Board>;
  modes: readonly Mode[];
}

/** Must be pure and synchronous: it runs inside a transaction. */
export type MergePolicy = (incoming: LibraryRows, stored: StoredRows) => LibraryRows;

export interface ImportResult {
  written: LibraryRows;
  /** Stored cards the import overwrote, as they were before it. */
  replaced: Card[];
}

export { SHOWN_WINDOW };

/**
 * §7.1 stability growth. `retrievabilityAtView` defaults to 0 — a forgotten
 * card — which is the PRD's unconditional ×1.4.
 */
export const growStability = (current: number, retrievabilityAtView = 0): number =>
  nextStability(current, retrievabilityAtView);

export const seedStability = (): number => STABILITY_SEED;

/** Live rows only. Every read path must exclude tombstones. */
const live = <T extends { deletedAt: number }>(rows: T[]): T[] =>
  rows.filter((r) => r.deletedAt === LIVE);

/**
 * Ranking state after a view at `at`.
 *
 * Rows are read raw from IndexedDB, so a field added later with a Zod default
 * (`openCount`) is absent — not defaulted — on a row written before it existed.
 */
function viewed(card: Card, at: number): Card {
  const r = retrievability(daysSinceSeen(card.lastSeenAt, card.createdAt, at), card.stability);
  return {
    ...card,
    lastSeenAt: Math.max(at, card.lastSeenAt ?? 0),
    viewCount: (card.viewCount ?? 0) + 1,
    stability: nextStability(card.stability, r),
    updatedAt: at,
  };
}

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
    await this.markSeenMany([id], at);
  }

  async markSeenMany(ids: readonly Id[], at = Date.now()): Promise<void> {
    const unique = [...new Set(ids)];
    if (unique.length === 0) return;
    const { cards } = this.database;
    await this.database.transaction('rw', cards, async () => {
      const rows = await cards.bulkGet(unique);
      const updated = rows
        .filter((c): c is Card => c !== undefined && c.deletedAt === LIVE)
        .map((c) => viewed(c, at));
      if (updated.length > 0) await cards.bulkPut(updated);
    });
  }

  async markOpened(id: Id, at = Date.now()): Promise<void> {
    const { cards } = this.database;
    await this.database.transaction('rw', cards, async () => {
      const card = await cards.get(id);
      if (!card || card.deletedAt !== LIVE) return;
      await cards.put({ ...viewed(card, at), openCount: (card.openCount ?? 0) + 1 });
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

  async setKeywords(id: Id, keywords: readonly string[]): Promise<Card | undefined> {
    const { cards, outbox } = this.database;
    return this.database.transaction('rw', cards, outbox, async () => {
      const card = await cards.get(id);
      if (!card || card.deletedAt !== LIVE) return undefined;
      const next = Card.parse({
        ...card,
        keywords: [...new Set(keywords.map(normalise))].filter((k) => k.length > 0).slice(0, 12),
        updatedAt: Date.now(),
      });
      await cards.put(next);
      await this.enqueueOutbox('cards', id, 'put');
      return next;
    });
  }

  observeCards(ids: readonly Id[], listener: (cards: Card[]) => void): () => void {
    const keys = [...ids];
    const subscription = liveQuery(() => this.database.cards.bulkGet(keys)).subscribe({
      next: (rows) =>
        listener(rows.filter((c): c is Card => c !== undefined && c.deletedAt === LIVE)),
      // A failed read leaves tiles on the snapshot they were ranked with, which
      // is still a valid visual for every one of them (F-5).
      error: (error: unknown) => console.warn('[repo] observeCards failed:', error),
    });
    return () => subscription.unsubscribe();
  }

  observeLibraryChanges(listener: () => void): () => void {
    // Dexie fires `storagemutated` after every committed transaction, and
    // relays those from other tabs, keyed `idb://{database}/{table}/…` — the
    // same signal liveQuery is built on, without running a query to receive it.
    const cards = `idb://${this.database.name}/cards/`;
    const onMutated = (parts: ObservabilitySet): void => {
      if (Object.keys(parts).some((part) => part.startsWith(cards))) listener();
    };
    Dexie.on('storagemutated', onMutated);
    return () => Dexie.on.storagemutated.unsubscribe(onMutated);
  }

  // ── Boards & modes ──

  async setCardBoards(id: Id, boardIds: readonly Id[]): Promise<Card | undefined> {
    const { cards, boards, outbox } = this.database;
    return this.database.transaction('rw', cards, boards, outbox, async () => {
      const card = await cards.get(id);
      if (!card || card.deletedAt !== LIVE) return undefined;
      const wanted = [...new Set(boardIds)];
      const rows = await boards.bulkGet(wanted);
      const next = Card.parse({
        ...card,
        boardIds: wanted.filter((_, i) => rows[i]?.deletedAt === LIVE).slice(0, 50),
        updatedAt: Math.max(Date.now(), card.updatedAt + 1),
      });
      await cards.put(next);
      await this.enqueueOutbox('cards', id, 'put');
      return next;
    });
  }

  async allBoards(): Promise<Board[]> {
    return live(await this.database.boards.toArray());
  }

  async putBoard(board: Board): Promise<Id> {
    const parsed = Board.parse(board);
    return this.database.transaction('rw', this.database.boards, this.database.outbox, async () => {
      await this.database.boards.put(parsed);
      await this.enqueueOutbox('boards', parsed.id, 'put');
      return parsed.id;
    });
  }

  async deleteBoard(id: Id): Promise<void> {
    const { cards, boards, modes, outbox } = this.database;
    await this.database.transaction('rw', cards, boards, modes, outbox, async () => {
      const board = await boards.get(id);
      if (!board || board.deletedAt !== LIVE) return;
      const now = Date.now();
      // Each stripped row is a real edit, stamped later than the copy it
      // replaces, so the last-writer-wins merge (ADR 0011) carries it.
      const later = (row: { updatedAt: number }): number => Math.max(now, row.updatedAt + 1);
      await boards.put({ ...board, deletedAt: now, updatedAt: later(board) });
      await this.enqueueOutbox('boards', id, 'delete');

      const onBoard = await cards.where('boardIds').equals(id).toArray();
      await cards.bulkPut(
        onBoard.map((c) => ({
          ...c,
          boardIds: c.boardIds.filter((b) => b !== id),
          updatedAt: later(c),
        })),
      );
      const filtering = (await modes.toArray()).filter((m) => m.filters.boardIds.includes(id));
      await modes.bulkPut(
        filtering.map((m) => ({
          ...m,
          filters: { ...m.filters, boardIds: m.filters.boardIds.filter((b) => b !== id) },
          updatedAt: later(m),
        })),
      );
      await outbox.bulkPut([
        ...onBoard.map((c) => this.outboxEntry('cards', c.id, 'put', now)),
        ...filtering.map((m) => this.outboxEntry('modes', m.id, 'put', now)),
      ]);
    });
  }

  async allModes(): Promise<Mode[]> {
    return live(await this.database.modes.toArray());
  }

  async putMode(mode: Mode): Promise<Id> {
    const parsed = Mode.parse(mode);
    return this.database.transaction('rw', this.database.modes, this.database.outbox, async () => {
      await this.database.modes.put(parsed);
      await this.enqueueOutbox('modes', parsed.id, 'put');
      return parsed.id;
    });
  }

  async deleteMode(id: Id): Promise<boolean> {
    const { modes, outbox } = this.database;
    return this.database.transaction('rw', modes, outbox, async () => {
      const all = live(await modes.toArray());
      const mode = all.find((m) => m.id === id);
      // Checked inside the transaction: two tabs each deleting a different
      // one of the last two modes must not empty the mode bar.
      if (!mode || all.length <= 1) return false;
      const now = Date.now();
      await modes.put({ ...mode, deletedAt: now, updatedAt: Math.max(now, mode.updatedAt + 1) });
      await this.enqueueOutbox('modes', id, 'delete');
      return true;
    });
  }

  // ── Restore ──

  async importRows(incoming: LibraryRows, choose: MergePolicy): Promise<ImportResult> {
    const { cards, boards, modes, outbox } = this.database;
    return this.database.transaction('rw', cards, boards, modes, outbox, async () => {
      const [storedCards, storedBoards, storedModes] = await Promise.all([
        cards.bulkGet(incoming.cards.map((c) => c.id)),
        boards.bulkGet(incoming.boards.map((b) => b.id)),
        modes.toArray(),
      ]);
      const byId = <T extends { id: Id }>(rows: readonly (T | undefined)[]): Map<Id, T> =>
        new Map(rows.filter((r): r is T => r !== undefined).map((r) => [r.id, r]));
      const stored: StoredRows = {
        cards: byId(storedCards),
        boards: byId(storedBoards),
        modes: storedModes,
      };

      const chosen = choose(incoming, stored);
      const written: LibraryRows = {
        cards: chosen.cards.map((c) => Card.parse({ ...c, keywords: c.keywords.map(normalise) })),
        boards: chosen.boards,
        modes: chosen.modes,
      };
      await Promise.all([
        cards.bulkPut(written.cards),
        boards.bulkPut(written.boards),
        modes.bulkPut(written.modes),
      ]);

      const at = Date.now();
      const entry = (table: OutboxEntry['table'], rowId: Id): OutboxEntry => ({
        id: newId(),
        table,
        rowId,
        op: 'put',
        at,
      });
      await outbox.bulkPut([
        ...written.cards.map((c) => entry('cards', c.id)),
        ...written.boards.map((b) => entry('boards', b.id)),
        ...written.modes.map((m) => entry('modes', m.id)),
      ]);

      return {
        written,
        replaced: written.cards.flatMap((c) => stored.cards.get(c.id) ?? []),
      };
    });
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
    await this.database.outbox.put(this.outboxEntry(table, rowId, op, Date.now()));
  }

  private outboxEntry(
    table: OutboxEntry['table'],
    rowId: Id,
    op: OutboxEntry['op'],
    at: number,
  ): OutboxEntry {
    return { id: newId(), table, rowId, op, at };
  }
}

/** Keywords are the tag vocabulary (F-10), so normalisation must be one function. */
export const normalise = (keyword: string): string => keyword.trim().toLowerCase();

export const repo: Repository = new DexieRepository();
