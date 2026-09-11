import { useCallback, useEffect, useState } from 'react';

/**
 * A ~30-line router, rather than a dependency.
 *
 * There are two routes. React Router is ~10KB gzipped against a 180KB initial
 * JS budget (§9.1) that also has to fund a virtualiser, an inverted index and
 * the image pipeline — and none of its actual value (nested layouts, loaders,
 * param matching) applies to `/` and `/save`.
 *
 * This uses the History API rather than hash routing for one non-negotiable
 * reason: the share target POSTs to `/save` and the service worker answers
 * with a 303 to a real path (F-1). A fragment never reaches the server or the
 * service worker, so hash routing cannot receive a share at all.
 */

export interface Route {
  path: string;
  search: URLSearchParams;
  navigate: (to: string) => void;
}

const currentPath = (): string => (typeof window === 'undefined' ? '/' : window.location.pathname);

export function useRoute(): Route {
  const [path, setPath] = useState(currentPath);
  const [search, setSearch] = useState(
    () => new URLSearchParams(typeof window === 'undefined' ? '' : window.location.search),
  );

  useEffect(() => {
    const sync = (): void => {
      setPath(window.location.pathname);
      setSearch(new URLSearchParams(window.location.search));
    };
    // Back/forward only. pushState does not fire popstate, so `navigate`
    // updates state directly.
    window.addEventListener('popstate', sync);
    return () => window.removeEventListener('popstate', sync);
  }, []);

  const navigate = useCallback((to: string) => {
    const url = new URL(to, window.location.origin);
    window.history.pushState({}, '', url);
    setPath(url.pathname);
    setSearch(new URLSearchParams(url.search));
  }, []);

  return { path, search, navigate };
}
