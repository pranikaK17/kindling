import type { Board, Id, Mode, ModeFilters, Palette } from '@/core/db/models';
import { repo } from '@/core/db/repo';
import { DEFAULT_MODE_NAME, seedNameOf } from '@/core/db/seed';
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
import {
  type ModeEdit,
  type NameProblem,
  canDeleteMode,
  checkModeName,
  editMode,
  modeFromView,
} from './modes';
import { NO_FILTERS, effectiveFilters } from './order';
import { usePullToRefresh } from './pull';

/** Lazy: none is needed to paint the feed (§9.1). */
const CardView = lazy(() => import('./CardView'));
const ViewSheet = lazy(() => import('./ViewSheet'));
const ModeEditor = lazy(() => import('./ModeEditor'));
const SearchScreen = lazy(() => import('@/features/search/SearchScreen'));

/**
 * Home (§12.1, ADR 0009): the mode bar, the feed, and the ways out of it — a
 * card, the view sheet, search, the save sheet.
 */

const SEEDED_ORDER = [DEFAULT_MODE_NAME, 'Build', 'Learn', 'Skim'];

/** An edited seeded mode keeps its seed's place, renamed or not (ADR 0012). */
function sortModes(modes: readonly Mode[]): Mode[] {
  const place = (m: Mode): number => {
    const seed = seedNameOf(m);
    const i = seed === null ? -1 : SEEDED_ORDER.indexOf(seed);
    return i === -1 ? SEEDED_ORDER.length : i;
  };
  return [...modes].sort((a, b) => place(a) - place(b) || a.createdAt - b.createdAt);
}

/** F-19: Wander is the default surface, under whatever name the user gave it. */
const isDefault = (m: Mode): boolean => seedNameOf(m) === DEFAULT_MODE_NAME;

type Sheet = 'view' | 'edit' | null;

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
  const [sheet, setSheet] = useState<Sheet>(null);
  const [boards, setBoards] = useState<Board[]>([]);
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

  // Read when a sheet opens, not at boot: a board made in the card view since
  // must be offered, and nothing on the feed needs them.
  const sheetOpen = sheet !== null;
  useEffect(() => {
    if (!sheetOpen) return;
    let live = true;
    void repo.allBoards().then((all) => {
      if (live) setBoards(all.sort((a, b) => a.createdAt - b.createdAt));
    });
    return () => {
      live = false;
    };
  }, [sheetOpen]);

  // `/?mode=wander` is the manifest's Wander shortcut.
  const requested = route.search.get('mode');
  useEffect(() => {
    if (!modes || !requested) return;
    const wanted = requested.toLowerCase();
    const match =
      modes.find((m) => m.name.toLowerCase() === wanted) ??
      modes.find((m) => seedNameOf(m)?.toLowerCase() === wanted);
    if (match) {
      setActiveId(match.id);
      setSetting('activeModeId', match.id);
    }
    navigate('/', { replace: true });
  }, [modes, requested, navigate]);

  const mode = useMemo(
    () => modes?.find((m) => m.id === activeId) ?? modes?.find(isDefault) ?? modes?.[0] ?? null,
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

  const covered = cardId !== null || sheet !== null || searchOpen;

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
    setSheet(null);
    return null;
  };

  // A retuned mode is a new object, so the feed enters a new epoch and ranks
  // once under the new weights; an unchanged one is the same object, and does
  // not (§7.2, ADR 0008).
  const saveEdit = async (edit: ModeEdit): Promise<NameProblem | null> => {
    if (!mode || !modes) return 'empty';
    const problem = checkModeName(edit.name, modes, mode.id);
    if (problem) return problem;
    const edited = editMode(mode, edit, Date.now());
    if (edited !== mode) {
      await repo.putMode(edited);
      setModes(sortModes(modes.map((m) => (m.id === edited.id ? edited : m))));
      setView({});
    }
    setSheet(null);
    return null;
  };

  const deleteActive = async (): Promise<void> => {
    if (!mode || !modes) return;
    if (!(await repo.deleteMode(mode.id))) return;
    const remaining = modes.filter((m) => m.id !== mode.id);
    setModes(remaining);
    const next = remaining.find(isDefault) ?? remaining[0];
    if (next) selectMode(next.id);
    setSheet(null);
  };

  const fallback = modes?.find(isDefault);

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
            onClick={() => setSheet('view')}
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
              fallback &&
              fallback.id !== mode?.id && (
                <button
                  type="button"
                  onClick={() => selectMode(fallback.id)}
                  className="mt-4 rounded-lg px-4 py-2 text-sm ring-1 ring-white/15"
                >
                  {fallback.name} instead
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

      {sheet === 'view' && mode && (
        <Suspense fallback={null}>
          <ViewSheet
            mode={mode}
            view={view}
            boards={boards}
            onChange={setView}
            onSaveMode={saveMode}
            onEditMode={() => setSheet('edit')}
            onBoards={() => navigate('/boards')}
            onBackup={() => navigate('/backup')}
            onDiagnostics={() => navigate('/diagnostics')}
            onClose={() => setSheet(null)}
          />
        </Suspense>
      )}

      {/* Replaces the view sheet on a tap, never stacks on it: one modal, so
          one Escape closes one dialog. Keyed so a mode switch starts afresh. */}
      {sheet === 'edit' && mode && modes && (
        <Suspense fallback={null}>
          <ModeEditor
            key={mode.id}
            mode={mode}
            boards={boards}
            canDelete={canDeleteMode(modes)}
            onSave={saveEdit}
            onDelete={deleteActive}
            onClose={() => setSheet(null)}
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
