#!/usr/bin/env node
/**
 * Drive backup and restore in a real Chromium, against the production build
 * (§9.4, ADR 0011).
 *
 * The unit tests round-trip a library in Node, under fake-indexeddb and with no
 * Cache API, so every picture lands in one tier there. They cannot show the two
 * tiers split again on restore, the service worker serving a restored variant,
 * a backup leaving through a real download and coming back through a file
 * input, or a restored card drawn exactly as it was. So this seeds the feed
 * check's 2,000-card library, with boards, a mode of the user's and detail
 * variants added, backs it up through the Backup screen, clears the origin
 * entirely, restores the downloaded file through the same screen, and compares
 * the two libraries row for row and byte for byte.
 *
 * The seeded pictures are small synthetic WebPs, so export and restore times
 * say little about a library of phone screenshots. They are reported, never
 * gated.
 *
 *   npm run check:backup                # vite build, then check
 *   npm run check:backup -- --no-build  # use the existing dist/ (CI, after Build)
 *   npm run check:backup -- --headed    # watch it
 */

import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { build, createServer, preview } from 'vite';
import { launch, sleep } from './lib/cdp.mjs';
import {
  CARD_COUNT,
  LIBRARY_EPOCH,
  makeLibrary,
  mulberry32,
  paintImage,
  round,
  seedInPage,
  uuid7,
} from './lib/library.mjs';

const args = new Set(process.argv.slice(2));

const PHONE = { width: 412, height: 915, deviceScaleFactor: 2.625, mobile: true };
const CPU_THROTTLE = 4;
const SESSION_SEED = 0x5eed_f00d;
const BACKUP_NAME = /^kindling-backup-\d{4}-\d{2}-\d{2}\.zip$/;

// ── In-page functions (serialised; never run in Node) ───────────────────────

