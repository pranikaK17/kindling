import { inlineEngine } from './search-engine';
import type { SearchEngine, SearchEngineCore } from './search-types';

/**
 * Main-thread handles on the search engine.
 *
 * Only ever reached through a dynamic `import()`, so neither Comlink, the
 * worker bundle nor the index is initial JS (§9.1).
 */

/**
 * The engine in a module worker. A worker that fails to start — a browser
 * without module workers parses its imports as a syntax error — fires `error`
 * rather than rejecting a call, and a Comlink call to it would wait forever. So
 * every call races that event.
 */
export async function createWorkerEngine(): Promise<SearchEngine> {
  // Not destructured: that widens `releaseProxy` from its unique symbol type to
  // `symbol`, which cannot index the proxy.
  const comlink = await import('comlink');
  const worker = new Worker(new URL('./search.worker.ts', import.meta.url), {
    type: 'module',
    name: 'kindling-search',
  });
  const failed = new Promise<never>((_, reject) => {
    worker.addEventListener(
      'error',
      (event) => reject(new Error(`search worker failed: ${event.message || 'did not start'}`)),
      { once: true },
    );
  });
  // Observed by every call below; this only keeps an unused rejection quiet.
  failed.catch(() => {});
  const remote = comlink.wrap<SearchEngineCore>(worker);
  return {
    sync: (docs) => Promise.race([remote.sync(docs), failed]),
    query: (query, options) => Promise.race([remote.query(query, options), failed]),
    dispose: () => {
      remote[comlink.releaseProxy]();
      worker.terminate();
    },
  };
}

export async function openSearchEngine(): Promise<SearchEngine> {
  return typeof Worker === 'undefined' ? inlineEngine() : createWorkerEngine();
}

export const openInlineEngine = async (): Promise<SearchEngine> => inlineEngine();
