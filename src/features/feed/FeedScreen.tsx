import type { Id, Mode, ModeFilters, Palette } from '@/core/db/models';
import { repo } from '@/core/db/repo';
import { DEFAULT_MODE_NAME } from '@/core/db/seed';
import { canInstall, onInstallAvailability, promptInstall } from '@/core/platform/install';
import { getSetting, reseed, setSetting } from '@/core/storage/settings';
import type { Route } from '@/ui/router';
import {
  Suspense,
  lazy,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { Feed, type FeedSummary } from './Feed';
import { type NameProblem, checkModeName, modeFromView } from './modes';
import { NO_FILTERS, effectiveFilters } from './order';
import { usePullToRefresh } from './pull';

/** Lazy: none is needed to paint the feed (§9.1). */
const CardView = lazy(() => import('./CardView'));
const ViewSheet = lazy(() => import('./ViewSheet'));
const SearchScreen = lazy(() => import('@/features/search/SearchScreen'));

/**
 * Home (§12.1, ADR 0009): the mode bar, the feed, and the ways out of it — a
 * card, the view sheet, search, the save sheet.
 */

const SEEDED_ORDER = [DEFAULT_MODE_NAME, 'Build', 'Learn', 'Skim'];

function sortModes(modes: readonly Mode[]): Mode[] {
  const place = (m: Mode): number => {
    const i = m.isSeeded ? SEEDED_ORDER.indexOf(m.name) : -1;
    return i === -1 ? SEEDED_ORDER.length : i;
  };
  return [...modes].sort((a, b) => place(a) - place(b) || a.createdAt - b.createdAt);
}

/** One style write at the root re-themes everything (ui/styles.css). */
function applyPalette(palette: Palette): void {
  const root = document.documentElement.style;
  root.setProperty('--mode-ground', palette.ground);
  root.setProperty('--mode-ink', palette.ink);
  root.setProperty('--mode-accent', palette.accent);
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', palette.ground);
}

const hasViewFilters = (view: Partial<ModeFilters>): boolean =>
  (view.anyKeywords?.length ?? 0) > 0 ||
  (view.boardIds?.length ?? 0) > 0 ||
  view.hasNote != null ||
  view.hasUrl != null;

const searchPath = (query: string): string =>
  query === '' ? '/search' : `/search?${new URLSearchParams({ q: query })}`;

/** Text entry has first claim on "/". */
const isTyping = (target: EventTarget | null): boolean =>
  target instanceof HTMLElement &&
  (target.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName));