/** Boards and a mode into IndexedDB, and each detail variant as a copy of its grid variant. */
async function seedExtras({ boards, modes, details }) {
  const cache = await caches.open('kindling-blobs-v1');
  for (const [from, to] of details) {
    const hit = await cache.match(new Request(`/_kindling/blob/${encodeURIComponent(from)}`));
    if (!hit) throw new Error(`no grid variant at ${from}`);
    await cache.put(new Request(`/_kindling/blob/${encodeURIComponent(to)}`), hit);
  }
  await new Promise((resolve, reject) => {
    const open = indexedDB.open('kindling');
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const database = open.result;
      const tx = database.transaction(['boards', 'modes'], 'readwrite');
      for (const b of boards) tx.objectStore('boards').put(b);
      for (const m of modes) tx.objectStore('modes').put(m);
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

/** Every stored row, and a SHA-256 of every picture in each tier. */
async function storedLibrary() {
  const all = (store) =>
    new Promise((resolve, reject) => {
      const open = indexedDB.open('kindling');
      open.onerror = () => reject(open.error);
      open.onsuccess = () => {
        const database = open.result;
        const request = database.transaction(store, 'readonly').objectStore(store).getAll();
        request.onsuccess = () => {
          database.close();
          resolve(request.result);
        };
        request.onerror = () => {
          database.close();
          reject(request.error);
        };
      };
    });
  const hex = async (blob) =>
    [...new Uint8Array(await crypto.subtle.digest('SHA-256', await blob.arrayBuffer()))]
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');

  const [cards, boards, modes, blobs] = await Promise.all(
    ['cards', 'boards', 'modes', 'blobs'].map(all),
  );
  const durable = {};
  for (const row of blobs) durable[row.key] = { sha: await hex(row.data), mime: row.mime };

  const evictable = {};
  const cache = await caches.open('kindling-blobs-v1');
  for (const request of await cache.keys()) {
    const response = await cache.match(request);
    const key = decodeURIComponent(new URL(request.url).pathname.slice('/_kindling/blob/'.length));
    evictable[key] = {
      sha: await hex(await response.blob()),
      type: response.headers.get('Content-Type'),
    };
  }
  return { cards, boards, modes, durable, evictable };
}

function backupState() {
  const main = document.querySelector('main.backup-screen');
  const all = (selector) => [...(main?.querySelectorAll(selector) ?? [])];
  return {
    mounted: main !== null,
    text: main?.textContent ?? '',
    statuses: all('output').map((o) => o.textContent.trim()),
    alerts: all('[role="alert"]').map((a) => a.textContent.trim()),
    save: main?.querySelector('a[download]')?.getAttribute('download') ?? null,
    open: all('button').some((b) => b.textContent.trim() === 'Open your library'),
    resources: performance
      .getEntriesByType('resource')
      .map((e) => e.name.split('/').pop())
      .filter((n) => /\.js/.test(n)),
  };
}

/** How the open card view draws its visual: what a restore must not change. */
async function cardFace() {
  const figure = document.querySelector('dialog.card-view[open] article > figure');
  if (!figure) return null;
  const hex = async (url) => {
    const bytes = await (await fetch(url)).arrayBuffer();
    return [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))]
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
  };

  const quote = figure.querySelector('blockquote');
  if (quote) {
    const face = quote.closest('figure');
    const s = getComputedStyle(face);
    return {
      kind: 'quote',
      text: quote.textContent,
      template: face.className,
      background: s.backgroundColor,
      color: s.color,
      aspectRatio: s.aspectRatio,
    };
  }
  const img = figure.querySelector('img.feed-image');
  if (!img || !img.complete || img.naturalWidth === 0) return { kind: 'image', loading: true };
  const box = getComputedStyle(img.parentElement);
  const src = img.currentSrc;
  return {
    kind: 'image',
    natural: [img.naturalWidth, img.naturalHeight],
    aspectRatio: box.aspectRatio,
    ground: box.backgroundColor,
    alt: img.alt,
    // A durable original is drawn from a blob: URL minted per load, so only
    // its bytes can be compared; a variant's synthetic path is stable.
    source: src.startsWith('blob:') ? 'blob:' : new URL(src).pathname,
    sha: await hex(src),
  };
}

function feedReady() {
  const feed = document.querySelector('main [role="feed"]');
  return (
    feed !== null &&
    feed.getAttribute('aria-busy') === 'false' &&
    feed.querySelector('.feed-tile') !== null
  );
}

function rectOf({ selector, text }) {
  const el = [...document.querySelectorAll(selector)].find(
    (e) => text === undefined || e.textContent.trim() === text,
  );
  if (!el) return null;
  el.scrollIntoView({ block: 'nearest' });
  const r = el.getBoundingClientRect();
  return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
}

// ── Reporting ───────────────────────────────────────────────────────────────

const results = [];
const metrics = {};
const check = (name, pass, detail) => {
  results.push({ name, pass: Boolean(pass), detail });
  const d =
    detail === undefined
      ? ''
      : ` — ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`;
  console.log(`${pass ? '✓' : '✗'} ${name}${d}`);
};

const byId = (rows) => [...rows].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
/** Ids of rows in `a` that `b` lacks or holds differently. */
function differing(a, b) {
  const other = new Map(b.map((r) => [r.id, r]));
  return a.filter((r) => !isDeepStrictEqual(r, other.get(r.id))).map((r) => r.id);
}
const names = (modes) => modes.map((m) => m.name).sort();
const count = (o) => Object.keys(o).length;

// ── Run ─────────────────────────────────────────────────────────────────────

if (!args.has('--no-build')) {
  console.log('Building the production bundle…');
  await build({ logLevel: 'warn' });
}
if (!existsSync('dist/index.html')) {
  console.error('dist/index.html is missing. Run npm run build, or drop --no-build.');
  process.exit(2);
}

// The app's own schema, quote builder and ZIP reader, loaded from source, so
// seeded rows parse as saved ones do and the download is read by the code
// under test.
const ssr = await createServer({
  server: { middlewareMode: true },
  appType: 'custom',
  logLevel: 'warn',
});
const { Board, Card, ExportBundle, Mode } = await ssr.ssrLoadModule('/src/core/db/models.ts');
const { buildQuoteVisual } = await ssr.ssrLoadModule('/src/features/visual/quote.ts');
const { LOCAL_HEADER, crc32, dataOffset, readArchive } =
  await ssr.ssrLoadModule('/src/core/algo/zip.ts');

const library = makeLibrary({ Card, buildQuoteVisual });
const rand = mulberry32(0xbac0);
const boards = ['Kitchen', 'Garden'].map((name, i) =>
  Board.parse({
    id: uuid7(LIBRARY_EPOCH + i, rand),
    createdAt: LIBRARY_EPOCH,
    updatedAt: LIBRARY_EPOCH,
    deletedAt: 0,
    name,
    palette: { ground: '#101014', ink: '#f0ece4', accent: i === 0 ? '#f2c14e' : '#5fd38d' },
  }),
);
const details = [];
library.rows.forEach(({ row }, i) => {
  if (i % 50 === 0) row.boardIds = [boards[i % 100 === 0 ? 0 : 1].id];
  if (row.visual.kind === 'image' && row.visual.originalKey) {
    const { grid } = row.visual.variants;
    const detail = `${row.id}/detail-${grid.key.split('-').pop()}`;
    row.visual.variants.detail = {
      key: detail,
      w: grid.w,
      h: grid.h,
      bytes: 1,
      mime: 'image/webp',
    };
    details.push([grid.key, detail]);
  }
});
const weekend = Mode.parse({
  id: uuid7(LIBRARY_EPOCH + 5, rand),
  createdAt: LIBRARY_EPOCH,
  updatedAt: LIBRARY_EPOCH,
  deletedAt: 0,
  name: 'Weekend',
  palette: { ground: '#0b0b0f', ink: '#f0ece4', accent: '#5fd38d' },
  tagWeights: { octopus: 1 },
  filters: { boardIds: [boards[0].id], anyKeywords: ['octopus'], hasNote: null, hasUrl: null },
  weights: { affinity: 0.6, staleness: 0.8, quality: 0.1, jitter: 0.05, lambda: 0.7 },
  isSeeded: false,
  seedRevision: 0,
});

const pick = (predicate) =>
  library.rows
    .map(({ row }) => row)
    .filter(predicate)
    .slice(0, 3)
    .map((row) => row.id);
const samples = [
  ...pick((r) => r.visual.kind === 'quote'),
  ...pick((r) => r.visual.kind === 'image' && !r.visual.originalKey),
  ...pick((r) => r.visual.kind === 'image' && r.visual.originalKey),
];

const port = 4400 + Math.floor(Math.random() * 400);
const server = await preview({ preview: { port, host: '127.0.0.1' }, logLevel: 'warn' });
const origin = server.resolvedUrls.local[0].replace(/\/$/, '');
const downloads = mkdtempSync(join(tmpdir(), 'kindling-downloads-'));

let session = null;
let exitCode = 1;
try {
  session = await launch({
    origin,
    width: PHONE.width,
    height: PHONE.height,
    headed: args.has('--headed'),
    profilePrefix: 'kindling-backup-',
  });
  const { browser, send, once, evaluate, call, waitFor, navigate, tap, pageErrors } = session;

  const tapElement = async (query) => {
    const point = await call(rectOf, query);
    if (!point) throw new Error(`nothing to tap: ${JSON.stringify(query)}`);
    await tap(point);
  };
  const booted = () =>
    waitFor(
      'service worker in control and the app booted',
      () => ({
        sw: navigator.serviceWorker.controller !== null,
        booted: document.querySelector('header, main') !== null,
      }),
      undefined,
      (s) => s.sw && s.booted,
      30_000,
    );
  const openBackup = async () => {
    await navigate('/backup');
    return waitFor('the Backup screen', backupState, undefined, (s) => s.mounted, 30_000);
  };
  /** The stored library once no view is still being written. */
  const settled = async () => {
    let last = await call(storedLibrary);
    for (let i = 0; i < 10; i += 1) {
      await sleep(1500);
      const next = await call(storedLibrary);
      if (isDeepStrictEqual(last.cards, next.cards)) return next;
      last = next;
    }
    return last;
  };
  const faces = async () => {
    const out = {};
    for (const id of samples) {
      await navigate(`/card/${id}`);
      out[id] = await waitFor(
        `card ${id} drawn`,
        cardFace,
        undefined,
        (f) => f !== null && !f.loading,
        60_000,
      );
    }
    return out;
  };
  const restoreFrom = async (path) => {
    const input = await send('Runtime.evaluate', {
      expression: 'document.querySelector(".backup-screen input[type=file]")',
    });
    if (!input.result.objectId) throw new Error('no file input on the Backup screen');
    await send('Emulation.setCPUThrottlingRate', { rate: CPU_THROTTLE });
    const started = Date.now();
    await send('DOM.setFileInputFiles', { files: [path], objectId: input.result.objectId });
    const state = await waitFor(
      'the restore to finish',
      backupState,
      undefined,
      (s) => s.statuses.includes('Restored.') || s.alerts.length > 0,
      180_000,
    );
    await send('Emulation.setCPUThrottlingRate', { rate: 1 });
    return { state, ms: Date.now() - started };
  };

  await Promise.all([
    send('Runtime.enable'),
    send('Page.enable'),
    send('Log.enable'),
    send('DOM.enable'),
    send('Page.bringToFront'),
  ]);
  await send('Emulation.setDeviceMetricsOverride', PHONE);
  await send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
  await send('Emulation.setFocusEmulationEnabled', { enabled: true });
  await send('Browser.setDownloadBehavior', {
    behavior: 'allowAndName',
    downloadPath: downloads,
    eventsEnabled: true,
  });

  // ── 1. Seed ──
  await navigate('/');
  await booted();
  const homeResources = await call(backupState);
  check(
    'Lazy: no backup code loads with the feed',
    homeResources.resources.length > 0 &&
      !homeResources.resources.some((n) => /Backup|export|restore/i.test(n)),
    homeResources.resources,
  );

  const seeded = await evaluate(
    `(${seedInPage.toString()})(${paintImage.toString()}, ${JSON.stringify({
      images: library.images,
      rows: library.rows,
      deleteKey: 'none',
      seed: SESSION_SEED,
    })})`,
  );
  await call(seedExtras, { boards, modes: [weekend], details });
  console.log(
    `Seeded ${CARD_COUNT} cards: ${seeded.cached} grid and ${details.length} detail variants cached, ${seeded.durable} originals durable, ${boards.length} boards, one mode of the user's`,
  );

  // ── 2. Back up through the screen ──
  const idle = await openBackup();
  const before = await call(storedLibrary);
  check(
    'Backup screen: offers to make a backup and to restore one, with no counts (F-18)',
    /Make a backup/.test(idle.text) &&
      /Choose a backup file/.test(idle.text) &&
      !/\d/.test(idle.text),
    idle.text.slice(0, 160),
  );

  await send('Emulation.setCPUThrottlingRate', { rate: CPU_THROTTLE });
  const exportStarted = Date.now();
  await tapElement({ selector: '.backup-screen button', text: 'Make a backup' });
  const ready = await waitFor(
    'the backup to be ready',
    backupState,
    undefined,
    (s) => s.save !== null || s.alerts.length > 0,
    180_000,
  );
  metrics.exportMs = Date.now() - exportStarted;
  await send('Emulation.setCPUThrottlingRate', { rate: 1 });
  check(
    'Make a backup: a named file is ready to save, and no error is shown',
    ready.save !== null && BACKUP_NAME.test(ready.save) && ready.alerts.length === 0,
    { file: ready.save, alerts: ready.alerts },
  );
  check(
    '…and the screen still shows no counts: its only digits are the date in the file name',
    ready.save !== null && !/\d/.test(ready.text.replaceAll(ready.save, '')),
    ready.statuses,
  );

  const began = once('Browser.downloadWillBegin', 30_000);
  await tapElement({ selector: '.backup-screen a[download]', text: 'Save the backup' });
  const { guid, suggestedFilename } = await began;
  const partial = join(downloads, guid);
  let size = -1;
  for (let i = 0; i < 100; i += 1) {
    await sleep(200);
    const now = existsSync(partial) ? statSync(partial).size : -1;
    if (now > 0 && now === size) break;
    size = now;
  }
  const downloaded = join(downloads, suggestedFilename);
  copyFileSync(partial, downloaded);
  check(
    'Save the backup: the browser downloads it under that name',
    suggestedFilename === ready.save,
    {
      suggestedFilename,
      bytes: size,
    },
  );

  // ── 3. What was downloaded, read in Node by the app's own reader ──
  const archive = new Uint8Array(readFileSync(downloaded));
  const entries = readArchive(archive);
  const bytesOf = (entry) => {
    const local = archive.subarray(entry.offset, entry.offset + LOCAL_HEADER);
    const start = dataOffset(entry, local, archive.length);
    return archive.subarray(start, start + entry.storedSize);
  };
  const bundle = ExportBundle.parse(JSON.parse(new TextDecoder().decode(bytesOf(entries[0]))));
  metrics.archiveBytes = archive.length;
  metrics.bundleBytes = entries[0].size;
  metrics.pictures = entries.length - 1;
  check(
    'The download is a ZIP: kindling.json first, every picture under images/, every CRC correct',
    entries[0].name === 'kindling.json' &&
      entries.slice(1).every((e) => e.name.startsWith('images/')) &&
      entries.every((e) => crc32(bytesOf(e)) === e.crc),
    { entries: entries.length },
  );
  check(
    `The bundle holds all ${CARD_COUNT} cards, both boards and every mode`,
    bundle.cards.length === CARD_COUNT &&
      bundle.boards.length === boards.length &&
      isDeepStrictEqual(names(bundle.modes), names(before.modes)),
    { cards: bundle.cards.length, boards: bundle.boards.length, modes: names(bundle.modes) },
  );
  const storedKeys = [...Object.keys(before.durable), ...Object.keys(before.evictable)].sort();
  check(
    'Every stored picture is in the backup, from both tiers, and nothing else',
    isDeepStrictEqual(Object.keys(bundle.images).sort(), storedKeys),
    { stored: storedKeys.length, inBackup: count(bundle.images) },
  );

  // ── 4. How sample cards are drawn, before anything is cleared ──
  const facesBefore = await faces();

  // ── 5. Clear the origin: another device, as far as storage can tell ──
  await send('Page.navigate', { url: 'about:blank' });
  await sleep(500);
  await send('Storage.clearDataForOrigin', { origin, storageTypes: 'all' });
  await navigate('/');
  await booted();
  const empty = await call(storedLibrary);
  check(
    'Cleared: this origin holds no cards, boards or pictures before the restore',
    empty.cards.length === 0 &&
      empty.boards.length === 0 &&
      count(empty.durable) === 0 &&
      count(empty.evictable) === 0,
    { cards: empty.cards.length, durable: count(empty.durable), cached: count(empty.evictable) },
  );

  // ── 6. Restore through the screen ──
  await openBackup();
  const restored = await restoreFrom(downloaded);
  metrics.restoreMs = restored.ms;
  check(
    'Restore: the chosen file restores, with no error shown',
    restored.state.statuses.includes('Restored.') &&
      restored.state.alerts.length === 0 &&
      restored.state.open,
    restored.state.alerts,
  );

  const after = await call(storedLibrary);
  const changedCards = differing(before.cards, after.cards);
  check(
    `Every card restored exactly: the same ${CARD_COUNT} rows, field for field`,
    after.cards.length === before.cards.length && changedCards.length === 0,
    { before: before.cards.length, after: after.cards.length, differing: changedCards.slice(0, 3) },
  );
  check('Boards restored exactly', isDeepStrictEqual(byId(before.boards), byId(after.boards)));
  check(
    "Modes: the user's mode restored exactly, and this origin's seeded modes not duplicated",
    isDeepStrictEqual(names(before.modes), names(after.modes)) &&
      isDeepStrictEqual(
        before.modes.find((m) => m.name === 'Weekend'),
        after.modes.find((m) => m.name === 'Weekend'),
      ),
    { before: names(before.modes), after: names(after.modes) },
  );
  check(
    'Originals are back in the durable tier (IndexedDB), byte for byte',
    count(before.durable) > 0 && isDeepStrictEqual(before.durable, after.durable),
    { before: count(before.durable), after: count(after.durable) },
  );
  check(
    'Derived variants are back in the evictable tier (Cache API), byte for byte, typed as before',
    count(before.evictable) > 0 && isDeepStrictEqual(before.evictable, after.evictable),
    { before: count(before.evictable), after: count(after.evictable) },
  );

  const variant = Object.keys(before.evictable).find((k) => k.includes('/detail-'));
  const served = await call(async (key) => {
    const response = await fetch(`/_kindling/blob/${encodeURIComponent(key)}`);
    const digest = await crypto.subtle.digest('SHA-256', await response.arrayBuffer());
    return {
      controlled: navigator.serviceWorker.controller !== null,
      status: response.status,
      type: response.headers.get('Content-Type'),
      sha: [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join(''),
    };
  }, variant);
  check(
    'The service worker serves a restored variant at its synthetic URL',
    served.controlled &&
      served.status === 200 &&
      served.type === 'image/webp' &&
      served.sha === before.evictable[variant].sha,
    { key: variant, status: served.status, type: served.type },
  );

  // ── 7. The restored library, drawn ──
  const reloaded = once('Page.loadEventFired', 60_000);
  await tapElement({ selector: '.backup-screen button', text: 'Open your library' });
  await reloaded;
  await waitFor('the feed ranked over the restored library', feedReady, undefined, Boolean, 60_000);
  const drawn = await waitFor(
    'restored pictures drawn in the feed',
    () => document.querySelectorAll('main [role="feed"] img.feed-image[data-loaded="true"]').length,
    undefined,
    (n) => n >= 4,
    30_000,
  ).catch(() => 0);
  check(
    'Open your library: the feed ranks the restored cards and draws their pictures',
    drawn >= 4,
    {
      picturesDrawn: drawn,
    },
  );

  const facesAfter = await faces();
  const redrawn = samples.filter((id) => !isDeepStrictEqual(facesBefore[id], facesAfter[id]));
  check(
    'Nine cards — typeset, remote image, screenshot — are drawn as before: template, colours, ratio, image bytes',
    samples.length === 9 && redrawn.length === 0,
    redrawn.map((id) => ({ id, before: facesBefore[id], after: facesAfter[id] })),
  );

  // ── 8. The same backup, restored again ──
  await openBackup();
  const current = await settled();
  const again = await restoreFrom(downloaded);
  const afterAgain = await call(storedLibrary);
  check(
    'Restoring the same backup again changes nothing, not even the views recorded since',
    again.state.statuses.includes('Restored.') &&
      differing(current.cards, afterAgain.cards).length === 0 &&
      isDeepStrictEqual(current.durable, afterAgain.durable) &&
      isDeepStrictEqual(current.evictable, afterAgain.evictable),
    { differing: differing(current.cards, afterAgain.cards).slice(0, 3) },
  );

  // ── 9. Nothing went wrong along the way ──
  check('No page exceptions or console errors', pageErrors.length === 0, pageErrors.slice(0, 10));

  console.log('\nMetrics:', {
    exportMs: metrics.exportMs,
    restoreMs: metrics.restoreMs,
    archiveMB: round(metrics.archiveBytes / 1_048_576, 2),
    bundleMB: round(metrics.bundleBytes / 1_048_576, 2),
    pictures: metrics.pictures,
  });
  const failed = results.filter((r) => !r.pass).length;
  console.log(
    `\n${results.length - failed}/${results.length} backup checks passed in ${browser}, emulating a ${PHONE.width}×${PHONE.height} phone, export and restore at ${CPU_THROTTLE}× CPU throttle`,
  );
  exitCode = failed === 0 ? 0 : 1;
} catch (error) {
  console.error(error);
  for (const r of results.filter((x) => !x.pass)) console.error(`  failed: ${r.name}`);
} finally {
  await session?.close();
  await server.close();
  await ssr.close();
  rmSync(downloads, { recursive: true, force: true });
  process.exit(exitCode);
}
