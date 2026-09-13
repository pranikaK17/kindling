import {
  type MasonryLayout,
  gridFor,
  neighbour,
  packMasonry,
  pageFrom,
  tileHeight,
  visibleIndices,
} from '@/core/algo/masonry';
import { type Card, type Id, type Mode, type ModeFilters, visualRatio } from '@/core/db/models';
import { repo } from '@/core/db/repo';
import { touchSession } from '@/core/storage/settings';
import {
  type FocusEvent,
  type KeyboardEvent,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { Tile } from './Tile';
import { orderFeed } from './order';
import { DWELL_MS, SeenTracker, restingIndices } from './seen';

/**
 * The feed (§6.5, §7.3): a ranked masonry grid, virtualised by hand.
 *
 * Three decisions carry it; ADR 0008 has the reasoning.
 *
 *  1. An epoch is ranked once. Order is computed when the mode, filters or seed
 *     change, from a snapshot of the library, and nothing during the epoch —
 *     not the views it records, not enrichment — reorders it. §7.2's
 *     pagination guarantee needs exactly that.
 *
 *  2. Positions are pure geometry. Heights come from stored ratios, the packer
 *     places every card before any image loads, and only tiles near the
 *     viewport are mounted. The DOM stays the same size at 50 cards or 5,000.
 *
 *  3. A late visual change never moves what is on screen. When a mounted card's
 *     ratio changes, it re-packs only if the card is wholly below the viewport
 *     — which provably moves nothing above it (tests/masonry.test.ts). A card
 *     on screen keeps its box until the next epoch.
 */

export interface FeedSummary {
  libraryEmpty: boolean;
  empty: boolean;
}

export interface FeedProps {
  mode: Mode;
  filters: ModeFilters;
  seed: number;
  /** Height of the sticky header, so keyboard focus never lands beneath it. */
  topInset: number;
  /** True while the card view covers the feed. */
  covered: boolean;
  /** Move focus to this card once, e.g. when the card view closes. */
  returnFocusTo: { id: Id } | null;
  onOpen: (id: Id) => void;
  onSummary: (summary: FeedSummary) => void;
}

interface Epoch {
  key: string;
  order: Id[];
  cards: ReadonlyMap<Id, Card>;
}

/** Viewports mounted above and below the visible one. */
const OVERSCAN = 0.75;
const FOCUS_MARGIN = 12;
const EMPTY_LAYOUT: MasonryLayout = { placements: [], byColumn: [], height: 0 };

const ratioOf = (card: Card | undefined): number => (card ? visualRatio(card.visual) : 1);

/** What a tile renders from. Views change a card's ranking state, not this. */
const renderSignature = (card: Card): string => `${card.title}\u0000${JSON.stringify(card.visual)}`;

const sameIndices = (a: readonly number[], b: readonly number[]): boolean =>
  a.length === b.length && a.every((x, i) => x === b[i]);

export function Feed({
  mode,
  filters,
  seed,
  topInset,
  covered,
  returnFocusTo,
  onOpen,
  onSummary,
}: FeedProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const containerTop = useRef(0);
  const [epoch, setEpoch] = useState<Epoch | null>(null);
  const [patches, setPatches] = useState<ReadonlyMap<Id, Card>>(new Map());
  const [ratioOverrides, setRatioOverrides] = useState<ReadonlyMap<Id, number>>(new Map());
  const [width, setWidth] = useState(0);
  const [mounted, setMounted] = useState<number[]>([]);
  const [active, setActive] = useState(0);
  const [focusWithin, setFocusWithin] = useState(false);
  const [peek, setPeek] = useState<Id | null>(null);
  const pendingFocus = useRef<number | null>(null);
  const tracker = useMemo(() => new SeenTracker(repo, touchSession), []);

  const summaryRef = useRef(onSummary);
  summaryRef.current = onSummary;
  const coveredRef = useRef(covered);
  coveredRef.current = covered;
  const focusWithinRef = useRef(focusWithin);
  focusWithinRef.current = focusWithin;

  const filtersKey = JSON.stringify(filters);
  const epochKey = `${mode.id}|${seed}|${filtersKey}`;

  // ── 1. Rank once per epoch ──

  useEffect(() => {
    let cancelled = false;
    const key = `${mode.id}|${seed}|${filtersKey}`;
    void (async () => {
      // Views recorded under the old epoch must land before the snapshot, or
      // the cards just seen would rank as unseen.
      await tracker.flush();
      const [cards, recentlyShown] = await Promise.all([repo.allCards(), repo.recentlyShown()]);
      const start = performance.now();
      const order = orderFeed({
        cards,
        mode,
        filters: JSON.parse(filtersKey) as ModeFilters,
        seed,
        now: Date.now(),
        recentlyShown,
      });
      // Read by scripts/check-feed.mjs, which measures ranking in real Chromium.
      performance.measure('kindling:rank', {
        start,
        end: performance.now(),
        detail: { cards: cards.length },
      });
      if (cancelled) return;
      tracker.reset();
      setEpoch({ key, order, cards: new Map(cards.map((c) => [c.id, c])) });
      setPatches(new Map());
      setRatioOverrides(new Map());
      setActive(0);
      setPeek(null);
      summaryRef.current({ libraryEmpty: cards.length === 0, empty: order.length === 0 });
    })();
    return () => {
      cancelled = true;
    };
  }, [mode, seed, filtersKey, tracker]);

  // Views are batched; a closing or backgrounded tab must not lose the batch.
  useEffect(() => {
    const flush = (): void => void tracker.flush();
    const onVisibility = (): void => {
      if (document.visibilityState === 'hidden') flush();
    };
    window.addEventListener('pagehide', flush);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.removeEventListener('pagehide', flush);
      document.removeEventListener('visibilitychange', onVisibility);
      flush();
    };
  }, [tracker]);

  // ── 2. Geometry ──

  useLayoutEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    setWidth(Math.floor(el.clientWidth));
    const observer = new ResizeObserver(([entry]) => {
      if (entry) setWidth(Math.floor(entry.contentRect.width));
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const spec = useMemo(() => gridFor(width), [width]);

  const layout = useMemo(() => {
    if (!epoch || width === 0) return EMPTY_LAYOUT;
    const heights = epoch.order.map((id) =>
      tileHeight(ratioOverrides.get(id) ?? ratioOf(epoch.cards.get(id)), spec.columnWidth),
    );
    return packMasonry(heights, spec);
  }, [epoch, spec, width, ratioOverrides]);

  const indexById = useMemo(
    () => new Map((epoch?.order ?? []).map((id, i) => [id, i] as const)),
    [epoch],
  );

  useLayoutEffect(() => {
    const el = containerRef.current;
    if (el) containerTop.current = el.getBoundingClientRect().top + window.scrollY;
  });

  // ── Viewport: what to mount, and what has been seen ──

  useEffect(() => {
    if (!epoch) return;
    let frame = 0;
    let dwell: ReturnType<typeof setTimeout> | undefined;
    let scrolled = false;

    const update = (): void => {
      frame = 0;
      const vh = window.innerHeight;
      const top = window.scrollY - containerTop.current;
      const next = visibleIndices(layout, top - vh * OVERSCAN, top + vh * (1 + OVERSCAN));
      setMounted((prev) => (sameIndices(prev, next) ? prev : next));
      if (scrolled) setPeek(null);

      // Keep the roving tabindex on screen, so Tab into the grid lands on
      // something the user can see.
      if (!focusWithinRef.current) {
        const first = visibleIndices(layout, top + topInset, top + vh)[0];
        if (first !== undefined) setActive(first);
      }

      clearTimeout(dwell);
      dwell = setTimeout(() => {
        if (coveredRef.current || document.visibilityState !== 'visible') return;
        const viewTop = window.scrollY - containerTop.current + topInset;
        const viewBottom = window.scrollY - containerTop.current + window.innerHeight;
        const onScreen = visibleIndices(layout, viewTop, viewBottom);
        tracker.record(
          restingIndices(layout, onScreen, viewTop, viewBottom).map((i) => epoch.order[i] as Id),
        );
      }, DWELL_MS);
    };

    const onScroll = (): void => {
      scrolled = true;
      if (!frame) frame = requestAnimationFrame(update);
    };

    update();
    window.addEventListener('scroll', onScroll, { passive: true });
    window.addEventListener('resize', onScroll);
    return () => {
      cancelAnimationFrame(frame);
      clearTimeout(dwell);
      window.removeEventListener('scroll', onScroll);
      window.removeEventListener('resize', onScroll);
    };
  }, [epoch, layout, topInset, tracker]);

  // ── 3. Live updates for mounted cards ──

  const latest = useRef({ epoch, patches, ratioOverrides, layout, indexById });
  latest.current = { epoch, patches, ratioOverrides, layout, indexById };

  const mountedIds = useMemo(
    () =>
      epoch ? mounted.map((i) => epoch.order[i]).filter((id): id is Id => id !== undefined) : [],
    [epoch, mounted],
  );

  useEffect(() => {
    if (mountedIds.length === 0) return;
    return repo.observeCards(mountedIds, (cards) => {
      const now = latest.current;
      if (!now.epoch) return;
      let nextPatches: Map<Id, Card> | null = null;
      let nextOverrides: Map<Id, number> | null = null;

      for (const card of cards) {
        const before = now.patches.get(card.id) ?? now.epoch.cards.get(card.id);
        if (!before || renderSignature(before) === renderSignature(card)) continue;
        nextPatches ??= new Map(now.patches);
        nextPatches.set(card.id, card);

        const laidOut = now.ratioOverrides.get(card.id) ?? ratioOf(now.epoch.cards.get(card.id));
        const ratio = ratioOf(card);
        if (Math.abs(laidOut - ratio) < 1e-6) continue;
        const index = now.indexById.get(card.id);
        const placement = index === undefined ? undefined : now.layout.placements[index];
        const viewportBottom = window.scrollY - containerTop.current + window.innerHeight;
        if (placement && placement.y >= viewportBottom) {
          nextOverrides ??= new Map(now.ratioOverrides);
          nextOverrides.set(card.id, ratio);
        }
      }

      if (nextPatches) setPatches(nextPatches);
      if (nextOverrides) setRatioOverrides(nextOverrides);
    });
  }, [mountedIds]);

  // ── Keyboard (§9.2) ──

  const focusIndex = useCallback(
    (index: number) => {
      const p = layout.placements[index];
      if (!p) return;
      const tileTop = containerTop.current + p.y;
      const viewTop = window.scrollY + topInset;
      const viewBottom = window.scrollY + window.innerHeight;
      if (tileTop < viewTop) {
        window.scrollTo({ top: tileTop - topInset - FOCUS_MARGIN });
      } else if (tileTop + p.height > viewBottom) {
        const alignBottom = tileTop + p.height - window.innerHeight + FOCUS_MARGIN;
        window.scrollTo({ top: Math.min(tileTop - topInset - FOCUS_MARGIN, alignBottom) });
      }
      setActive(index);
      // Focus a mounted tile now. Leaving it to the next render is not enough:
      // closing a card returns focus to the tile that is already active, so
      // setActive changes nothing and no render follows (§9.2).
      const el = containerRef.current?.querySelector<HTMLElement>(`[data-index="${index}"]`);
      if (el) el.focus({ preventScroll: true });
      else pendingFocus.current = index;
    },
    [layout, topInset],
  );

  // A tile scrolled into view by focusIndex mounts on a later render.
  useEffect(() => {
    const index = pendingFocus.current;
    if (index === null) return;
    const el = containerRef.current?.querySelector<HTMLElement>(`[data-index="${index}"]`);
    if (!el) return;
    pendingFocus.current = null;
    el.focus({ preventScroll: true });
  });

  // Once per request. focusIndex and indexById change with every layout and
  // epoch, and re-running on them dragged the page back to this card after a
  // pull-to-refresh or a mode change.
  const returnedFocus = useRef<{ id: Id } | null>(null);
  useEffect(() => {
    if (!returnFocusTo || returnedFocus.current === returnFocusTo) return;
    const index = indexById.get(returnFocusTo.id);
    if (index === undefined) return;
    returnedFocus.current = returnFocusTo;
    focusIndex(index);
  }, [returnFocusTo, indexById, focusIndex]);

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>): void => {
    if (!epoch || epoch.order.length === 0) return;
    let next: number | null;
    switch (e.key) {
      case 'ArrowUp':
      case 'ArrowDown':
      case 'ArrowLeft':
      case 'ArrowRight':
        next = neighbour(
          layout,
          active,
          e.key.slice(5).toLowerCase() as 'up' | 'down' | 'left' | 'right',
        );
        break;
      case 'Home':
        next = 0;
        break;
      case 'End':
        next = epoch.order.length - 1;
        break;
      case 'PageDown':
      case 'PageUp':
        next = pageFrom(
          layout,
          active,
          e.key === 'PageDown' ? 1 : -1,
          window.innerHeight - topInset,
        );
        break;
      case 'Escape':
        if (peek) setPeek(null);
        return;
      default:
        return;
    }
    e.preventDefault();
    if (next !== null) focusIndex(next);
  };

  // The active tile stays mounted while focus is in the grid, even if the user
  // has scrolled it away, so focus is never lost to an unmount.
  const rendered = useMemo(() => {
    if (!epoch) return [];
    if (!focusWithin || active >= epoch.order.length || mounted.includes(active)) return mounted;
    return [...mounted, active].sort((a, b) => a - b);
  }, [epoch, mounted, focusWithin, active]);

  return (
    <div
      ref={containerRef}
      role="feed"
      aria-busy={epoch?.key !== epochKey}
      aria-label={`${mode.name} feed`}
      className="relative"
      style={{ height: layout.height }}
      inert={covered}
      onKeyDown={onKeyDown}
      onFocus={() => setFocusWithin(true)}
      onBlur={(e: FocusEvent<HTMLDivElement>) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setFocusWithin(false);
      }}
    >
      {epoch &&
        rendered.map((index) => {
          const id = epoch.order[index];
          const placement = layout.placements[index];
          const card = id ? (patches.get(id) ?? epoch.cards.get(id)) : undefined;
          if (!id || !placement || !card) return null;
          return (
            <Tile
              key={id}
              card={card}
              index={index}
              placement={placement}
              active={index === active}
              peeked={peek === id}
              onOpen={onOpen}
              onPeek={setPeek}
              onFocusIndex={setActive}
            />
          );
        })}
    </div>
  );
}
