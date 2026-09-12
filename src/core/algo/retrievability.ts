/**
 * Retrievability decay (§7.1 step 1), after the forgetting curve that FSRS and
 * Anki schedule reviews with.
 *
 *   R(t) = exp(-t / S)      t: days since last seen, S: per-card stability
 *   staleness = 1 - R(t)
 *
 * It saturates, which is the point: a card unseen for 200 days and one unseen
 * for 400 are equally forgotten, where linear recency would keep pushing the
 * older one further up for no reason.
 */

export const DAY_MS = 86_400_000;

/** §7.1: the growth factor on a view, reached when the card had been forgotten. */
export const STABILITY_GROWTH = 1.4;
export const STABILITY_MAX = 365;
/** A never-seen card starts at one day. */
export const STABILITY_SEED = 1;

/**
 * The least stability a card has once the feed has shown it: 14 days.
 *
 * Saving sets S to a day and the PRD grows it ×1.4 per view, so a card seen
 * once is "forgotten" again within about three days and competes, at
 * staleness ≈ 1, with cards unseen for a year. A simulated 90 days of browsing
 * (tests/wander.test.ts) shows the cost: at 2,000 cards Wander kept recycling
 * the same cards and saw 27% of the library, where 78% was reachable. With this
 * floor it saw 76%, and surfaced twice as many new saves; 30 days bought
 * nothing more.
 *
 * FSRS has the same shape: the first review sets stability by its grade rather
 * than growing whatever the card had before it.
 */
export const VIEW_STABILITY_FLOOR = 14;

const clamp01 = (x: number): number => (x > 1 ? 1 : x > 0 ? x : 0);

export function retrievability(elapsedDays: number, stability: number): number {
  if (!(stability > 0) || Number.isNaN(elapsedDays)) return 0;
  return Math.exp(-Math.max(0, elapsedDays) / stability);
}

export const staleness = (elapsedDays: number, stability: number): number =>
  1 - retrievability(elapsedDays, stability);

/**
 * Days since the user last saw the card.
 *
 * A card the feed has never shown was last seen when it was saved: the save
 * sheet showed it. Treating "never shown" as fully forgotten instead would put
 * every capture from today at the top of Wander — the opposite of rediscovery.
 * Clamped at zero so a clock that moved backwards cannot produce negative time.
 */
export function daysSinceSeen(lastSeenAt: number | null, createdAt: number, now: number): number {
  return Math.max(0, now - (lastSeenAt ?? createdAt)) / DAY_MS;
}

/**
 * Stability after a view, given the retrievability at the moment of that view.
 *
 *   S ← S · (1 + 0.4 · (1 − R))
 *
 * The PRD's rule is unconditional, S ← S·1.4 on every view. That rewards
 * massed exposure: a card scrolled past in five sessions on one afternoon
 * would count as five spaced reviews and reach S ≈ 5.4 days without ever
 * having been out of mind. FSRS makes the stability increase vanish as R at
 * review approaches 1, and this keeps that shape with the PRD's constant as
 * the ceiling — ×1.4 for a card that had been forgotten, unchanged for one seen
 * a moment ago — and never below VIEW_STABILITY_FLOOR once viewed.
 */
export function nextStability(
  stability: number,
  retrievabilityAtView: number,
  floor = VIEW_STABILITY_FLOOR,
): number {
  const base = stability > 0 ? stability : STABILITY_SEED;
  const r = Number.isFinite(retrievabilityAtView) ? clamp01(retrievabilityAtView) : 0;
  const grown = base * (1 + (STABILITY_GROWTH - 1) * (1 - r));
  return Math.min(STABILITY_MAX, Math.max(floor, grown));
}
