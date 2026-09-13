import type { Card, Id } from '@/core/db/models';
import {
  type ChangeEvent,
  type KeyboardEvent,
  type SyntheticEvent,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { ResultsGrid } from './ResultsGrid';
import { librarySearch } from './open';

/**
 * Search (§6.7): find a card by the words you gave it (F-22), with results in
 * the feed's grid (F-21).
 *
 * A modal <dialog> over the feed, as the card view is (ADR 0009): the feed
 * underneath keeps its epoch and its place, and Escape and the focus trap come
 * from the platform. A result opens the card view above it at `/card/{id}`, and
 * closing that returns here, to the same results and the same tile.
 *
 * F-18 holds here too: nothing on this screen counts anything.
 *
 * Default export for `React.lazy`: the index, its worker and this screen are
 * not initial JS (§9.1).
 */

export interface SearchScreenProps {
  initialQuery: string;
  /** A card opened from search is open above this screen. */
  underCard: boolean;
  returnFocusTo: { id: Id } | null;
  onFocusReturned: () => void;
  onOpen: (id: Id, query: string) => void;
  onClose: () => void;
}

interface Results {
  query: string;
  cards: Card[];
  /** Remounts the grid, so a result set replaces the last rather than rearranging it. */
  generation: number;
}

/** Shown only when the first results are slow, so a fast search does not flash it. */
const SLOW_MS = 300;

export default function SearchScreen({
  initialQuery,
  underCard,
  returnFocusTo,
  onFocusReturned,
  onOpen,
  onClose,
}: SearchScreenProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const headerRef = useRef<HTMLDivElement>(null);
  const resultsRef = useRef<HTMLDivElement>(null);
  const [query, setQuery] = useState(initialQuery);
  const [results, setResults] = useState<Results | null>(null);
  const [failed, setFailed] = useState(false);
  const [slow, setSlow] = useState(false);
  const [headerHeight, setHeaderHeight] = useState(0);
  const library = useMemo(() => librarySearch(), []);
  const sequence = useRef(0);
  const inputAt = useRef<number | null>(null);
  const pendingMeasure = useRef<{ start: number; query: string; results: number } | null>(null);

  // Shown modal only once nothing is above it. A modal dialog is a close
  // watcher, and watchers created without user activation share one group,
  // which a single Escape or Android Back closes whole. On a direct load of
  // /card/{id}?from=search, showing both at once meant one Escape closed the
  // card and search together and landed on home (LOG, Phase 4). Opened from a
  // result, the card follows a tap or Enter and gets a group of its own.
  useEffect(() => {
    const dialog = dialogRef.current;
    if (underCard || !dialog || dialog.open) return;
    dialog.showModal();
    inputRef.current?.focus();
  }, [underCard]);

  useEffect(() => {
    // ADR 0010: the index is built when search is first opened, not at boot.
    void library.prepare().catch(() => {
      // Reported by the first query, which retries.
    });
  }, [library]);

  useLayoutEffect(() => {
    const el = headerRef.current;
    if (!el) return;
    const measure = (): void => setHeaderHeight(el.offsetHeight);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  // ── Query ──

  useEffect(() => {
    const seq = ++sequence.current;
    if (query.trim() === '') {
      setResults(null);
      setFailed(false);
      return;
    }
    const start = inputAt.current ?? performance.now();
    // The raw query, not trimmed: a trailing space ends the last word (search.ts).
    library.query(query).then(
      (report) => {
        if (seq !== sequence.current) return;
        const cards = report.hits
          .map((hit) => library.cardFor(hit.id))
          .filter((c): c is Card => c !== undefined);
        pendingMeasure.current = { start, query, results: cards.length };
        setFailed(false);
        setResults((prev) => ({ query, cards, generation: (prev?.generation ?? 0) + 1 }));
      },
      (error: unknown) => {
        if (seq !== sequence.current) return;
        console.warn('[search] query failed:', error);
        setFailed(true);
      },
    );
  }, [query, library]);

  useEffect(() => {
    if (results || failed || query.trim() === '') {
      setSlow(false);
      return;
    }
    const timer = setTimeout(() => setSlow(true), SLOW_MS);
    return () => clearTimeout(timer);
  }, [results, failed, query]);

  // Read by scripts/check-search.mjs: from the keystroke to the results painted.
  useLayoutEffect(() => {
    const pending = pendingMeasure.current;
    if (!pending || !results) return;
    pendingMeasure.current = null;
    requestAnimationFrame(() =>
      setTimeout(() => {
        performance.clearMeasures('kindling:search-render');
        performance.measure('kindling:search-render', {
          start: pending.start,
          end: performance.now(),
          detail: { query: pending.query, results: pending.results },
        });
      }, 0),
    );
  }, [results]);

  const onChange = (e: ChangeEvent<HTMLInputElement>): void => {
    inputAt.current = e.timeStamp;
    const next = e.target.value;
    setQuery(next);
    // The URL mirrors the query, so a reload or Back lands on the same search.
    // Straight to history rather than through the router: a router update per
    // keystroke would re-render the feed underneath for nothing.
    const url = next === '' ? '/search' : `/search?${new URLSearchParams({ q: next })}`;
    window.history.replaceState(window.history.state, '', url);
  };

  // ── Focus ──

  const focusFirstResult = useCallback((): boolean => {
    const tile = resultsRef.current?.querySelector<HTMLElement>('.feed-tile[tabindex="0"]');
    tile?.focus();
    return tile !== null && tile !== undefined;
  }, []);

  const focusInput = useCallback(() => inputRef.current?.focus(), []);

  // A card deleted from the card view is no longer among the results: the
  // search field is the next best place for focus.
  useEffect(() => {
    if (!returnFocusTo) return;
    if (results?.cards.some((c) => c.id === returnFocusTo.id)) return;
    focusInput();
    onFocusReturned();
  }, [returnFocusTo, results, focusInput, onFocusReturned]);

  const onInputKeyDown = (e: KeyboardEvent<HTMLInputElement>): void => {
    if (e.key === 'ArrowDown') {
      if (focusFirstResult()) e.preventDefault();
    } else if (e.key === 'Escape' && query !== '') {
      // First Escape clears the field; the next one closes search. Prevented
      // so the dialog does not also close.
      e.preventDefault();
      setQuery('');
      window.history.replaceState(window.history.state, '', '/search');
    }
  };

  const onCancel = (e: SyntheticEvent<HTMLDialogElement>): void => {
    e.preventDefault();
    onClose();
  };

  const open = useCallback((id: Id) => onOpen(id, query), [onOpen, query]);
  const trimmed = query.trim();

  return (
    <dialog
      ref={dialogRef}
      aria-label="Search"
      className="search-view"
      onCancel={onCancel}
      onClose={onClose}
    >
      <div ref={headerRef} className="search-header">
        {/* biome-ignore lint/a11y/useSemanticElements: role="search" on a form is a search landmark in every browser; the <search> element is a generic element before Safari 17 */}
        <form
          role="search"
          className="min-w-0 flex-1"
          onSubmit={(e) => {
            e.preventDefault();
            // Enter: to the results from the keyboard; on a phone this also
            // puts the keyboard away.
            if (!focusFirstResult()) inputRef.current?.blur();
          }}
        >
          <input
            ref={inputRef}
            type="search"
            value={query}
            onChange={onChange}
            onKeyDown={onInputKeyDown}
            aria-label="Search your library"
            placeholder="Search your library"
            enterKeyHint="search"
            autoComplete="off"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            className="search-input"
          />
        </form>
        <button type="button" onClick={onClose} className="header-button">
          Done
        </button>
      </div>

      <div ref={resultsRef} className="px-2 pt-1 pb-16">
        {/* Announces a new result set without counting it (F-18). */}
        <output className="sr-only">
          {results && results.cards.length > 0 && trimmed !== ''
            ? `Showing cards matching ${results.query.trim()}`
            : ''}
        </output>

        {trimmed === '' && (
          <p className="mx-auto max-w-sm px-4 py-12 text-center text-sm opacity-60">
            Search titles, notes, and the keywords you gave your cards.
          </p>
        )}

        {trimmed !== '' && failed && (
          <p role="alert" className="mx-auto max-w-sm px-4 py-12 text-center text-sm opacity-70">
            Search isn’t available right now. Try again in a moment.
          </p>
        )}

        {trimmed !== '' && !failed && !results && slow && (
          <p className="mx-auto max-w-sm px-4 py-12 text-center text-sm opacity-60">Searching…</p>
        )}

        {trimmed !== '' && !failed && results && results.cards.length === 0 && (
          <p className="mx-auto max-w-sm px-4 py-12 text-center text-sm opacity-70">
            Nothing in your library matches “{results.query.trim()}”.
          </p>
        )}

        {trimmed !== '' && results && results.cards.length > 0 && (
          <ResultsGrid
            key={results.generation}
            cards={results.cards}
            scroller={dialogRef}
            topInset={headerHeight}
            label={`Cards matching ${results.query.trim()}`}
            returnFocusTo={returnFocusTo}
            onFocusReturned={onFocusReturned}
            onOpen={open}
            onExitTop={focusInput}
          />
        )}
      </div>
    </dialog>
  );
}
