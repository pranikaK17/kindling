/**
 * FNV-1a, 32-bit. Small, fast, and stable across platforms and engines.
 *
 * Stability is the requirement, not speed: visual selection (F-6) and retry
 * jitter both derive from this, and a card whose appearance depends on which
 * engine hashed it has no identity after an export/import round trip.
 */
export function hashString(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i += 1) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}
