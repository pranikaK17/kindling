import { repo } from '@/core/db/repo';
import { openInlineEngine, openSearchEngine } from '@/core/workers/search-client';
import { LibrarySearch } from './library';

/**
 * The session's one search (ADR 0010). Created when search is first opened and
 * kept, so the index built for the first search serves every later one.
 */
let instance: LibrarySearch | null = null;

export function librarySearch(): LibrarySearch {
  instance ??= new LibrarySearch(repo, openSearchEngine, openInlineEngine);
  return instance;
}
