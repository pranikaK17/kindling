import { type RefObject, useEffect } from 'react';

/**
 * Pull-to-refresh (F-17), for touch.
 *
 * Only armed at the very top of the page, and the browser's own gesture is off
 * (`overscroll-behavior` on the root, ui/styles.css), so the pull is ours. The
 * indicator is moved by writing its style directly: a React render per
 * `touchmove` would compete with the scroll for the frame.
 *
 * Listeners are passive. The page is already at the top, so there is no scroll
 * to prevent, and a non-passive `touchmove` would make every scroll on the page
 * wait for this handler.
 */

/** Pull distance, after resistance, that triggers a refresh. */
export const PULL_THRESHOLD = 64;
const RESISTANCE = 0.5;

export function usePullToRefresh(
  onRefresh: () => void,
  indicator: RefObject<HTMLElement | null>,
  enabled: boolean,
): void {
  useEffect(() => {
    if (!enabled) return;
    let startY: number | null = null;
    let distance = 0;

    const show = (d: number, dragging: boolean): void => {
      distance = d;
      const el = indicator.current;
      if (!el) return;
      el.style.transition = dragging ? 'none' : '';
      el.style.transform = `translateY(${Math.min(d, PULL_THRESHOLD * 1.5)}px)`;
      el.style.opacity = String(Math.min(1, d / PULL_THRESHOLD));
      el.dataset.armed = String(d >= PULL_THRESHOLD);
    };

    const onStart = (e: TouchEvent): void => {
      const touch = e.touches[0];
      startY = window.scrollY <= 0 && e.touches.length === 1 && touch ? touch.clientY : null;
    };
    const onMove = (e: TouchEvent): void => {
      const touch = e.touches[0];
      if (startY === null || !touch) return;
      const dy = touch.clientY - startY;
      if (dy <= 0 || window.scrollY > 0) {
        if (distance !== 0) show(0, true);
        return;
      }
      show(dy * RESISTANCE, true);
    };
    const onEnd = (): void => {
      if (startY === null) return;
      startY = null;
      const armed = distance >= PULL_THRESHOLD;
      show(0, false);
      if (armed) onRefresh();
    };

    window.addEventListener('touchstart', onStart, { passive: true });
    window.addEventListener('touchmove', onMove, { passive: true });
    window.addEventListener('touchend', onEnd, { passive: true });
    window.addEventListener('touchcancel', onEnd, { passive: true });
    return () => {
      window.removeEventListener('touchstart', onStart);
      window.removeEventListener('touchmove', onMove);
      window.removeEventListener('touchend', onEnd);
      window.removeEventListener('touchcancel', onEnd);
    };
  }, [onRefresh, indicator, enabled]);
}