export function FeedScreen({
  route,
  touch,
  cardId,
  pendingShare,
}: {
  route: Route;
  touch: boolean;
  cardId: Id | null;
  pendingShare: boolean;
}) {
  const { navigate, leave } = route;
  const [modes, setModes] = useState<Mode[] | null>(null);
  const [activeId, setActiveId] = useState(() => getSetting('activeModeId'));
  const [view, setView] = useState<Partial<ModeFilters>>({});
  const [seed, setSeed] = useState(() => getSetting('sessionSeed'));
  const [summary, setSummary] = useState<FeedSummary | null>(null);
  const [sheetOpen, setSheetOpen] = useState(false);
  const [returnFocusTo, setReturnFocusTo] = useState<{ id: Id } | null>(null);
  const [searchReturnFocus, setSearchReturnFocus] = useState<{ id: Id } | null>(null);
  const [installable, setInstallable] = useState(canInstall);
  const [headerHeight, setHeaderHeight] = useState(0);
  const headerRef = useRef<HTMLElement>(null);
  const indicatorRef = useRef<HTMLDivElement>(null);
  const searchButtonRef = useRef<HTMLButtonElement>(null);

  // Search is open at /search, and stays open beneath a card opened from it
  // (/card/{id}?from=search&q=…), so closing the card returns to the results.
  const fromSearch = cardId !== null && route.search.get('from') === 'search';
  const searchOpen = route.path === '/search' || fromSearch;
  const searchQuery = route.search.get('q') ?? '';

  useEffect(() => {
    void repo.allModes().then((all) => setModes(sortModes(all)));
  }, []);
  useEffect(() => onInstallAvailability(setInstallable), []);

  // `/?mode=wander` is the manifest's Wander shortcut.
  const requested = route.search.get('mode');
  useEffect(() => {
    if (!modes || !requested) return;
    const match = modes.find((m) => m.name.toLowerCase() === requested.toLowerCase());
    if (match) {
      setActiveId(match.id);
      setSetting('activeModeId', match.id);
    }
    navigate('/', { replace: true });
  }, [modes, requested, navigate]);

  const mode = useMemo(
    () =>
      modes?.find((m) => m.id === activeId) ??
      modes?.find((m) => m.name === DEFAULT_MODE_NAME) ??
      modes?.[0] ??
      null,
    [modes, activeId],
  );
  const filters = useMemo(
    () => (mode ? effectiveFilters(mode.filters, view) : NO_FILTERS),
    [mode, view],
  );

  useEffect(() => {
    if (mode) applyPalette(mode.palette);
  }, [mode]);

  useLayoutEffect(() => {
    const el = headerRef.current;
    if (!el) return;
    const measure = (): void => setHeaderHeight(el.offsetHeight);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const covered = cardId !== null || sheetOpen || searchOpen;

  const refresh = useCallback(() => {
    setSeed(reseed());
    window.scrollTo({ top: 0 });
  }, []);
  usePullToRefresh(refresh, indicatorRef, touch && !covered);

  const onOpen = useCallback((id: Id) => navigate(`/card/${id}`), [navigate]);
  const openSearch = useCallback(() => navigate('/search'), [navigate]);

  // "/" opens search from home, as it does on GitHub and YouTube (§9.2).
  useEffect(() => {
    if (covered) return;
    const onKey = (e: KeyboardEvent): void => {
      if (e.key !== '/' || e.metaKey || e.ctrlKey || e.altKey || e.defaultPrevented) return;
      if (isTyping(e.target)) return;
      e.preventDefault();
      openSearch();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [covered, openSearch]);

  // Focus returns to the card that was open (§9.2) — in search if it was opened
  // from there. Handing a search result to the feed would focus a tile hidden
  // behind the search dialog and scroll the page to it.
  const previousCard = useRef({ id: cardId, fromSearch });
  useEffect(() => {
    const previous = previousCard.current;
    if (previous.id && !cardId) {
      if (previous.fromSearch) setSearchReturnFocus({ id: previous.id });
      else setReturnFocusTo({ id: previous.id });
    }
    previousCard.current = { id: cardId, fromSearch };
  }, [cardId, fromSearch]);

  // Closing search returns focus to the button that opened it.
  const wasSearchOpen = useRef(searchOpen);
  useEffect(() => {
    if (wasSearchOpen.current && !searchOpen && !cardId) searchButtonRef.current?.focus();
    wasSearchOpen.current = searchOpen;
  }, [searchOpen, cardId]);

  const clearSearchReturnFocus = useCallback(() => setSearchReturnFocus(null), []);
  const openFromSearch = useCallback(
    (id: Id, query: string) =>
      navigate(`/card/${id}?${new URLSearchParams({ from: 'search', q: query })}`),
    [navigate],
  );

  const selectMode = (id: string): void => {
    setActiveId(id);
    setSetting('activeModeId', id);
    setView({});
    window.scrollTo({ top: 0 });
  };

  const saveMode = async (name: string): Promise<NameProblem | null> => {
    if (!mode || !modes) return 'empty';
    const problem = checkModeName(name, modes);
    if (problem) return problem;
    const created = modeFromView(mode, name, filters, Date.now());
    await repo.putMode(created);
    setModes(sortModes([...modes, created]));
    selectMode(created.id);
    setSheetOpen(false);
    return null;
  };

  return (
    <>
      <header
        ref={headerRef}
        inert={covered}
        className="sticky top-0 z-20"
        style={{ background: 'var(--mode-ground)' }}
      >
        <div className="flex items-center gap-2 px-3 py-2">
          <nav aria-label="Modes" className="mode-bar flex min-w-0 flex-1 gap-1.5 overflow-x-auto">
            {(modes ?? []).map((m) => (
              <button
                key={m.id}
                type="button"
                aria-pressed={m.id === mode?.id}
                onClick={() => selectMode(m.id)}
                className="mode-chip"
              >
                {m.name}
              </button>
            ))}
          </nav>
          {installable && (
            <button type="button" onClick={() => void promptInstall()} className="header-button">
              Install
            </button>
          )}
          {/* Pull-to-refresh is a touch gesture; this is the same thing for
              everyone else (degrade the path, not the product). */}
          {!touch && (
            <button type="button" onClick={refresh} className="header-button">
              Shuffle
            </button>
          )}
          <button
            ref={searchButtonRef}
            type="button"
            aria-haspopup="dialog"
            aria-keyshortcuts="/"
            onClick={openSearch}
            className="header-button"
          >
            Search
          </button>
          <button
            type="button"
            aria-haspopup="dialog"
            aria-pressed={hasViewFilters(view)}
            onClick={() => setSheetOpen(true)}
            className="header-button"
          >
            View
          </button>
        </div>
      </header>

      <div ref={indicatorRef} aria-hidden="true" className="pull-indicator" />

      <main inert={covered} className="px-2 pt-1 pb-28">
        {pendingShare && (
          <button
            type="button"
            onClick={() => navigate('/save')}
            className="mb-2 w-full rounded-lg px-4 py-3 text-left text-sm ring-1 ring-white/15"
          >
            Something you shared is waiting to be saved.
          </button>
        )}

        {mode && (
          <Feed
            mode={mode}
            filters={filters}
            seed={seed}
            topInset={headerHeight}
            covered={covered}
            returnFocusTo={returnFocusTo}
            onOpen={onOpen}
            onSummary={setSummary}
          />
        )}

        {summary?.libraryEmpty && (
          <section className="mx-auto max-w-sm px-4 py-16 text-center">
            <h1 className="text-xl font-semibold tracking-tight">Nothing saved yet</h1>
            <p className="mt-2 text-sm opacity-60">
              Save a link, a thought or a screenshot, and give it a picture you’ll recognise.
            </p>
          </section>
        )}

        {summary && !summary.libraryEmpty && summary.empty && (
          <section className="mx-auto max-w-sm px-4 py-16 text-center">
            <p className="text-sm opacity-70">Nothing in your library fits this view.</p>
            {hasViewFilters(view) ? (
              <button
                type="button"
                onClick={() => setView({})}
                className="mt-4 rounded-lg px-4 py-2 text-sm ring-1 ring-white/15"
              >
                Clear the view
              </button>
            ) : (
              mode?.name !== DEFAULT_MODE_NAME &&
              modes && (
                <button
                  type="button"
                  onClick={() => {
                    const wander = modes.find((m) => m.name === DEFAULT_MODE_NAME);
                    if (wander) selectMode(wander.id);
                  }}
                  className="mt-4 rounded-lg px-4 py-2 text-sm ring-1 ring-white/15"
                >
                  Wander instead
                </button>
              )
            )}
          </section>
        )}
      </main>

      <button
        type="button"
        inert={covered}
        onClick={() => navigate('/save')}
        className="save-fab"
        aria-label="Save something"
      >
        +
      </button>

      {sheetOpen && mode && (
        <Suspense fallback={null}>
          <ViewSheet
            mode={mode}
            view={view}
            onChange={setView}
            onSaveMode={saveMode}
            onBackup={() => navigate('/backup')}
            onDiagnostics={() => navigate('/diagnostics')}
            onClose={() => setSheetOpen(false)}
          />
        </Suspense>
      )}

      {/* Search defers showModal while a card is above it, so the card is the
          top dialog whichever lazy chunk resolves first. */}
      {searchOpen && (
        <Suspense fallback={null}>
          <SearchScreen
            initialQuery={searchQuery}
            underCard={cardId !== null}
            returnFocusTo={searchReturnFocus}
            onFocusReturned={clearSearchReturnFocus}
            onOpen={openFromSearch}
            onClose={() => leave('/')}
          />
        </Suspense>
      )}

      {cardId && (
        <Suspense fallback={null}>
          <CardView id={cardId} onClose={() => leave(fromSearch ? searchPath(searchQuery) : '/')} />
        </Suspense>
      )}
    </>
  );
}
