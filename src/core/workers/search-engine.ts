import { createIndex, removeDoc, search, upsertDoc } from '@/core/algo/search';
import type { SearchEngine, SearchEngineCore } from './search-types';

/**
 * The search engine: one inverted index, brought to exactly the cards it is
 * sent (ADR 0010).
 *
 * `sync` takes the whole library rather than a list of changes. The page cannot
 * produce a trustworthy change list: `updatedAt` is stamped before a save's
 * awaits, so a watermark can pass a save that has not committed yet, and a
 * write in another tab arrives with no detail at all. Diffing against the full
 * set is correct under any clock and any writer, and costs one signature
 * comparison per unchanged card — the index skips those itself (search.ts).
 */
export function createEngineCore(): SearchEngineCore {
  const index = createIndex();
  return {
    sync(docs) {
      const start = performance.now();
      const present = new Set<string>();
      let changed = 0;
      for (const doc of docs) {
        present.add(doc.id);
        if (upsertDoc(index, doc)) changed += 1;
      }
      const gone = [...index.docs.keys()].filter((id) => !present.has(id));
      for (const id of gone) removeDoc(index, id);
      return {
        cards: index.docs.size,
        changed,
        removed: gone.length,
        ms: performance.now() - start,
      };
    },
    query(query, options) {
      const start = performance.now();
      const hits = search(index, query, options);
      return { hits, ms: performance.now() - start };
    },
  };
}

/**
 * The same engine on the main thread, for a browser that cannot start a module
 * worker. Search stays; only its cost moves (degrade the path, not the product).
 */
export function inlineEngine(): SearchEngine {
  const core = createEngineCore();
  return {
    sync: async (docs) => core.sync(docs),
    query: async (query, options) => core.query(query, options),
    dispose: () => {},
  };
}
