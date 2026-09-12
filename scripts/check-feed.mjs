#!/usr/bin/env node
/**
 * Drive the feed in a real Chromium, against the production build, and report
 * what it measured.
 *
 * Unit tests prove the ranking, the packing and the viewport query. They cannot
 * show layout shift, frame timing, focus, dialogs, touch gestures, the service
 * worker serving a variant, or a view reaching IndexedDB — and Phase 2's three
 * worst bugs were exactly the kind only a browser shows. So this seeds a
 * 2,000-card library and uses the app the way a person on a phone would.
 *
 * The phone is emulated: 412×915 at DPR 2.625, touch, CPU throttled 4×. That
 * approximates a mid-tier Android. It is not one — a desktop CPU slowed down
 * has a different memory bus, GPU, thermal behaviour and image decoder, and
 * headless Chromium rasterises in software. Treat frame timings as relative.
 *
 * No Playwright dependency: DevTools protocol over Node's built-in WebSocket,
 * as in check-worker.mjs.
 *
 *   npm run check:feed                  # vite build, then check
 *   npm run check:feed -- --no-build    # use the existing dist/ (CI, after Build)
 *   npm run check:feed -- --gate-frames # also fail on frame timing
 *   npm run check:feed -- --touch-drag  # scroll as CI's Ubuntu Chrome must (see step 5)
 *   npm run check:feed -- --headed      # watch it
 */

import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { rgbaToThumbHash } from 'thumbhash';
import { build, createServer, preview } from 'vite';

const args = new Set(process.argv.slice(2));
const headed = args.has('--headed');
const gateFrames = args.has('--gate-frames');
const forceDrag = args.has('--touch-drag');

// ── What is being approximated ──────────────────────────────────────────────

const PHONE = { width: 412, height: 915, deviceScaleFactor: 2.625, mobile: true };
const CPU_THROTTLE = 4;
const CARD_COUNT = 2000;
const IMAGE_SHARE = 0.6;
/** Distinct pictures; each image card still gets its own cache key. */
const DISTINCT_IMAGES = 48;
const SESSION_SEED = 0x5eed_f00d;
const SCROLL_STROKE_PX = 720;
const SCROLL_STROKES = 28; // ≈ 20,000px
/** §9.1. */
const CLS_BUDGET = 0.05;
/** Lighthouse flags a DOM above 1,400 elements as excessive. */
const DOM_LIMIT = 1400;
const FRAME_SLOW_MS = 25;

/**
 * Every card is at least 30 days old and has never been seen, so staleness is
 * saturated at exactly 1.0 and the order depends only on the seed and the ids.
 * That makes the expected order computable in Node and the run repeatable.
 */
const LIBRARY_EPOCH = Date.UTC(2026, 0, 1);

const chromePath = [
  process.env.CHROME_PATH,
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/google-chrome',
  '/usr/bin/google-chrome-stable',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
].find((p) => p && existsSync(p));

if (!chromePath) {
  console.error('No Chrome or Chromium found. Set CHROME_PATH.');
  process.exit(2);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ── Deterministic library ───────────────────────────────────────────────────

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** UUIDv7-shaped and seeded, so ids — and therefore jitter — repeat across runs. */
function uuid7(ms, rand) {
  const hex = (n) => Array.from({ length: n }, () => Math.floor(rand() * 16).toString(16)).join('');
  const time = ms.toString(16).padStart(12, '0');
  const variant = (8 + Math.floor(rand() * 4)).toString(16);
  return `${time.slice(0, 8)}-${time.slice(8)}-7${hex(3)}-${variant}${hex(3)}-${hex(12)}`;
}

/**
 * One procedural picture: a two-colour gradient, a soft disc and a
 * deterministic grain, so the WebP carries real texture rather than
 * compressing to nothing. Serialised with toString() and run in the page too,
 * so the ThumbHash computed here describes the pixels the page encodes.
 */
function paintImage(data, w, h, p) {
  const cos = Math.cos(p.angle);
  const sin = Math.sin(p.angle);
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      const u = x / w;
      const v = y / h;
      let t = (u - 0.5) * cos + (v - 0.5) * sin + 0.5;
      t = t < 0 ? 0 : t > 1 ? 1 : t;
      let r = p.c1[0] + (p.c2[0] - p.c1[0]) * t;
      let g = p.c1[1] + (p.c2[1] - p.c1[1]) * t;
      let b = p.c1[2] + (p.c2[2] - p.c1[2]) * t;
      const dx = u - p.cx;
      const dy = ((v - p.cy) * h) / w;
      const d = Math.sqrt(dx * dx + dy * dy) / p.radius;
      if (d < 1) {
        const k = (1 - d) * (1 - d);
        r += (p.c3[0] - r) * k;
        g += (p.c3[1] - g) * k;
        b += (p.c3[2] - b) * k;
      }
      let n = (Math.imul(x, 374761393) + Math.imul(y, 668265263) + p.salt) | 0;
      n = Math.imul(n ^ (n >>> 13), 1274126177);
      const grain = ((((n ^ (n >>> 16)) & 255) - 128) * p.grain) / 128;
      const i = (y * w + x) * 4;
      data[i] = r + grain;
      data[i + 1] = g + grain;
      data[i + 2] = b + grain;
      data[i + 3] = 255;
    }
  }
}

const WORDS = `octopus lighthouse ember glacier compass lantern harbour orchard falcon
  meridian quarry saffron tundra beacon cipher driftwood foxglove granite hollow
  indigo juniper kestrel lagoon marrow nebula obsidian pepper quill rampart sorrel
  thistle umber vessel willow yarrow zenith anchor bramble cobalt dune estuary fern
  gossamer heron ironwood jasper kiln larch moss nettle opal pylon quartz river
  slate tide undertow violet wren`
  .split(/\s+/)
  .filter(Boolean);

/** Phone screenshot, landscape photo, square, portrait — and a 9:19.5 past the 1:2 clamp. */
const RATIOS = [16 / 9, 4 / 3, 1, 3 / 4, 2 / 3, 1080 / 2340];

