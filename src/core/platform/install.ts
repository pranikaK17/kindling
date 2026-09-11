/**
 * Install prompt plumbing.
 *
 * `beforeinstallprompt` fires once, early, and is only usable later if the
 * event object was captured — so it is captured at module load and offered
 * through this module. Calling `prompt()` requires a user gesture.
 */

interface BeforeInstallPromptEvent extends Event {
  prompt(): Promise<void>;
  readonly userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>;
}

let deferred: BeforeInstallPromptEvent | null = null;
const listeners = new Set<(available: boolean) => void>();

if (typeof window !== 'undefined') {
  window.addEventListener('beforeinstallprompt', (event) => {
    // Suppress the browser's own mini-infobar so we can offer installation at
    // a moment that makes sense — after a first successful save, not on load.
    event.preventDefault();
    deferred = event as BeforeInstallPromptEvent;
    for (const l of listeners) l(true);
  });

  window.addEventListener('appinstalled', () => {
    deferred = null;
    for (const l of listeners) l(false);
  });
}

export const canInstall = (): boolean => deferred !== null;

export function onInstallAvailability(fn: (available: boolean) => void): () => void {
  listeners.add(fn);
  fn(canInstall());
  return () => listeners.delete(fn);
}

/** Returns the user's choice, or null if no prompt was available. */
export async function promptInstall(): Promise<'accepted' | 'dismissed' | null> {
  if (!deferred) return null;
  await deferred.prompt();
  const { outcome } = await deferred.userChoice;
  deferred = null;
  for (const l of listeners) l(false);
  return outcome;
}
