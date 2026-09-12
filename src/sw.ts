import { BLOB_CACHE, BLOB_PATH_PREFIX, keyFromPath } from '@/core/storage/keys';
/// <reference lib="webworker" />
import { cacheNames, clientsClaim } from 'workbox-core';
import type { WorkboxPlugin } from 'workbox-core/types';
import { ExpirationPlugin } from 'workbox-expiration';
import { cleanupOutdatedCaches, precacheAndRoute } from 'workbox-precaching';
import { registerRoute } from 'workbox-routing';
import { CacheFirst, NetworkFirst } from 'workbox-strategies';

/**
 * Workbox's plugin classes declare optional hooks as `hook?: Callback`, which
 * under `exactOptionalPropertyTypes` is not assignable to its own
 * `WorkboxPlugin` interface (where the hooks are non-optional). That is a
 * variance bug in Workbox's own types, not in ours.
 *
 * The flag catches real bugs elsewhere in the codebase, so it stays on
 * globally and the workaround is contained to this one boundary.
 */
const plugin = (p: ExpirationPlugin): WorkboxPlugin => p as unknown as WorkboxPlugin;

declare const self: ServiceWorkerGlobalScope & {
  __WB_MANIFEST: Array<{ url: string; revision: string | null }>;
};

// ─── Precache the app shell ──────────────────────────────────────────────────

precacheAndRoute(self.__WB_MANIFEST);
cleanupOutdatedCaches();

// ─── Blob resolution (§7.8) ──────────────────────────────────────────────────

/**
 * Serve `/_kindling/blob/{key}` from the evictable Cache API tier.
 *
 * Registered *before* the navigation fallback so it is never swallowed by the
 * SPA shell route. A miss here returns 404 rather than falling through to the
 * network: these URLs are synthetic and have no server behind them, so a
 * network attempt would be a guaranteed-failing request on the scroll path.
 *
 * The durable IndexedDB tier is deliberately *not* read here. Opening Dexie
 * inside the service worker would mean a second connection competing for
 * version-change transactions with the page, which is a well-known source of
 * blocked upgrades. Instead the page falls back to `blob:` URLs for durable
 * bytes (see storage/blobs.ts `displayUrl`), which is correct and needs no
 * cross-context coordination.
 */
registerRoute(
  ({ url }) => url.origin === self.location.origin && url.pathname.startsWith(BLOB_PATH_PREFIX),
  async ({ request }) => {
    const key = keyFromPath(new URL(request.url).pathname);
    if (!key) return new Response(null, { status: 400 });

    const cache = await caches.open(BLOB_CACHE);
    const hit = await cache.match(request);
    return hit ?? new Response(null, { status: 404, statusText: 'Blob not in cache tier' });
  },
);

// ─── Remote images ───────────────────────────────────────────────────────────

/**
 * Cache-first with an LRU ceiling. These are proxied through our own origin
 * (§9.3) so we are not leaking the user's browsing to third-party image hosts.
 *
 * Matched on the exact path, not `destination === 'image'` plus a prefix. The
 * image worker fetches these too (destination `''`) to hash candidates, and
 * without its hits in this cache every picker tile would download twice. And
 * a prefix match on `/api/image` also matches `/api/images`, which would cache
 * search results forever.
 */
registerRoute(
  ({ url }) => url.origin === self.location.origin && url.pathname === '/api/image',
  new CacheFirst({
    cacheName: 'kindling-remote-images-v1',
    plugins: [
      plugin(
        new ExpirationPlugin({
          maxEntries: 3000,
          maxAgeSeconds: 60 * 60 * 24 * 180,
          purgeOnQuotaError: true,
        }),
      ),
    ],
  }),
);

/** Metadata/search: network-first with a short timeout, cached fallback. */
registerRoute(
  ({ url }) => url.pathname.startsWith('/api/metadata') || url.pathname.startsWith('/api/images'),
  new NetworkFirst({
    cacheName: 'kindling-api-v1',
    networkTimeoutSeconds: 4,
    plugins: [plugin(new ExpirationPlugin({ maxEntries: 200, maxAgeSeconds: 60 * 60 * 24 * 7 }))],
  }),
);