const hexOf = (rgb) => `#${rgb.map((c) => c.toString(16).padStart(2, '0')).join('')}`;

function makeImages(rand) {
  const colour = () => [0, 0, 0].map(() => 30 + Math.floor(rand() * 200));
  return Array.from({ length: DISTINCT_IMAGES }, (_, i) => {
    const ratio = RATIOS[i % RATIOS.length];
    const params = {
      c1: colour(),
      c2: colour(),
      c3: colour(),
      angle: rand() * Math.PI * 2,
      cx: 0.2 + rand() * 0.6,
      cy: 0.2 + rand() * 0.6,
      radius: 0.2 + rand() * 0.3,
      grain: 10 + rand() * 18,
      salt: Math.floor(rand() * 1e9),
    };
    // ThumbHash takes at most 100px a side (core/algo/thumbhash.ts).
    const tw = ratio >= 1 ? 100 : Math.round(100 * ratio);
    const th = ratio >= 1 ? Math.round(100 / ratio) : 100;
    const rgba = new Uint8ClampedArray(tw * th * 4);
    paintImage(rgba, tw, th, params);
    const thumbhash = Buffer.from(rgbaToThumbHash(tw, th, rgba)).toString('base64');
    return {
      ratio,
      params,
      thumbhash,
      dominant: [hexOf(params.c1), hexOf(params.c3), hexOf(params.c2)],
      // The §7.7 grid variant is 600px wide.
      w: 600,
      h: Math.round(600 / ratio),
    };
  });
}

function sentence(rand, min, max) {
  const target = min + Math.floor(rand() * (max - min));
  const pick = () => WORDS[Math.floor(rand() * WORDS.length)];
  if (rand() < 0.08) return `1. ${pick()} ${pick()} 2. ${pick()} ${pick()} 3. ${pick()}`;
  let s = `The ${pick()}`;
  while (s.length < target) s += ` ${rand() < 0.2 ? 'and the' : ''} ${pick()}`;
  return `${s.replace(/\s+/g, ' ').trim()}.`;
}

function makeLibrary({ Card, buildQuoteVisual }) {
  const rand = mulberry32(20260912);
  const images = makeImages(rand);
  const rows = [];

  for (let i = 0; i < CARD_COUNT; i += 1) {
    const createdAt = LIBRARY_EPOCH - (30 + Math.floor(rand() * 400)) * 86_400_000;
    const id = uuid7(createdAt, rand);
    const keywords = [
      ...new Set(
        Array.from(
          { length: 1 + Math.floor(rand() * 2) },
          () => WORDS[Math.floor(rand() * WORDS.length)],
        ),
      ),
    ];
    const title = `Seed ${String(i).padStart(4, '0')} · ${keywords[0]}`;
    const note = rand() < 0.35 ? sentence(rand, 20, 200) : null;
    const isImage = rand() < IMAGE_SHARE;

    let visual;
    let image = null;
    let url = rand() < 0.8 ? `https://example.com/saved/${i}` : null;

    if (isImage) {
      image = Math.floor(rand() * DISTINCT_IMAGES);
      const im = images[image];
      const shared = i % 40 === 3;
      if (shared) url = null;
      visual = {
        kind: 'image',
        source: shared ? 'shared' : 'og',
        originalKey: shared ? `${id}/orig` : null,
        remoteUrl: null,
        variants: {
          // bytes is filled in by the page once the WebP exists.
          grid: {
            key: `${id}/grid-${image.toString(16)}`,
            w: im.w,
            h: im.h,
            bytes: 1,
            mime: 'image/webp',
          },
          detail: null,
        },
        width: 1200,
        height: Math.round(1200 / im.ratio),
        thumbhash: im.thumbhash,
        dominant: im.dominant,
        alt: `${title}, ${keywords.join(', ')}`,
        attribution: null,
      };
    } else {
      visual = buildQuoteVisual({ text: note ?? sentence(rand, 12, 140), seed: id });
    }

    const card = Card.parse({
      id,
      createdAt,
      updatedAt: createdAt,
      deletedAt: 0,
      title,
      url,
      note,
      keywords,
      boardIds: [],
      visual,
      visualLocked: isImage && i % 20 === 7,
      lastSeenAt: null,
      viewCount: 0,
      openCount: 0,
      stability: 1,
      dhash: isImage ? image.toString(16).padStart(16, '0') : null,
    });
    rows.push({ row: card, image });
  }
  return { images, rows };
}

// ── In-page functions (serialised; never run in Node) ───────────────────────

const OBSERVERS = `(() => {
  const perf = { shifts: [], longtasks: [], lcp: [] };
  window.__perf = perf;
  const describe = (node) => node ? (node.nodeName + '.' + String(node.className && node.className.baseVal !== undefined ? node.className.baseVal : node.className || '')).slice(0, 80) : null;
  const observe = (type, fn) => {
    try { new PerformanceObserver((list) => list.getEntries().forEach(fn)).observe({ type, buffered: true }); }
    catch (e) { perf[type + 'Unsupported'] = true; }
  };
  observe('layout-shift', (e) => perf.shifts.push({ value: e.value, t: e.startTime, input: e.hadRecentInput, sources: (e.sources || []).map((s) => describe(s.node)) }));
  observe('longtask', (e) => perf.longtasks.push({ t: e.startTime, d: e.duration }));
  observe('largest-contentful-paint', (e) => perf.lcp.push({ t: e.startTime, size: e.size, el: describe(e.element) }));
})();`;

