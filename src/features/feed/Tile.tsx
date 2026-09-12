import type { Placement } from '@/core/algo/masonry';
import type { Card, Id, Visual } from '@/core/db/models';
import { QuoteCard } from '@/features/visual/QuoteCard';
import { buildQuoteVisual } from '@/features/visual/quote';
import { memo, useRef } from 'react';
import { placeholderUrl } from './placeholder';
import { useImageChain } from './useImageChain';

/**
 * One card in the feed.
 *
 * Image-only by default (F-15): the title is present for assistive technology
 * and revealed by a long press or keyboard focus, and a tap opens the card.
 * Nothing else — no counts, dates or badges (F-18).
 */

/** Android's own long-press timeout is 400–500ms. */
export const LONG_PRESS_MS = 450;
const MOVE_TOLERANCE_PX = 10;

type ImageVisual = Extract<Visual, { kind: 'image' }>;

export interface TileProps {
  card: Card;
  index: number;
  placement: Placement;
  /** The roving tabindex target (§9.2). */
  active: boolean;
  peeked: boolean;
  onOpen: (id: Id) => void;
  onPeek: (id: Id | null) => void;
  onFocusIndex: (index: number) => void;
}

interface Press {
  x: number;
  y: number;
  long: boolean;
  moved: boolean;
  timer: ReturnType<typeof setTimeout>;
}

export const Tile = memo(function Tile({
  card,
  index,
  placement,
  active,
  peeked,
  onOpen,
  onPeek,
  onFocusIndex,
}: TileProps) {
  const press = useRef<Press | null>(null);
  const title = card.title.trim();
  const label = title || (card.visual.kind === 'image' ? card.visual.alt : card.visual.text);

  return (
    <article
      data-index={index}
      tabIndex={active ? 0 : -1}
      // A feed's set size is unknown by design (ARIA feed pattern), and F-18
      // keeps "item 3 of 2,000" out of the experience for everyone.
      aria-posinset={index + 1}
      aria-setsize={-1}
      aria-label={label}
      className="feed-tile"
      style={{
        width: placement.width,
        height: placement.height,
        transform: `translate(${placement.x}px, ${placement.y}px)`,
      }}
      onFocus={() => onFocusIndex(index)}
      onKeyDown={(e) => {
        // Arrow keys move between tiles (Feed); Enter and Space act on this one.
        if (e.key !== 'Enter' && e.key !== ' ') return;
        e.preventDefault();
        onOpen(card.id);
      }}
      onPointerDown={(e) => {
        if (e.pointerType === 'mouse' && e.button !== 0) return;
        if (press.current) clearTimeout(press.current.timer);
        const start: Press = {
          x: e.clientX,
          y: e.clientY,
          long: false,
          moved: false,
          timer: setTimeout(() => {
            if (press.current !== start || start.moved) return;
            start.long = true;
            onPeek(card.id);
          }, LONG_PRESS_MS),
        };
        press.current = start;
      }}
      onPointerMove={(e) => {
        const p = press.current;
        if (!p || p.moved) return;
        if (Math.hypot(e.clientX - p.x, e.clientY - p.y) > MOVE_TOLERANCE_PX) {
          p.moved = true;
          clearTimeout(p.timer);
        }
      }}
      onPointerUp={() => {
        if (press.current) clearTimeout(press.current.timer);
      }}
      onPointerCancel={() => {
        if (press.current) clearTimeout(press.current.timer);
        press.current = null;
      }}
      onClick={() => {
        const p = press.current;
        press.current = null;
        // A long press already did its job (the title), and a drag is not a tap.
        if (p?.long || p?.moved) return;
        onOpen(card.id);
      }}
      // The long press is ours: no "save image" sheet over the tile.
      onContextMenu={(e) => e.preventDefault()}
    >
      {card.visual.kind === 'quote' ? (
        <QuoteCard visual={card.visual} className="h-full w-full rounded-none" />
      ) : (
        <TileImage visual={card.visual} card={card} />
      )}
      {title && (
        <p className="feed-title" data-visible={peeked} aria-hidden="true">
          {title}
        </p>
      )}
    </article>
  );
});

/**
 * F-5 at render time: every source for this picture failed. Typeset the card
 * rather than show a broken image. Nothing is written, so enrichment or the
 * user can still give it a picture.
 */
export function fallbackQuote(card: Card) {
  return buildQuoteVisual({
    text: card.note?.trim() || card.title.trim() || 'Saved',
    seed: card.id,
  });
}

function TileImage({ visual, card }: { visual: ImageVisual; card: Card }) {
  const chain = useImageChain(visual);

  if (chain.exhausted) {
    return <QuoteCard visual={fallbackQuote(card)} className="h-full w-full rounded-none" />;
  }

  const placeholder = placeholderUrl(visual.thumbhash);
  return (
    <div
      className="feed-image-ground"
      style={{
        backgroundColor: visual.dominant[0],
        ...(placeholder ? { backgroundImage: `url("${placeholder}")` } : {}),
      }}
    >
      {chain.src && (
        <img
          className="feed-image"
          src={chain.src}
          alt={visual.alt}
          width={visual.width}
          height={visual.height}
          decoding="async"
          loading="lazy"
          draggable={false}
          data-loaded={chain.loaded}
          onLoad={chain.onLoad}
          onError={chain.onError}
        />
      )}
    </div>
  );
}
