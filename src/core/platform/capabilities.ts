/**
 * One codebase, two delivery contexts.
 *
 * A PWA is not a different app from the website — it is the same build plus a
 * manifest and a service worker. What differs is which platform capabilities
 * are actually available, and that is *never* inferred from the user agent.
 * UA sniffing is wrong within a month and wrong across every context that
 * matters here: the same Chrome on the same phone has a share target when
 * installed and none when browsing.
 *
 *  Capability          Website (tab)        Installed PWA
 *  ──────────────────  ───────────────────  ─────────────────────────
 *  Share *target*      no                   yes (Android/Chromium)
 *  Share (outgoing)    often                often
 *  persist()           usually denied       usually granted silently
 *  Standalone chrome   no                   yes
 *  Service worker      yes, after 1st load  yes
 *  File handling       no                   behind a flag
 *
 * The rule this file encodes: feature-detect, then *degrade the path, not the
 * product*. No capability gap is allowed to remove a job-to-be-done — the
 * absence of a share target costs the user a paste instead of a tap (F-2
 * exists precisely as that fallback), not the ability to save.
 */

export type DisplayMode = 'browser' | 'standalone' | 'minimal-ui' | 'fullscreen';

export interface Capabilities {
  /** Running as an installed app rather than in a browser tab. */
  installed: boolean;
  displayMode: DisplayMode;
  /** F-1 is reachable at all. Requires install + a Chromium-family engine. */
  shareTarget: boolean;
  /** Outgoing navigator.share, for the export flow. */
  webShare: boolean;
  serviceWorker: boolean;
  /** A SW is *currently controlling* this page — gates synthetic blob URLs. */
  swControlling: boolean;
  cacheStorage: boolean;
  indexedDB: boolean;
  storageManager: boolean;
  offscreenCanvas: boolean;
  webp: boolean;
  /** Whether the install prompt can still be offered. */
  installable: boolean;
  touch: boolean;
  reducedMotion: boolean;
}

const media = (q: string): boolean =>
  typeof window !== 'undefined' && window.matchMedia?.(q).matches === true;

export function displayMode(): DisplayMode {
  if (media('(display-mode: fullscreen)')) return 'fullscreen';
  if (media('(display-mode: standalone)')) return 'standalone';
  if (media('(display-mode: minimal-ui)')) return 'minimal-ui';
  return 'browser';
}

/**
 * iOS reports installation through a non-standard `navigator.standalone`
 * rather than the display-mode media query, so both are checked.
 */
export function isInstalled(): boolean {
  if (displayMode() !== 'browser') return true;
  const nav = navigator as Navigator & { standalone?: boolean };
  return nav.standalone === true;
}

function supportsWebP(): boolean {
  if (typeof document === 'undefined') return false;
  const canvas = document.createElement('canvas');
  canvas.width = 1;
  canvas.height = 1;
  return canvas.toDataURL('image/webp').startsWith('data:image/webp');
}

export function detectCapabilities(): Capabilities {
  const hasWindow = typeof window !== 'undefined';
  const installed = hasWindow ? isInstalled() : false;
  const serviceWorker = hasWindow && 'serviceWorker' in navigator;

  return {
    installed,
    displayMode: hasWindow ? displayMode() : 'browser',

    // A share target is registered by the *manifest*, so it only exists once
    // the app is installed — and only on engines that implement it. There is
    // no direct feature test, so this is the one place we infer, from the two
    // conditions that are actually necessary.
    shareTarget: installed && serviceWorker && 'share' in navigator,

    webShare: hasWindow && typeof navigator.share === 'function',
    serviceWorker,
    swControlling: serviceWorker && navigator.serviceWorker.controller != null,
    cacheStorage: typeof caches !== 'undefined',
    indexedDB: hasWindow && 'indexedDB' in window,
    storageManager: hasWindow && navigator.storage?.estimate != null,
    offscreenCanvas: typeof OffscreenCanvas !== 'undefined',
    webp: supportsWebP(),
    installable: hasWindow && !installed,
    touch: hasWindow && (navigator.maxTouchPoints ?? 0) > 0,
    reducedMotion: media('(prefers-reduced-motion: reduce)'),
  };
}

/**
 * Which capture affordances to surface. Ordering is by expected use in the
 * current context, not by implementation preference: on an installed phone the
 * share sheet is the primary path and paste is the fallback; in a desktop tab
 * it is exactly the other way around.
 */
export function capturePaths(caps: Capabilities): Array<'share' | 'paste' | 'upload'> {
  return caps.shareTarget ? ['share', 'paste', 'upload'] : ['paste', 'upload'];
}