async function seedInPage(paint, { images, rows, deleteKey, seed }) {
  const now = Date.now();
  const encoded = [];
  for (const im of images) {
    const canvas = new OffscreenCanvas(im.w, im.h);
    const ctx = canvas.getContext('2d');
    const pixels = ctx.createImageData(im.w, im.h);
    paint(pixels.data, im.w, im.h, im.params);
    ctx.putImageData(pixels, 0, 0);
    encoded.push(await canvas.convertToBlob({ type: 'image/webp', quality: 0.82 }));
  }
  if (encoded.some((b) => b.type !== 'image/webp')) throw new Error('Chromium did not encode WebP');

  const cache = await caches.open('kindling-blobs-v1');
  const puts = [];
  const durable = [];
  for (const { row, image } of rows) {
    if (image === null) continue;
    const blob = encoded[image];
    row.visual.variants.grid.bytes = blob.size;
    puts.push([row.visual.variants.grid.key, blob]);
    if (row.visual.originalKey) {
      durable.push({
        key: row.visual.originalKey,
        data: blob,
        mime: blob.type,
        bytes: blob.size,
        createdAt: now,
        lastAccessedAt: now,
      });
    }
  }
  for (let i = 0; i < puts.length; i += 100) {
    await Promise.all(
      puts.slice(i, i + 100).map(([key, blob]) =>
        cache.put(
          new Request(`/_kindling/blob/${encodeURIComponent(key)}`),
          new Response(blob, {
            headers: {
              'Content-Type': blob.type,
              'Content-Length': String(blob.size),
              'Cache-Control': 'public, max-age=31536000, immutable',
              'X-Kindling-Stored-At': String(now),
            },
          }),
        ),
      ),
    );
  }

  await new Promise((resolve, reject) => {
    const open = indexedDB.open('kindling');
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const database = open.result;
      const tx = database.transaction(['cards', 'blobs'], 'readwrite');
      for (const { row } of rows) tx.objectStore('cards').put(row);
      for (const b of durable) tx.objectStore('blobs').put(b);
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

  const deleted = await cache.delete(
    new Request(`/_kindling/blob/${encodeURIComponent(deleteKey)}`),
  );
  localStorage.setItem('kindling:sessionSeed', JSON.stringify(seed));
  localStorage.setItem('kindling:sessionActiveAt', JSON.stringify(Date.now()));
  const sizes = encoded.map((b) => b.size).sort((a, b) => a - b);
  return {
    cached: puts.length,
    durable: durable.length,
    deleted,
    medianWebp: sizes[sizes.length >> 1],
  };
}

function readStore({ store, keys }) {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open('kindling');
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const database = open.result;
      const tx = database.transaction(store, 'readonly');
      const s = tx.objectStore(store);
      const out = {};
      if (keys) {
        for (const key of keys) {
          const req = s.get(key);
          req.onsuccess = () => {
            out[key] = req.result ?? null;
          };
        }
      } else {
        const req = s.getAll();
        req.onsuccess = () => {
          out.all = req.result;
        };
      }
      tx.oncomplete = () => {
        database.close();
        resolve(keys ? out : out.all);
      };
      tx.onerror = () => {
        database.close();
        reject(tx.error);
      };
    };
  });
}

function feedState() {
  const header = document.querySelector('header');
  const feed = document.querySelector('[role="feed"]');
  const tiles = [...document.querySelectorAll('.feed-tile')]
    .map((el) => {
      const r = el.getBoundingClientRect();
      return {
        index: Number(el.dataset.index),
        label: el.getAttribute('aria-label'),
        x: r.left,
        y: r.top,
        w: r.width,
        h: r.height,
        img: el.querySelector('img') !== null,
        quote: el.querySelector('blockquote') !== null,
      };
    })
    .sort((a, b) => a.index - b.index);
  return {
    path: location.pathname,
    busy: feed ? feed.getAttribute('aria-busy') === 'true' : null,
    tiles,
    scrollY: window.scrollY,
    innerHeight: window.innerHeight,
    headerBottom: header ? header.getBoundingClientRect().bottom : 0,
    nodes: document.getElementsByTagName('*').length,
    seed: localStorage.getItem('kindling:sessionSeed'),
    dialog: document.querySelector('dialog[open]')?.className ?? null,
  };
}

function imageState() {
  const imgs = [...document.querySelectorAll('img')];
  return {
    total: imgs.length,
    loaded: imgs.filter((i) => i.complete && i.naturalWidth > 0).length,
    broken: imgs.filter((i) => i.complete && i.naturalWidth === 0).map((i) => i.src),
    pendingOnScreen: imgs.filter((i) => {
      const r = i.getBoundingClientRect();
      return r.bottom > 0 && r.top < innerHeight && i.dataset.loaded !== 'true';
    }).length,
  };
}

function onScreenLabels(fraction) {
  const top = document.querySelector('header').getBoundingClientRect().bottom;
  return [...document.querySelectorAll('.feed-tile')]
    .filter((el) => {
      const r = el.getBoundingClientRect();
      return Math.min(innerHeight, r.bottom) - Math.max(top, r.top) >= r.height * fraction;
    })
    .map((el) => el.getAttribute('aria-label'));
}

function focusState() {
  const el = document.activeElement;
  const tile = el?.classList?.contains('feed-tile') ?? false;
  const r = el?.getBoundingClientRect?.();
  const top = document.querySelector('header')?.getBoundingClientRect().bottom ?? 0;
  return {
    tile,
    tag: el?.tagName ?? null,
    text: el?.textContent?.trim().slice(0, 40) ?? null,
    index: tile ? Number(el.dataset.index) : null,
    label: tile ? el.getAttribute('aria-label') : null,
    x: r?.left ?? null,
    y: r?.top ?? null,
    visible: r ? r.top >= top - 1 && r.top < innerHeight && r.bottom > top : false,
    focusVisible: el?.matches?.(':focus-visible') ?? false,
    ring: tile ? getComputedStyle(el, '::after').boxShadow : null,
    path: location.pathname,
  };
}

