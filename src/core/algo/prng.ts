/**
 * mulberry32 — 32 bits of state, fast, and well-distributed for non-crypto use.
 *
 * §7.2 names it for the feed shuffle; it lands here first because k-means needs
 * a seeded initialisation. `Math.random()` would make a card's dominant
 * colours differ between two runs over the same bytes.
 */
export function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