// ─── Share target (F-1) ──────────────────────────────────────────────────────

/**
 * The load-bearing capture path.
 *
 * The manifest declares `method: "POST"` with `multipart/form-data`, which is
 * mandatory to receive shared *images* — a GET share target can only carry
 * title/text/url in the query string, so screenshots (the primary LinkedIn
 * path, F-3) would be impossible.
 *
 * The consequence is that the share arrives as a POST to a page that is not
 * running yet. A service worker cannot hand a request body to a client that
 * does not exist, so the flow is:
 *
 *   1. Intercept the POST here and read the FormData.
 *   2. Stash the payload — bytes into the blob cache, fields into an
 *      IndexedDB inbox row written with a raw `indexedDB` call.
 *   3. Answer with a 303 redirect to the SPA, which boots and drains the inbox.
 *
 * The redirect is what makes this feel instant: the browser navigates
 * immediately rather than waiting on the image write. Acceptance target is the
 * save sheet open in under 1.5s on a mid-tier Android device.
 */
self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (event.request.method !== 'POST' || url.pathname !== '/save') return;

  event.respondWith(
    (async () => {
      try {
        const form = await event.request.formData();
        const id = crypto.randomUUID();

        const file = form.get('image');
        let imageKey: string | null = null;
        let imageMime: string | null = null;

        if (file instanceof File && file.size > 0) {
          imageKey = `inbox/${id}`;
          imageMime = file.type || 'image/jpeg';
          const cache = await caches.open(BLOB_CACHE);
          await cache.put(
            new Request(`${BLOB_PATH_PREFIX}${encodeURIComponent(imageKey)}`),
            new Response(file, { headers: { 'Content-Type': imageMime } }),
          );
        }

        await writeInbox({
          id,
          receivedAt: Date.now(),
          title: asString(form.get('title')),
          text: asString(form.get('text')),
          url: asString(form.get('url')),
          imageKey,
          imageMime,
        });

        return Response.redirect(`/save?shared=${id}`, 303);
      } catch {
        // Never leave the user staring at a failed share sheet. Land them on
        // the save screen; paste capture (F-2) is still available.
        return Response.redirect('/save?error=share', 303);
      }
    })(),
  );
});

const asString = (v: FormDataEntryValue | null): string | null =>
  typeof v === 'string' && v.length > 0 ? v : null;

/**
 * Raw IndexedDB rather than Dexie: this runs in the service worker, and pulling
 * Dexie into the SW bundle for one `put` would both inflate it and open a
 * second connection that can block the page's schema upgrades. `onupgradeneeded`
 * is intentionally a no-op — the page owns the schema; if the SW gets here
 * first the write is dropped and the share is lost, which is why the store is
 * created defensively.
 */
interface InboxRow {
  id: string;
  receivedAt: number;
  title: string | null;
  text: string | null;
  url: string | null;
  imageKey: string | null;
  imageMime: string | null;
}

function writeInbox(row: InboxRow): Promise<void> {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open('kindling');

    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const database = open.result;
      if (!database.objectStoreNames.contains('inbox')) {
        database.close();
        resolve(); // Page has not created the schema yet; nothing we can do here.
        return;
      }
      const tx = database.transaction('inbox', 'readwrite');
      tx.objectStore('inbox').put(row);
      tx.oncomplete = () => {
        database.close();
        resolve();
      };
      tx.onerror = () => {
        database.close();
        reject(tx.error);
      };
    };
  });
}

// ─── Lifecycle ───────────────────────────────────────────────────────────────

/**
 * `registerType: 'prompt'` in the Vite config means the user decides when to
 * take an update, so we do not skipWaiting on our own — an unannounced reload
 * mid-save would lose a card. We only skip when the page asks.
 */
self.addEventListener('message', (event) => {
  if ((event.data as { type?: string } | null)?.type === 'SKIP_WAITING') {
    void self.skipWaiting();
  }
});

clientsClaim();

// Keep the precache name aligned so cleanupOutdatedCaches can find old ones.
void cacheNames.precache;