function startScrollProbe() {
  const frames = [];
  const sampled = { maxNodes: 0, maxTiles: 0 };
  let last = 0;
  let on = true;
  const loop = (t) => {
    if (last) frames.push(t - last);
    last = t;
    if (on) requestAnimationFrame(loop);
  };
  const sample = () => {
    sampled.maxNodes = Math.max(sampled.maxNodes, document.getElementsByTagName('*').length);
    sampled.maxTiles = Math.max(sampled.maxTiles, document.querySelectorAll('.feed-tile').length);
  };
  requestAnimationFrame(loop);
  const interval = setInterval(sample, 200);
  window.__scrollProbe = {
    stop() {
      on = false;
      clearInterval(interval);
      sample();
      return { frames, ...sampled, scrollY: window.scrollY };
    },
  };
}

function rectOf({ selector, text, label }) {
  const candidates = [...document.querySelectorAll(selector)];
  const el = candidates.find(
    (e) =>
      (text === undefined || e.textContent.trim() === text) &&
      (label === undefined || e.getAttribute('aria-label') === label),
  );
  if (!el) return null;
  el.scrollIntoView({ block: 'nearest' });
  const r = el.getBoundingClientRect();
  return { x: r.left + r.width / 2, y: r.top + Math.min(r.height / 2, 40) };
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

function largestSessionWindow(shifts) {
  let max = 0;
  let current = 0;
  let start = Number.NEGATIVE_INFINITY;
  let last = Number.NEGATIVE_INFINITY;
  for (const s of shifts.filter((x) => !x.input).sort((a, b) => a.t - b.t)) {
    if (s.t - last > 1000 || s.t - start > 5000) {
      current = 0;
      start = s.t;
    }
    current += s.value;
    last = s.t;
    max = Math.max(max, current);
  }
  return max;
}

const percentile = (sorted, p) =>
  sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))] ?? 0;
const round = (x, digits = 1) => Number(x.toFixed(digits));

// ── Run ─────────────────────────────────────────────────────────────────────

if (!args.has('--no-build')) {
  console.log('Building the production bundle…');
  await build({ logLevel: 'warn' });
}
if (!existsSync('dist/index.html')) {
  console.error('dist/index.html is missing. Run npm run build, or drop --no-build.');
  process.exit(2);
}

// The app's own schema, quote builder and ranker, loaded from source, so the
// seeded rows parse exactly as saved ones do and the expected order comes
// from the code under test.
const ssr = await createServer({
  server: { middlewareMode: true },
  appType: 'custom',
  logLevel: 'warn',
});
const { Card } = await ssr.ssrLoadModule('/src/core/db/models.ts');
const { buildQuoteVisual } = await ssr.ssrLoadModule('/src/features/visual/quote.ts');
const { orderFeed } = await ssr.ssrLoadModule('/src/features/feed/order.ts');
const library = makeLibrary({ Card, buildQuoteVisual });
const byId = new Map(library.rows.map(({ row }) => [row.id, row]));
const idByTitle = new Map(library.rows.map(({ row }) => [row.title, row.id]));

const port = 4400 + Math.floor(Math.random() * 400);
const server = await preview({ preview: { port, host: '127.0.0.1' }, logLevel: 'warn' });
const origin = server.resolvedUrls.local[0].replace(/\/$/, '');

