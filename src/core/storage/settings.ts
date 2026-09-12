/**
 * The localStorage tier.
 *
 * Small, synchronous, boot-critical values only. Everything here is read during
 * the first paint, and that is the entire justification for using a blocking
 * API at all: reading the theme or the active mode from IndexedDB means one
 * async hop before we know what to render, which is a visible flash of the
 * wrong palette on every cold start.
 *
 * Rules for this tier:
 *  - Nothing whose loss matters. localStorage is cleared by "clear site data",
 *    is absent in some private modes, and is capped at ~5MB.
 *  - No user content, ever. Cards live in IndexedDB.
 *  - Every access is wrapped: Safari in private mode *throws* on access rather
 *    than returning null.
 */

const NS = 'kindling:';

export interface Settings {
  theme: 'system' | 'light' | 'dark';
  activeModeId: string | null;
  /** §7.2: the seed the current feed order is a pure function of. */
  sessionSeed: number;
  /** Last time the feed recorded activity under `sessionSeed`; see `sessionExpired`. */
  sessionActiveAt: number;
  onboarded: boolean;
  /** So we only ask for a persistence grant once per install. */
  persistenceAsked: boolean;
  reducedMotion: boolean | null;
}

export const DEFAULT_SETTINGS: Settings = {
  theme: 'system',
  activeModeId: null,
  sessionSeed: 1,
  sessionActiveAt: 0,
  onboarded: false,
  persistenceAsked: false,
  reducedMotion: null,
};

function raw(key: string): string | null {
  try {
    return localStorage.getItem(NS + key);
  } catch {
    return null;
  }
}

function write(key: string, value: string): void {
  try {
    localStorage.setItem(NS + key, value);
  } catch {
    // Quota exceeded or storage blocked. This tier is by definition
    // non-essential, so a failed write is not an error worth surfacing.
  }
}

export function getSetting<K extends keyof Settings>(key: K): Settings[K] {
  const stored = raw(key);
  if (stored === null) return DEFAULT_SETTINGS[key];
  try {
    return JSON.parse(stored) as Settings[K];
  } catch {
    return DEFAULT_SETTINGS[key];
  }
}

export function setSetting<K extends keyof Settings>(key: K, value: Settings[K]): void {
  write(key, JSON.stringify(value));
}

export function allSettings(): Settings {
  return {
    theme: getSetting('theme'),
    activeModeId: getSetting('activeModeId'),
    sessionSeed: getSetting('sessionSeed'),
    sessionActiveAt: getSetting('sessionActiveAt'),
    onboarded: getSetting('onboarded'),
    persistenceAsked: getSetting('persistenceAsked'),
    reducedMotion: getSetting('reducedMotion'),
  };
}

/**
 * A session ends after 30 minutes without feed activity — the inactivity
 * timeout web analytics has long used as its default session boundary.
 *
 * A new session gets a new shuffle (F-17). Inside one — a reload, or the OS
 * restoring a backgrounded PWA — the seed persists, so the order does not move
 * under the user and no card is shown twice across "pages" (§7.2). Phase 0
 * minted a seed only on first launch, so every later visit replayed the same
 * shuffle until the user thought to pull to refresh.
 */
export const SESSION_IDLE_MS = 30 * 60_000;

export function sessionExpired(now = Date.now()): boolean {
  return (
    getSetting('sessionSeed') === DEFAULT_SETTINGS.sessionSeed ||
    now - getSetting('sessionActiveAt') > SESSION_IDLE_MS
  );
}

export function touchSession(now = Date.now()): void {
  setSetting('sessionActiveAt', now);
}

/**
 * New shuffle seed, for pull-to-refresh (F-17) and new sessions.
 *
 * `Math.random` is right here and wrong in ranking: minting a seed is the one
 * place the order is *meant* to change, and everything downstream of the seed
 * is deterministic.
 */
export function reseed(): number {
  let seed = (Math.random() * 0x1_0000_0000) >>> 0;
  // 1 is the "never seeded" sentinel.
  if (seed === DEFAULT_SETTINGS.sessionSeed) seed += 1;
  setSetting('sessionSeed', seed);
  touchSession();
  return seed;
}
