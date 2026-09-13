/**
 * The deterministic library the browser checks seed, and the in-page helpers
 * that seed and read it. Shared by check-feed.mjs and check-search.mjs, so both
 * drive the same 2,000 cards and the expected results computed in Node describe
 * exactly the rows in the browser.
 */

import { rgbaToThumbHash } from 'thumbhash';

export const CARD_COUNT = 2000;
export const IMAGE_SHARE = 0.6;
/** Distinct pictures; each image card still gets its own cache key. */
export const DISTINCT_IMAGES = 48;

/**
 * Every card is at least 30 days old and has never been seen, so staleness is
 * saturated at exactly 1.0 and the order depends only on the seed and the ids.
 * That makes the expected order computable in Node and the run repeatable.
 */
export const LIBRARY_EPOCH = Date.UTC(2026, 0, 1);

// ── Deterministic library ───────────────────────────────────────────────────

export function mulberry32(seed) {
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
export function uuid7(ms, rand) {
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
export function paintImage(data, w, h, p) {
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

export const WORDS = `octopus lighthouse ember glacier compass lantern harbour orchard falcon
  meridian quarry saffron tundra beacon cipher driftwood foxglove granite hollow
  indigo juniper kestrel lagoon marrow nebula obsidian pepper quill rampart sorrel
  thistle umber vessel willow yarrow zenith anchor bramble cobalt dune estuary fern
  gossamer heron ironwood jasper kiln larch moss nettle opal pylon quartz river
  slate tide undertow violet wren`
  .split(/\s+/)
  .filter(Boolean);

/** Phone screenshot, landscape photo, square, portrait — and a 9:19.5 past the 1:2 clamp. */
export const RATIOS = [16 / 9, 4 / 3, 1, 3 / 4, 2 / 3, 1080 / 2340];

export const hexOf = (rgb) => `#${rgb.map((c) => c.toString(16).padStart(2, '0')).join('')}`;

export function makeImages(rand) {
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

export function sentence(rand, min, max) {
  const target = min + Math.floor(rand() * (max - min));
  const pick = () => WORDS[Math.floor(rand() * WORDS.length)];
  if (rand() < 0.08) return `1. ${pick()} ${pick()} 2. ${pick()} ${pick()} 3. ${pick()}`;
  let s = `The ${pick()}`;
  while (s.length < target) s += ` ${rand() < 0.2 ? 'and the' : ''} ${pick()}`;
  return `${s.replace(/\s+/g, ' ').trim()}.`;
}

export function makeLibrary({ Card, buildQuoteVisual }) {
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

export const OBSERVERS = `(() => {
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

export async function seedInPage(paint, { images, rows, deleteKey, seed }) {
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

export function readStore({ store, keys }) {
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

export function largestSessionWindow(shifts) {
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

export const percentile = (sorted, p) =>
  sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))] ?? 0;
export const round = (x, digits = 1) => Number(x.toFixed(digits));