const profile = mkdtempSync(join(tmpdir(), 'kindling-feed-'));
const debugPort = 9300 + Math.floor(Math.random() * 500);
const chrome = spawn(
  chromePath,
  [
    ...(headed ? [] : ['--headless=new']),
    `--remote-debugging-port=${debugPort}`,
    `--user-data-dir=${profile}`,
    `--window-size=${PHONE.width},${PHONE.height}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--hide-scrollbars',
    ...(process.env.CI ? ['--no-sandbox'] : []),
    'about:blank',
  ],
  { stdio: 'ignore' },
);

let exitCode = 1;
try {
  const devtools = `http://127.0.0.1:${debugPort}`;
  let target = null;
  for (let i = 0; i < 100 && !target; i += 1) {
    try {
      const res = await fetch(`${devtools}/json/new?about:blank`, { method: 'PUT' });
      if (res.ok) target = await res.json();
    } catch {
      // DevTools not listening yet.
    }
    if (!target) await sleep(100);
  }
  if (!target) throw new Error('Chrome never exposed the DevTools protocol');
  const { Browser: browser } = await (await fetch(`${devtools}/json/version`)).json();

  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = reject;
  });

  let nextId = 0;
  const pending = new Map();
  const listeners = new Map();
  const pageErrors = [];
  /** A 404 for the blob this run deleted on purpose is the F-5 test, not a fault. */
  let expectedMissing = null;

  ws.onmessage = (event) => {
    const msg = JSON.parse(event.data);
    if (msg.id !== undefined) {
      pending.get(msg.id)?.(msg);
      pending.delete(msg.id);
      return;
    }
    for (const fn of listeners.get(msg.method) ?? []) fn(msg.params);
    if (msg.method === 'Runtime.exceptionThrown') {
      const d = msg.params.exceptionDetails;
      pageErrors.push(`exception: ${d?.exception?.description ?? d?.text}`);
    } else if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') {
      pageErrors.push(
        `console.error: ${msg.params.args.map((a) => a.value ?? a.description).join(' ')}`,
      );
    } else if (msg.method === 'Log.entryAdded' && msg.params.entry.level === 'error') {
      const { url = '', text } = msg.params.entry;
      if (!(expectedMissing && url.includes(expectedMissing))) pageErrors.push(`${text} ${url}`);
    }
  };

  const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      nextId += 1;
      pending.set(nextId, (msg) =>
        msg.error ? reject(new Error(`${method}: ${msg.error.message}`)) : resolve(msg.result),
      );
      ws.send(JSON.stringify({ id: nextId, method, params }));
    });

  const once = (method, timeout) =>
    new Promise((resolve, reject) => {
      const set = listeners.get(method) ?? new Set();
      listeners.set(method, set);
      const timer = setTimeout(() => {
        set.delete(done);
        reject(new Error(`timed out waiting for ${method}`));
      }, timeout);
      function done(params) {
        clearTimeout(timer);
        set.delete(done);
        resolve(params);
      }
      set.add(done);
    });

  const evaluate = async (expression) => {
    const reply = await send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (reply.exceptionDetails) {
      throw new Error(
        `page: ${reply.exceptionDetails.exception?.description ?? reply.exceptionDetails.text}`,
      );
    }
    return reply.result.value;
  };
  const call = (fn, arg) =>
    evaluate(`(${fn.toString()})(${arg === undefined ? '' : JSON.stringify(arg)})`);

  const waitFor = async (label, fn, arg, predicate, timeout = 20_000) => {
    const deadline = Date.now() + timeout;
    let value;
    while (Date.now() < deadline) {
      value = await call(fn, arg);
      if (predicate(value)) return value;
      await sleep(150);
    }
    throw new Error(`timed out: ${label} (last: ${JSON.stringify(value)?.slice(0, 300)})`);
  };

  const navigate = async (path) => {
    const loaded = once('Page.loadEventFired', 60_000);
    await send('Page.navigate', { url: `${origin}${path}` });
    await loaded;
  };

  const touch = (type, points) => send('Input.dispatchTouchEvent', { type, touchPoints: points });
  const tap = async ({ x, y }) => {
    await touch('touchStart', [{ x, y }]);
    await sleep(60);
    await touch('touchEnd', []);
  };
  const KEYS = {
    Tab: 9,
    Enter: 13,
    Escape: 27,
    ArrowLeft: 37,
    ArrowUp: 38,
    ArrowRight: 39,
    ArrowDown: 40,
  };
  const press = async (key) => {
    const base = {
      key,
      code: key,
      windowsVirtualKeyCode: KEYS[key],
      nativeVirtualKeyCode: KEYS[key],
    };
    await send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...base });
    await send('Input.dispatchKeyEvent', { type: 'keyUp', ...base });
    await sleep(120);
  };
  const tapElement = async (query) => {
    const point = await call(rectOf, query);
    if (!point) throw new Error(`nothing to tap: ${JSON.stringify(query)}`);
    await tap(point);
  };
  const settledFeed = (label) =>
    waitFor(label, feedState, undefined, (s) => s.busy === false && s.tiles.length > 0, 60_000);

  await Promise.all([
    send('Runtime.enable'),
    send('Page.enable'),
    send('Log.enable'),
    send('Page.bringToFront'),
  ]);
  await send('Emulation.setDeviceMetricsOverride', PHONE);
  await send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
  // Headless has no focused window; without this there is no :focus-visible.
  await send('Emulation.setFocusEmulationEnabled', { enabled: true });
  await send('Page.addScriptToEvaluateOnNewDocument', { source: OBSERVERS });

  // ── 1. First load: schema, seeded modes, service worker ──
  await navigate('/');
  await waitFor(
    'service worker in control and the app booted',
    () => ({
      sw: navigator.serviceWorker.controller !== null,
      booted: document.querySelector('header') !== null,
    }),
    undefined,
    (s) => s.sw && s.booted,
    30_000,
  );

  const modes = await call(readStore, { store: 'modes' });
  const wander = modes.find((m) => m.name === 'Wander');
  if (!wander) throw new Error('Wander was not seeded');

  const expected = orderFeed({
    cards: library.rows.map(({ row }) => row),
    mode: wander,
    filters: wander.filters,
    seed: SESSION_SEED,
    now: Date.now(),
    recentlyShown: [],
  });
  const f5Target = expected
    .slice(0, 4)
    .map((id) => byId.get(id))
    .find((c) => c.visual.kind === 'image' && c.visual.source === 'og');
  if (!f5Target)
    throw new Error('No refetchable image card in the first four positions; change SESSION_SEED');
  expectedMissing = encodeURIComponent(f5Target.visual.variants.grid.key);

  // ── 2. Seed 2,000 cards with raw IndexedDB and the Cache API ──
  const seedStart = Date.now();
  const seeded = await evaluate(
    `(${seedInPage.toString()})(${paintImage.toString()}, ${JSON.stringify({
      images: library.images,
      rows: library.rows,
      deleteKey: f5Target.visual.variants.grid.key,
      seed: SESSION_SEED,
    })})`,
  );
  const imageCards = library.rows.filter((r) => r.image !== null).length;
  console.log(
    `Seeded ${CARD_COUNT} cards (${imageCards} image, ${CARD_COUNT - imageCards} quote; ${seeded.durable} shared originals) in ${Date.now() - seedStart}ms; median WebP ${round(seeded.medianWebp / 1024)}KB`,
  );
  check(
    'Seed: every image card has a cached grid variant',
    seeded.cached === imageCards && seeded.deleted,
    seeded,
  );

  // ── 3. The measured load, on a throttled CPU ──
  await send('Emulation.setCPUThrottlingRate', { rate: CPU_THROTTLE });
  await navigate('/');
  const top = await settledFeed('feed ranked after reload');
  await waitFor(
    'on-screen images loaded',
    imageState,
    undefined,
    (s) => s.pendingOnScreen === 0,
    30_000,
  ).catch((e) => console.warn(`  (${e.message})`));
  await sleep(1500);

  const perf = await evaluate('window.__perf');
  const ranks = await evaluate(
    "performance.getEntriesByName('kindling:rank').map((e) => ({ d: e.duration, cards: e.detail?.cards }))",
  );
  const cls = largestSessionWindow(perf.shifts);
  const lcp = perf.lcp.at(-1);
  metrics.load = {
    rankMs: round(ranks[0]?.d ?? Number.NaN),
    rankCount: ranks.length,
    clsLargestWindow: round(cls, 4),
    lcpMs: lcp ? Math.round(lcp.t) : null,
    lcpElement: lcp?.el ?? null,
    longTasks: perf.longtasks.length,
    longestTaskMs: Math.round(Math.max(0, ...perf.longtasks.map((t) => t.d))),
  };
  console.log('Load:', metrics.load);
  if (perf.shifts.length > 0) console.log('  layout shifts:', perf.shifts);

  check(`CLS (largest session window) ≤ ${CLS_BUDGET}`, cls <= CLS_BUDGET, round(cls, 4));
  check(
    'Ranked once for the epoch',
    ranks.length === 1 && ranks[0].cards === CARD_COUNT,
    ranks.map((r) => `${round(r.d)}ms/${r.cards}`).join(', '),
  );

  const shownOrder = top.tiles.slice(0, 10).map((t) => idByTitle.get(t.label));
  check(
    'Order in Chromium matches the order computed in Node (§7.2)',
    shownOrder.length === 10 && shownOrder.every((id, i) => id === expected[i]),
    `${shownOrder.filter((id, i) => id === expected[i]).length}/10 match`,
  );

  // Read once the chain has had time to fail. The snapshot taken as the feed
  // settled can still show the <img> whose request is about to 404.
  const fallback = (
    await waitFor(
      'F-5 fallback rendered',
      feedState,
      undefined,
      (s) => s.tiles.some((t) => t.label === f5Target.title && t.quote),
      10_000,
    ).catch(() => call(feedState))
  ).tiles.find((t) => t.label === f5Target.title);
  check(
    'F-5: a card whose cached variant was deleted renders a typeset card',
    fallback && !fallback.img && fallback.quote,
    fallback ?? 'target tile not mounted',
  );
  const imagesTop = await call(imageState);
  check('No broken <img> at the top', imagesTop.broken.length === 0, imagesTop);

  metrics.top = { tiles: top.tiles.length, nodes: top.nodes };

  // ── 4. Views reach IndexedDB after a rest ──
  const resting = await call(onScreenLabels, 0.7);
  const restingIds = resting.map((l) => idByTitle.get(l));
  const viewed = await waitFor(
    'views recorded',
    readStore,
    { store: 'cards', keys: restingIds },
    (rows) => Object.values(rows).every((r) => r && r.viewCount > 0),
    15_000,
  ).catch(() => null);
  const shown = await call(readStore, { store: 'shown' });
  check(
    `Views: every card resting on screen has viewCount > 0 (${restingIds.length} cards)`,
    viewed !== null && restingIds.length > 0,
  );
  check('Views: rows written to `shown` (§7.2)', shown.length > 0, `${shown.length} rows`);

  // ── 5. Scroll ~20,000px with a touch gesture ──
  await call(startScrollProbe);
  const gestureStart = Date.now();
  const strokeFrom = { x: Math.round(PHONE.width / 2), y: PHONE.height - 150 };
  const synthesizedStrokes = (repeatCount) =>
    send('Input.synthesizeScrollGesture', {
      ...strokeFrom,
      yDistance: -SCROLL_STROKE_PX,
      repeatCount,
      repeatDelayMs: 0,
      gestureSourceType: 'touch',
      speed: 1600,
      preventFling: true,
    });
  // On the Ubuntu runner, Chrome 152's synthesized touch gesture sends a
  // touchstart and no touchmove, so nothing scrolls; mouse and default sources
  // do scroll there. A drag dispatched move by move is still touch. Detected by
  // whether the first stroke moved the page, not by platform, and reported, so
  // frame timings from the two inputs are not compared as if they were one.
  if (!forceDrag) await synthesizedStrokes(1);
  const synthesized = !forceDrag && (await evaluate('window.scrollY')) > 0;
  if (synthesized) {
    await synthesizedStrokes(SCROLL_STROKES - 1);
  } else {
    const steps = SCROLL_STROKE_PX / 20;
    for (let stroke = 0; stroke < SCROLL_STROKES; stroke += 1) {
      await touch('touchStart', [strokeFrom]);
      for (let i = 1; i <= steps; i += 1) {
        await touch('touchMove', [{ x: strokeFrom.x, y: strokeFrom.y - i * 20 }]);
        await sleep(16);
      }
      await touch('touchEnd', []);
      await sleep(50);
    }
  }
  const gestureMs = Date.now() - gestureStart;
  const probe = await evaluate('window.__scrollProbe.stop()');
  const frames = [...probe.frames].sort((a, b) => a - b);
  metrics.scroll = {
    input: synthesized ? 'synthesized touch gesture' : 'dispatched touch drag',
    scrolledPx: Math.round(probe.scrollY),
    gestureMs,
    frames: frames.length,
    medianFrameMs: round(percentile(frames, 0.5)),
    p95FrameMs: round(percentile(frames, 0.95)),
    over25ms: `${round((100 * frames.filter((f) => f > FRAME_SLOW_MS).length) / Math.max(1, frames.length))}%`,
    tilesTop: metrics.top.tiles,
    tilesMax: probe.maxTiles,
    nodesTop: metrics.top.nodes,
    nodesMax: probe.maxNodes,
  };
  console.log('Scroll:', metrics.scroll);

  check('Scrolled at least 19,000px', probe.scrollY >= 19_000, Math.round(probe.scrollY));
  check(
    `DOM stays bounded (≤ ${DOM_LIMIT} elements; tiles ≤ 2× the top's + 10)`,
    probe.maxNodes <= DOM_LIMIT && probe.maxTiles <= metrics.top.tiles * 2 + 10,
    { nodes: [metrics.top.nodes, probe.maxNodes], tiles: [metrics.top.tiles, probe.maxTiles] },
  );
  const frameDetail = `median ${metrics.scroll.medianFrameMs}ms, p95 ${metrics.scroll.p95FrameMs}ms, ${metrics.scroll.over25ms} over ${FRAME_SLOW_MS}ms`;
  const framesOk = percentile(frames, 0.95) <= FRAME_SLOW_MS;
  if (gateFrames) check('Frames: p95 within 25ms', framesOk, frameDetail);
  else console.log(`${framesOk ? '·' : '!'} Frames (reported, not gated): ${frameDetail}`);

  await sleep(2000);
  const imagesDeep = await call(imageState);
  check('No broken <img> after the scroll', imagesDeep.broken.length === 0, imagesDeep);

  // ── 6. Keyboard (§9.2) ──
  await evaluate('document.activeElement?.blur(); window.scrollTo(0, 0)');
  await sleep(800);
  let focus = await call(focusState);
  for (let i = 0; i < 20 && !focus.tile; i += 1) {
    await press('Tab');
    focus = await call(focusState);
  }
  check('Keyboard: Tab reaches a visible tile', focus.tile && focus.visible, focus);
  check(
    'Keyboard: the tile shows :focus-visible with an ::after ring',
    focus.focusVisible && focus.ring && focus.ring !== 'none',
    focus.ring,
  );

  await press('ArrowDown');
  const down = await call(focusState);
  check(
    'Keyboard: ArrowDown moves down the same column',
    down.tile && down.index !== focus.index && down.x === focus.x && down.y > focus.y,
    { from: focus.index, to: down.index },
  );
  await press('ArrowRight');
  const right = await call(focusState);
  check('Keyboard: ArrowRight moves to the next column', right.tile && right.x > down.x, {
    from: down.index,
    to: right.index,
  });
  await press('ArrowLeft');
  const back = await call(focusState);
  check('Keyboard: ArrowLeft returns to the first column', back.tile && back.x === down.x, {
    to: back.index,
  });

  await press('Enter');
  const opened = await waitFor(
    'card view open',
    feedState,
    undefined,
    (s) => s.dialog === 'card-view',
  );
  check(
    'Keyboard: Enter opens /card/{id} in an open <dialog>',
    opened.path === `/card/${idByTitle.get(back.label)}`,
    opened.path,
  );
  await sleep(500);
  await press('Escape');
  const returned = await waitFor(
    'focus returned to the tile',
    focusState,
    undefined,
    (f) => f.path === '/' && f.tile,
    10_000,
  ).catch(() => null);
  const afterClose = returned ?? (await call(focusState));
  check(
    'Keyboard: Escape returns to / with focus on the same tile',
    afterClose.path === '/' && afterClose.tile && afterClose.label === back.label,
    { path: afterClose.path, label: afterClose.label, expected: back.label },
  );

  // ── 7. Touch ──
  await evaluate('document.activeElement?.blur(); window.scrollTo(0, 0)');
  await sleep(600);
  const touchState = await call(feedState);
  const touched = touchState.tiles.find(
    (t) =>
      t.x < PHONE.width / 2 &&
      t.y >= touchState.headerBottom &&
      t.y + t.h <= touchState.innerHeight - 120,
  );
  if (!touched) throw new Error('No fully visible tile to touch');
  const centre = {
    x: Math.round(touched.x + touched.w / 2),
    y: Math.round(touched.y + touched.h / 2),
  };

  await tap(centre);
  const tapped = await waitFor(
    'tap opened the card',
    feedState,
    undefined,
    (s) => s.dialog === 'card-view',
    10_000,
  ).catch(() => call(feedState));
  check(
    'Touch: a tap opens the card',
    tapped.path === `/card/${idByTitle.get(touched.label)}`,
    tapped.path,
  );
  await sleep(400);
  await press('Escape');
  await waitFor(
    'back to the feed',
    feedState,
    undefined,
    (s) => s.path === '/' && !s.dialog,
    10_000,
  );
  await evaluate('document.activeElement?.blur(); window.scrollTo(0, 0)');
  await sleep(600);

  const pressState = await call(feedState);
  const pressTile = pressState.tiles.find((t) => t.label === touched.label) ?? touched;
  const pressPoint = {
    x: Math.round(pressTile.x + pressTile.w / 2),
    y: Math.round(pressTile.y + pressTile.h / 2),
  };
  await touch('touchStart', [pressPoint]);
  await sleep(600);
  const peek = await evaluate(
    `[...document.querySelectorAll('.feed-tile')].find((el) => el.getAttribute('aria-label') === ${JSON.stringify(touched.label)})?.querySelector('.feed-title')?.dataset.visible ?? null`,
  );
  await touch('touchEnd', []);
  await sleep(700);
  const afterPress = await call(feedState);
  check('Touch: a 600ms press reveals the title', peek === 'true', peek);
  check(
    'Touch: the long press does not navigate',
    afterPress.path === '/' && !afterPress.dialog,
    afterPress.path,
  );

  const before = afterPress.tiles.slice(0, 6).map((t) => t.label);
  const seedBefore = afterPress.seed;
  const pullStart = { x: 120, y: 260 };
  await touch('touchStart', [pullStart]);
  for (let i = 1; i <= 16; i += 1) {
    await touch('touchMove', [{ x: pullStart.x, y: pullStart.y + i * 20 }]);
    await sleep(16);
  }
  await touch('touchEnd', []);
  const pulled = await waitFor(
    'pull-to-refresh re-ranked',
    feedState,
    undefined,
    (s) => s.seed !== seedBefore && s.busy === false && s.tiles.length > 0,
    30_000,
  ).catch(() => call(feedState));
  const after = pulled.tiles.slice(0, 6).map((t) => t.label);
  check(
    'Touch: a pull from the top changes sessionSeed and the order',
    pulled.seed !== seedBefore && after.join('|') !== before.join('|'),
    { seed: [seedBefore, pulled.seed] },
  );
  // A new epoch must not drag the page to a card focused under the old one.
  await sleep(1500);
  const afterPull = await evaluate('window.scrollY');
  check('Touch: the refreshed feed starts at the top', afterPull === 0, `scrollY ${afterPull}`);

  // ── 8. Modes ──
  const build = modes.find((m) => m.name === 'Build');
  await tapElement({ selector: 'nav[aria-label="Modes"] button', text: 'Build' });
  const modeState = await waitFor(
    'Build active',
    () => ({
      pressed: [...document.querySelectorAll('nav[aria-label="Modes"] button')]
        .find((b) => b.textContent === 'Build')
        ?.getAttribute('aria-pressed'),
      accent: getComputedStyle(document.documentElement).getPropertyValue('--mode-accent').trim(),
    }),
    undefined,
    (s) => s.pressed === 'true',
    10_000,
  ).catch(() => null);
  check(
    'Modes: Build sets aria-pressed and --mode-accent',
    modeState && modeState.accent.toLowerCase() === build.palette.accent,
    modeState,
  );
  await settledFeed('Build ranked');
  await sleep(1500);
  const afterMode = await evaluate('window.scrollY');
  check('Modes: a new mode starts the feed at the top', afterMode === 0, `scrollY ${afterMode}`);

  await tapElement({ selector: 'header button', text: 'View' });
  await waitFor(
    'view sheet with keywords',
    () => document.querySelectorAll('dialog.view-sheet[open] .mode-chip').length,
    undefined,
    (n) => n > 0,
    15_000,
  );
  const keyword = await evaluate(
    "document.querySelector('dialog.view-sheet .mode-chip').textContent",
  );
  await tapElement({ selector: 'dialog.view-sheet .mode-chip', text: keyword });
  await waitFor(
    'keyword selected',
    () => document.querySelector('dialog.view-sheet .mode-chip')?.getAttribute('aria-pressed'),
    undefined,
    (v) => v === 'true',
    10_000,
  );
  await tapElement({ selector: 'dialog.view-sheet form input' });
  await sleep(200);
  await send('Input.insertText', { text: 'Checked view' });
  await tapElement({ selector: 'dialog.view-sheet form button', text: 'Save' });
  const savedMode = await waitFor(
    'saved view became the active mode',
    () => ({
      sheet: document.querySelector('dialog.view-sheet') !== null,
      pressed:
        [...document.querySelectorAll('nav[aria-label="Modes"] button')]
          .find((b) => b.textContent === 'Checked view')
          ?.getAttribute('aria-pressed') ?? null,
      accent: getComputedStyle(document.documentElement).getPropertyValue('--mode-accent').trim(),
    }),
    undefined,
    (s) => !s.sheet && s.pressed === 'true',
    15_000,
  ).catch(() => null);
  const storedModes = await call(readStore, { store: 'modes' });
  const created = storedModes.find((m) => m.name === 'Checked view');
  check(
    'Modes: the view sheet saves the view as a new, active mode',
    savedMode &&
      created &&
      created.filters.anyKeywords.includes(keyword) &&
      savedMode.accent.toLowerCase() === created.palette.accent,
    { savedMode, filters: created?.filters },
  );
  await settledFeed('saved mode ranked');
  metrics.ranks = await evaluate(
    "performance.getEntriesByName('kindling:rank').map((e) => Math.round(e.duration * 10) / 10)",
  );

  // ── 9. F-6 on a locked card ──
  const locked = library.rows.find(({ row }) => row.visualLocked && row.visual.source === 'og').row;
  await navigate(`/card/${locked.id}`);
  await waitFor(
    'card view for the locked card',
    () =>
      [...document.querySelectorAll('dialog.card-view[open] button')].some(
        (b) => b.textContent === 'Replace picture',
      ),
    undefined,
    Boolean,
    30_000,
  );
  await sleep(1500);
  const lockedBefore = (await call(readStore, { store: 'cards', keys: [locked.id] }))[locked.id];
  await tapElement({ selector: 'dialog.card-view button', text: 'Replace picture' });
  const confirm = await waitFor(
    'confirmation',
    () => ({
      shown: document.querySelector('[role="alertdialog"]') !== null,
      focused: document.activeElement?.textContent?.trim() ?? null,
    }),
    undefined,
    (s) => s.shown,
    10_000,
  ).catch(() => null);
  check(
    'F-6: Replace picture asks first, with "Keep it" focused',
    confirm?.focused === 'Keep it',
    confirm,
  );
  await tapElement({ selector: '[role="alertdialog"] button', text: 'Keep it' });
  await waitFor(
    'confirmation dismissed',
    () => document.querySelector('[role="alertdialog"]') === null,
    undefined,
    Boolean,
    10_000,
  );
  await sleep(800);
  const lockedAfter = (await call(readStore, { store: 'cards', keys: [locked.id] }))[locked.id];
  check(
    'F-6: Keep it changes nothing',
    JSON.stringify(lockedBefore) === JSON.stringify(lockedAfter) &&
      lockedAfter.visualLocked === true,
  );

  // ── 10. prefers-reduced-motion ──
  await press('Escape');
  await waitFor(
    'feed images',
    () => document.querySelectorAll('.feed-image').length,
    undefined,
    (n) => n > 0,
    30_000,
  );
  const transition =
    "parseFloat(getComputedStyle(document.querySelector('.feed-image')).transitionDuration)";
  const normal = await evaluate(transition);
  await send('Emulation.setEmulatedMedia', {
    features: [{ name: 'prefers-reduced-motion', value: 'reduce' }],
  });
  await sleep(300);
  const reduced = await evaluate(transition);
  check(
    'prefers-reduced-motion: reduce makes .feed-image transitions ~0',
    normal > 0.1 && reduced <= 0.001,
    `${normal}s → ${reduced}s`,
  );

  // ── 11. Nothing went wrong along the way ──
  check('No page exceptions or console errors', pageErrors.length === 0, pageErrors.slice(0, 10));

  ws.close();
  const failed = results.filter((r) => !r.pass).length;
  console.log('\nRank durations this run (ms):', metrics.ranks);
  console.log(
    `\n${results.length - failed}/${results.length} feed checks passed in ${browser}, emulating a ${PHONE.width}×${PHONE.height} phone at ${CPU_THROTTLE}× CPU throttle (an approximation of a mid-tier Android, not one)`,
  );
  exitCode = failed === 0 ? 0 : 1;
} catch (error) {
  console.error(error);
  for (const r of results.filter((x) => !x.pass)) console.error(`  failed: ${r.name}`);
} finally {
  const exited = new Promise((resolve) => chrome.once('exit', resolve));
  chrome.kill();
  await Promise.race([exited, sleep(3_000)]);
  await server.close();
  await ssr.close();
  rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  process.exit(exitCode);
}
