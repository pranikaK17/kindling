import type { SearchDoc, SearchHit, SearchOptions } from '@/core/algo/search';

/**
 * The search engine's contract (§7.5) — shared by the worker, the main-thread
 * fallback that runs the same engine inline, and their client.
 *
 * The engine receives projections of cards, never reads IndexedDB: a second
 * Dexie connection in a worker competes for `versionchange` and can block a
 * schema upgrade (ADRs 0003, 0006). The main thread reads; the engine indexes.
 */

export type { SearchDoc, SearchHit, SearchOptions };

export interface SyncReport {
  /** Cards the index now holds. */
  cards: number;
  /** Cards whose indexed text was new or different. */
  changed: number;
  removed: number;
  /** Time spent indexing, measured where the engine runs. */
  ms: number;
}

export interface QueryReport {
  hits: SearchHit[];
  ms: number;
}

/** The engine itself, synchronous where it runs. */
export interface SearchEngineCore {
  /** Make the index hold exactly these cards. */
  sync(docs: readonly SearchDoc[]): SyncReport;
  query(query: string, options?: SearchOptions): QueryReport;
}

/** The engine as the page sees it, wherever it runs. */
export interface SearchEngine {
  sync(docs: readonly SearchDoc[]): Promise<SyncReport>;
  query(query: string, options?: SearchOptions): Promise<QueryReport>;
  dispose(): void;
}
