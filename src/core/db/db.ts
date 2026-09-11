import Dexie, { type EntityTable } from 'dexie';
import type {
  Board,
  Card,
  InboxItem,
  Job,
  Mode,
  OutboxEntry,
  ShownCard,
  StoredBlob,
} from './models';

/**
 * Kindling's durable store.
 *
 * Schema changes are versioned and migrated explicitly — a `.version(n)` block
 * is never edited once shipped, because users' browsers hold data at every
 * previously shipped version. Add a new block instead.
 *
 * Index syntax: `&` unique, `*` multi-entry, `[a+b]` compound.
 */
export class KindlingDB extends Dexie {
  cards!: EntityTable<Card, 'id'>;
  boards!: EntityTable<Board, 'id'>;
  modes!: EntityTable<Mode, 'id'>;
  jobs!: EntityTable<Job, 'id'>;
  blobs!: EntityTable<StoredBlob, 'key'>;
  shown!: EntityTable<ShownCard, 'cardId'>;
  inbox!: EntityTable<InboxItem, 'id'>;
  outbox!: EntityTable<OutboxEntry, 'id'>;

  constructor(name = 'kindling') {
    super(name);

    this.version(1).stores({
      // `*keywords` and `*boardIds` are multi-entry: they index each array
      // member separately, which is what makes tag and board filtering a
      // real index lookup instead of a full scan.
      //
      // `deletedAt` is indexed because every read path must exclude tombstones,
      // so it appears in the hottest query in the app.
      cards: 'id, createdAt, updatedAt, lastSeenAt, deletedAt, *keywords, *boardIds',
      boards: 'id, name, updatedAt, deletedAt',
      modes: 'id, name, updatedAt, deletedAt',

      // Compound [state+runAfter]: the worker's claim query is
      // "pending jobs whose backoff has expired, oldest first" — one index range.
      jobs: 'id, [state+runAfter], kind, cardId, createdAt',

      // lastAccessedAt drives LRU eviction of the durable tier (§7.8).
      blobs: 'key, createdAt, lastAccessedAt, bytes',

      shown: 'cardId, shownAt',
      inbox: 'id, receivedAt',
      outbox: 'id, at',
    });
  }
}

export const db = new KindlingDB();

/** Only for tests and for the export/import round-trip. */
export const createDB = (name: string): KindlingDB => new KindlingDB(name);
