import type { SearchDoc, SearchOptions } from '@/core/algo/search';
import type { Card } from '@/core/db/models';
import type { QueryReport, SearchEngine, SyncReport } from '@/core/workers/search-types';

/**
 * The library, searchable (§6.7): keeps the engine's index matching the cards
 * in IndexedDB, and asks it questions. ADR 0010 has the reasoning.
 *
 *  - Rebuilt per session, not persisted. Cloning the built index into
 *    IndexedDB costs more than building it.
 *  - Built on first use, not at boot, so the feed's first epoch — already a
 *    long task — does not compete with it.
 *  - Kept current by marking it dirty on any change to the cards, in any tab,
 *    and bringing it up to date before the next query, never on the write
 *    path. Views change a card's ranking state and mark it dirty too; the
 *    engine then skips every card whose indexed text is unchanged.
 */

export interface LibrarySource {
  allCards(): Promise<Card[]>;
  observeLibraryChanges(listener: () => void): () => void;
}

/** What the index needs of a card. OCR text joins it when §7.7's OCR lands. */
export const toSearchDoc = (card: Card): SearchDoc => ({
  id: card.id,
  keywords: card.keywords,
  title: card.title,
  note: card.note,
});

export class LibrarySearch {
  private dirty = true;
  private syncing: Promise<void> | null = null;
  private engine: Promise<SearchEngine>;
  private fellBack = false;
  private readonly unsubscribe: () => void;
  lastSync: SyncReport | null = null;

  constructor(
    private readonly source: LibrarySource,
    open: () => Promise<SearchEngine>,
    private readonly fallback: (() => Promise<SearchEngine>) | null = null,
  ) {
    // Subscribe before the first read, so a change during it is not missed.
    this.unsubscribe = source.observeLibraryChanges(() => {
      this.dirty = true;
    });
    this.engine = open();
    // A failure here surfaces on the first call; do not report it twice.
    this.engine.catch(() => {});
  }

  /** Bring the index up to date. Concurrent callers share one sync. */
  async prepare(): Promise<void> {
    try {
      await this.ready();
    } catch (error) {
      if (!this.useFallback(error)) throw error;
      await this.ready();
    }
  }

  async query(query: string, options?: SearchOptions): Promise<QueryReport> {
    const run = async (): Promise<QueryReport> => {
      await this.ready();
      const start = performance.now();
      const report = await (await this.engine).query(query, options);
      // One entry, replaced per query: read by scripts/check-search.mjs, and a
      // session of typing must not grow the performance timeline without bound.
      performance.clearMeasures('kindling:search-query');
      performance.measure('kindling:search-query', {
        start,
        end: performance.now(),
        detail: { engineMs: report.ms, hits: report.hits.length },
      });
      return report;
    };
    try {
      return await run();
    } catch (error) {
      if (!this.useFallback(error)) throw error;
      return run();
    }
  }

  dispose(): void {
    this.unsubscribe();
    void this.engine.then(
      (e) => e.dispose(),
      () => {},
    );
  }

  private async ready(): Promise<void> {
    for (;;) {
      if (this.syncing) {
        await this.syncing;
        continue;
      }
      if (!this.dirty) return;
      // Cleared before reading, so a change that lands mid-sync marks it again.
      this.dirty = false;
      this.syncing = this.sync().finally(() => {
        this.syncing = null;
      });
    }
  }

  /** The cards the index was last synced from, so a hit renders what was matched. */
  private cards: ReadonlyMap<string, Card> = new Map();

  cardFor(id: string): Card | undefined {
    return this.cards.get(id);
  }

  private async sync(): Promise<void> {
    const start = performance.now();
    try {
      const cards = await this.source.allCards();
      const docs = cards.map(toSearchDoc);
      const read = performance.now();
      const report = await (await this.engine).sync(docs);
      this.cards = new Map(cards.map((c) => [c.id, c]));
      performance.clearMeasures('kindling:search-sync');
      performance.measure('kindling:search-sync', {
        start,
        end: performance.now(),
        detail: { ...report, readMs: read - start },
      });
      this.lastSync = report;
    } catch (error) {
      this.dirty = true;
      throw error;
    }
  }

  /** Once per session: swap a failed worker for the inline engine. */
  private useFallback(error: unknown): boolean {
    if (!this.fallback || this.fellBack) return false;
    this.fellBack = true;
    console.warn('[search] the search worker is unavailable; searching on the main thread:', error);
    void this.engine.then(
      (e) => e.dispose(),
      () => {},
    );
    this.engine = this.fallback();
    this.dirty = true;
    return true;
  }
}
