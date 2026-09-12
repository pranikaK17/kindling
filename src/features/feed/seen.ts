import type { MasonryLayout } from '@/core/algo/masonry';
import type { Id } from '@/core/db/models';
import type { Repository } from '@/core/db/repo';

/**
 * "Actually viewed" (§7.1 step 1): what counts as a view, and how views reach
 * storage without a write on the scroll path.
 *
 * A card counts once most of it has rested in the viewport. Flinging past a
 * card is not seeing it, and counting it would grow its stability and push it
 * down the next feed on the strength of a blur. The decision is geometry the
 * feed already has, so no IntersectionObserver per tile is needed.
 */

/** How much of a tile's height must be on screen. */
export const SEEN_FRACTION = 0.6;
/** How long the page must rest before the tiles on it count as seen. */
export const DWELL_MS = 1000;
/** How long views batch before one transaction writes them. */
export const FLUSH_MS = 4000;

/** Feed positions, among `candidates`, with at least SEEN_FRACTION of their height in [top, bottom). */
export function restingIndices(
  layout: MasonryLayout,
  candidates: readonly number[],
  top: number,
  bottom: number,
): number[] {
  return candidates.filter((index) => {
    const p = layout.placements[index];
    if (!p) return false;
    const visible = Math.min(bottom, p.y + p.height) - Math.max(top, p.y);
    return visible >= p.height * SEEN_FRACTION;
  });
}

type ViewStore = Pick<Repository, 'markSeenMany' | 'pushShown'>;

/**
 * Batches views into one `markSeenMany` and one `pushShown` per flush.
 *
 * Each card counts at most once per feed epoch — scrolling back up over a card
 * is not a second view. A new epoch (pull-to-refresh, a mode change) resets
 * that, and the stability rule already refuses to reward a view a moment after
 * the last one.
 */
export class SeenTracker {
  private readonly pending: Id[] = [];
  private readonly counted = new Set<Id>();
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly store: ViewStore,
    private readonly onFlush: (at: number) => void = () => {},
  ) {}

  record(ids: readonly Id[]): void {
    for (const id of ids) {
      if (this.counted.has(id)) continue;
      this.counted.add(id);
      this.pending.push(id);
    }
    if (this.pending.length > 0 && this.timer === null) {
      this.timer = setTimeout(() => void this.flush(), FLUSH_MS);
    }
  }

  async flush(): Promise<void> {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.pending.length === 0) return;
    const ids = this.pending.splice(0);
    const at = Date.now();
    try {
      await Promise.all([this.store.markSeenMany(ids, at), this.store.pushShown(ids)]);
      this.onFlush(at);
    } catch (error) {
      // Lost views cost ranking accuracy, not data.
      console.warn('[feed] recording views failed:', error);
    }
  }

  /** A new epoch: every card may be seen again. */
  reset(): void {
    this.counted.clear();
  }
}
