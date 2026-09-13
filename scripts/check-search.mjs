#!/usr/bin/env node
/**
 * Drive search in a real Chromium, against the production build, and report
 * what it measured (§6.7, §7.5, ADR 0010).
 *
 * Unit tests prove the index agrees with a brute-force BM25F and with a
 * rebuild; check:worker proves the worker answers as the main thread does.
 * Neither can show a dialog over the feed, focus moving between a search field,
 * a masonry grid and a card view, layout shift, an index built on first use
 * from a real IndexedDB read, or a new save becoming searchable. So this seeds
 * the same 2,000-card library as check-feed.mjs and searches it the way a person
 * would, on the same emulated phone.
 *
 * Expected results come from the app's own search.ts, loaded from source and
 * run over the seeded cards in Node: Chromium's order must match.
 *
 * The 4× CPU throttle slows the page's main thread only. Chrome does not
 * throttle a dedicated worker (ADR 0010), so the index build and each query
 * inside the worker run at full speed here, while the IndexedDB read, the
 * clone and the rendering are throttled. Latency is reported, never gated.
 *
 *   npm run check:search                # vite build, then check
 *   npm run check:search -- --no-build  # use the existing dist/ (CI, after Build)
 *   npm run check:search -- --headed    # watch it
 */

import { existsSync } from 'node:fs';
import { build, createServer, preview } from 'vite';
import { launch, sleep } from './lib/cdp.mjs';
import {
  CARD_COUNT,
  OBSERVERS,
  makeLibrary,
  paintImage,
  percentile,
  readStore,
  round,
  seedInPage,
} from './lib/library.mjs';

const args = new Set(process.argv.slice(2));

const PHONE = { width: 412, height: 915, deviceScaleFactor: 2.625, mobile: true };
const CPU_THROTTLE = 4;
const SESSION_SEED = 0x5eed_f00d;
/** A quick typist on a phone keyboard. */
const TYPING_DELAY_MS = 90;
const QUERY = 'octopus';
const SAVED_TEXT = 'A quokka keeps the lighthouse lamp lit';

/**
 * Event Timing, the app's search measures, and every showModal() — which
 * dialogs were already modal and whether a user action preceded it — on top of
 * check-feed's observers.
 */
const SEARCH_OBSERVERS = `(() => {
  const perf = window.__perf;
  perf.events = [];
  perf.measures = [];
  perf.modals = [];
  const showModal = HTMLDialogElement.prototype.showModal;
  const nameOf = (d) => d.className.split(' ')[0];
  HTMLDialogElement.prototype.showModal = function () {
    perf.modals.push({
      dialog: nameOf(this),
      over: [...document.querySelectorAll('dialog:modal')].map(nameOf),
      activated: navigator.userActivation.isActive,
      path: location.pathname,
    });
    return showModal.call(this);
  };
  try {
    new PerformanceObserver((list) => list.getEntries().forEach((e) => perf.events.push({ name: e.name, d: e.duration, t: e.startTime })))
      .observe({ type: 'event', buffered: true, durationThreshold: 16 });
  } catch (e) { perf.eventUnsupported = true; }
  new PerformanceObserver((list) => list.getEntries().forEach((e) => {
    if (e.name.startsWith('kindling:search')) perf.measures.push({ name: e.name, d: e.duration, t: e.startTime, detail: e.detail });
  })).observe({ type: 'measure', buffered: true });
})();`;

// ── In-page functions (serialised; never run in Node) ───────────────────────

function searchState() {
  const dialog = document.querySelector('dialog.search-view');
  const input = dialog?.querySelector('input[type="search"]') ?? null;
  const grid = dialog?.querySelector('[role="feed"]') ?? null;
  const tiles = grid
    ? [...grid.querySelectorAll('.feed-tile')]
        .map((el) => {
          const r = el.getBoundingClientRect();
          return {
            index: Number(el.dataset.index),
            label: el.getAttribute('aria-label'),
            x: r.left,
            y: r.top,
            w: r.width,
            h: r.height,
          };
        })
        .sort((a, b) => a.index - b.index)
    : [];
  const el = document.activeElement;
  const isTile = el?.classList?.contains('feed-tile') ?? false;
  const r = el?.getBoundingClientRect?.();
  const measures = window.__perf?.measures ?? [];
  const last = (name) => measures.filter((m) => m.name === name).at(-1) ?? null;
  return {
    path: location.pathname + location.search,
    pathname: location.pathname,
    mounted: dialog !== null,
    open: dialog?.open === true,
    cardOpen: document.querySelector('dialog.card-view[open]') !== null,
    openDialogs: document.querySelectorAll('dialog[open]').length,
    value: input?.value ?? null,
    inputFocused: input !== null && el === input,
    tiles,
    // Text a person reads on the search screen, leaving out the tiles' titles.
    text: dialog
      ? [...dialog.querySelectorAll('p, output, button')]
          .filter((n) => !n.closest('.feed-tile'))
          .map((n) => n.textContent.trim())
          .filter(Boolean)
          .join(' | ')
      : '',
    headerText: document.querySelector('header')?.textContent ?? '',
    focus: {
      tag: el?.tagName ?? null,
      tile: isTile,
      inDialog: dialog?.contains(el) ?? false,
      label: isTile ? el.getAttribute('aria-label') : null,
      index: isTile ? Number(el.dataset.index) : null,
      x: r?.left ?? null,
      y: r?.top ?? null,
      focusVisible: el?.matches?.(':focus-visible') ?? false,
      ring: isTile ? getComputedStyle(el, '::after').boxShadow : null,
      text: el?.textContent?.trim().slice(0, 30) ?? null,
    },
    headerButtonFocused:
      (el?.closest?.('header') ?? null) !== null && el?.textContent?.trim() === 'Search',
    scrollY: window.scrollY,
    feedLabels: [...document.querySelectorAll('main [role="feed"] .feed-tile')]
      .sort((a, b) => Number(a.dataset.index) - Number(b.dataset.index))
      .slice(0, 6)
      .map((t) => t.getAttribute('aria-label')),
    renders: measures
      .filter((m) => m.name === 'kindling:search-render')
      .map((m) => ({ q: m.detail.query, d: m.d, results: m.detail.results })),
    lastSync: last('kindling:search-sync'),
    syncs: measures.filter((m) => m.name === 'kindling:search-sync').length,
    ranks: performance.getEntriesByName('kindling:rank').length,
    searchResources: performance
      .getEntriesByType('resource')
      .map((e) => e.name.split('/').pop())
      .filter((n) => /search/i.test(n) && /\.js/.test(n)),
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
const ms = (x) => (typeof x === 'number' ? round(x) : null);
const sameList = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);

// ── Run ─────────────────────────────────────────────────────────────────────

if (!args.has('--no-build')) {
  console.log('Building the production bundle…');
  await build({ logLevel: 'warn' });
}
if (!existsSync('dist/index.html')) {
  console.error('dist/index.html is missing. Run npm run build, or drop --no-build.');
  process.exit(2);
}

// The app's own schema, quote builder and search, loaded from source, so the
// seeded rows parse as saved ones do and expected results come from the code
// under test.
const ssr = await createServer({
  server: { middlewareMode: true },
  appType: 'custom',
  logLevel: 'warn',
});
const { Card } = await ssr.ssrLoadModule('/src/core/db/models.ts');
const { buildQuoteVisual } = await ssr.ssrLoadModule('/src/features/visual/quote.ts');
const { buildIndex, search } = await ssr.ssrLoadModule('/src/core/algo/search.ts');
const { toSearchDoc } = await ssr.ssrLoadModule('/src/features/search/library.ts');
const library = makeLibrary({ Card, buildQuoteVisual });
const byId = new Map(library.rows.map(({ row }) => [row.id, row]));
const idByTitle = new Map(library.rows.map(({ row }) => [row.title, row.id]));
const index = buildIndex(library.rows.map(({ row }) => toSearchDoc(row)));
const expected = (q) => search(index, q).map((h) => h.id);

const port = 4400 + Math.floor(Math.random() * 400);
const server = await preview({ preview: { port, host: '127.0.0.1' }, logLevel: 'warn' });
const origin = server.resolvedUrls.local[0].replace(/\/$/, '');

let session = null;
let exitCode = 1;
try {
  session = await launch({
    origin,
    width: PHONE.width,
    height: PHONE.height,
    headed: args.has('--headed'),
    profilePrefix: 'kindling-search-',
  });
  const { browser, send, evaluate, call, waitFor, navigate, tap, press, typeText, pageErrors } =
    session;

  const tapElement = async (query) => {
    const point = await call(rectOf, query);
    if (!point) throw new Error(`nothing to tap: ${JSON.stringify(query)}`);
    await tap(point);
  };

  /** Clear the field if needed, type the query, and wait for its results to paint. */
  const searchFor = async (q) => {
    const now = await call(searchState);
    if (now.value) {
      await press('Escape');
      await waitFor('field cleared', searchState, undefined, (s) => s.value === '', 10_000);
    }
    const seen = (await call(searchState)).renders.length;
    await typeText(q, TYPING_DELAY_MS);
    return waitFor(
      `results for "${q}"`,
      searchState,
      undefined,
      (s) => s.value === q && s.renders.slice(seen).some((r) => r.q === q),
      60_000,
    );
  };

  /** Every mounted result tile is the card Node ranks at that position. */
  const inOrder = (state, q) => {
    const want = expected(q);
    const placed = state.tiles.filter((t) => idByTitle.get(t.label) === want[t.index]).length;
    return {
      pass: state.tiles.length > 0 && placed === state.tiles.length,
      detail: `${placed}/${state.tiles.length} mounted tiles in Node's order; Node found ${want.length}`,
    };
  };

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
  await send('Page.addScriptToEvaluateOnNewDocument', {
    source: `${OBSERVERS}\n${SEARCH_OBSERVERS}`,
  });

  // ── 1. Seed 2,000 cards, then load on a throttled CPU ──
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
  const seeded = await evaluate(
    `(${seedInPage.toString()})(${paintImage.toString()}, ${JSON.stringify({
      images: library.images,
      rows: library.rows,
      deleteKey: 'none',
      seed: SESSION_SEED,
    })})`,
  );
  console.log(`Seeded ${CARD_COUNT} cards (${seeded.cached} cached grid variants)`);

  await send('Emulation.setCPUThrottlingRate', { rate: CPU_THROTTLE });
  await navigate('/');
  await waitFor('feed ranked', feedReady, undefined, Boolean, 60_000);

  const home = await call(searchState);
  check(
    'Home: a Search button, and no number in the header (F-18)',
    /Search/.test(home.headerText) && !/\d/.test(home.headerText),
    home.headerText,
  );
  check(
    'Lazy: no search code loaded and no index built before search opens (ADR 0010)',
    home.searchResources.length === 0 && home.syncs === 0,
    home.searchResources,
  );

  // Somewhere down the feed, resting long enough for its views to flush, so
  // nothing written later is mistaken for a view recorded by search.
  await evaluate('window.scrollTo(0, 2400)');
  await sleep(6_500);
  const before = await call(searchState);
  const watched = expected(QUERY).slice(0, 16);
  const cardsBefore = await call(readStore, { store: 'cards', keys: watched });
  const shownBefore = (await call(readStore, { store: 'shown' })).length;

  // ── 2. Open with "/" and type at once ──
  await evaluate('document.activeElement?.blur()');
  const openedAt = await evaluate('performance.now()');
  await press('/');
  const opened = await waitFor(
    'search open with the field focused',
    searchState,
    undefined,
    (s) => s.open && s.inputFocused,
    15_000,
  ).catch(() => call(searchState));
  check(
    'Keyboard: "/" opens search at /search with the field focused',
    opened.open && opened.inputFocused && opened.pathname === '/search',
    { path: opened.path, focus: opened.focus.tag },
  );

  const first = await searchFor(QUERY);
  check(
    'Lazy: the search screen and worker load only once search opens',
    first.searchResources.some((n) => n.startsWith('SearchScreen')),
    first.searchResources,
  );
  const firstOrder = inOrder(first, QUERY);
  check(
    `Results for "${QUERY}" in Chromium match the order computed in Node`,
    firstOrder.pass,
    firstOrder.detail,
  );
  check(
    'The index is built once, on first use, from every card',
    first.syncs === 1 &&
      first.lastSync?.detail.cards === CARD_COUNT &&
      first.lastSync?.detail.changed === CARD_COUNT,
    first.lastSync?.detail,
  );
  metrics.firstUse = {
    syncTotalMs: ms(first.lastSync?.d),
    idbReadAndProjectMs: ms(first.lastSync?.detail.readMs),
    workerIndexMs: ms(first.lastSync?.detail.ms),
    firstKeystrokeToResultsMs: ms(first.renders[0]?.d),
    firstRenderedQuery: first.renders[0]?.q,
  };
  check('F-18: nothing on the search screen counts anything', !/\d/.test(first.text), first.text);

  // ── 3. More queries: exact, a typo, a title number, a prefix ──
  await press('Escape');
  const cleared = await call(searchState);
  check(
    'Escape clears a non-empty field and keeps search open',
    cleared.open && cleared.value === '' && cleared.pathname === '/search',
    { open: cleared.open, value: cleared.value, path: cleared.path },
  );
  for (const q of ['harbour', 'lighthose', 'seed 1234', 'embe']) {
    const state = await searchFor(q);
    const order = inOrder(state, q);
    check(`Results for "${q}" match Node`, order.pass, order.detail);
  }

  // ── 4. Stability ──
  const settled = await call(searchState);
  await sleep(1_500);
  const later = await call(searchState);
  check(
    'Result tiles do not move once shown (transforms, which CLS cannot see)',
    settled.tiles.length > 0 && JSON.stringify(settled.tiles) === JSON.stringify(later.tiles),
    `${settled.tiles.length} tiles compared`,
  );
  const perf = await evaluate('window.__perf');
  const shifts = perf.shifts.filter((s) => s.t >= openedAt);
  check(
    'No layout shift while searching, counting shifts that followed input',
    shifts.reduce((sum, s) => sum + s.value, 0) === 0,
    shifts.slice(0, 5),
  );

  // ── 5. The keyboard path (§9.2) ──
  const kb = await searchFor(QUERY);
  await press('ArrowDown');
  const start = await call(searchState);
  check(
    'Keyboard: ArrowDown from the field reaches a result, with a focus ring',
    start.focus.tile &&
      start.focus.inDialog &&
      start.focus.focusVisible &&
      start.focus.ring !== 'none',
    start.focus,
  );
  await press('ArrowRight');
  const right = await call(searchState);
  check(
    'Keyboard: ArrowRight moves to the next column',
    right.focus.tile && right.focus.x > start.focus.x,
    {
      from: start.focus.index,
      to: right.focus.index,
    },
  );
  await press('ArrowDown');
  const down = await call(searchState);
  check(
    'Keyboard: ArrowDown moves down the same column',
    down.focus.tile && down.focus.x === right.focus.x && down.focus.y > right.focus.y,
    { from: right.focus.index, to: down.focus.index },
  );

  await press('Enter');
  const card = await waitFor(
    'card view over search',
    searchState,
    undefined,
    (s) => s.cardOpen && s.pathname.startsWith('/card/'),
    15_000,
  ).catch(() => call(searchState));
  const openedId = idByTitle.get(down.focus.label);
  check(
    'Keyboard: Enter opens /card/{id} over the results',
    card.pathname === `/card/${openedId}` && card.open && card.openDialogs === 2,
    card.path,
  );
  check(
    'The feed underneath does not move while a result is open',
    card.scrollY === before.scrollY,
    [before.scrollY, card.scrollY],
  );
  await sleep(600);
  await press('Escape');
  const back = await waitFor(
    'results again, focus on the tile',
    searchState,
    undefined,
    (s) => !s.cardOpen && s.pathname === '/search' && s.focus.tile,
    10_000,
  ).catch(() => call(searchState));
  check(
    'Keyboard: Escape returns to the same results, focused on the same card',
    back.open && back.path === `/search?q=${QUERY}` && back.focus.label === down.focus.label,
    { path: back.path, focus: back.focus.label, expected: down.focus.label },
  );

  let up = back;
  for (let i = 0; i < 30 && !up.inputFocused; i += 1) {
    await press('ArrowUp');
    up = await call(searchState);
  }
  check(
    'Keyboard: ArrowUp from the top of the grid returns to the field',
    up.inputFocused,
    up.focus,
  );

  await press('Escape');
  await press('Escape');
  const closed = await waitFor(
    'search closed',
    searchState,
    undefined,
    (s) => !s.open && s.pathname === '/',
    10_000,
  ).catch(() => call(searchState));
  check(
    'Keyboard: a second Escape closes search and focuses the Search button',
    closed.pathname === '/' && !closed.open && closed.headerButtonFocused,
    { path: closed.path, focus: closed.focus },
  );
  check(
    'The feed is where it was: same place, same order, not re-ranked',
    closed.scrollY === before.scrollY &&
      sameList(closed.feedLabels, before.feedLabels) &&
      closed.ranks === before.ranks,
    { scrollY: [before.scrollY, closed.scrollY], ranks: [before.ranks, closed.ranks] },
  );

  const cardsAfter = await call(readStore, { store: 'cards', keys: watched });
  const unviewed = watched.filter((id) => id !== openedId);
  const viewedByResults = unviewed.filter(
    (id) => cardsAfter[id]?.viewCount !== cardsBefore[id]?.viewCount,
  );
  check(
    'Results are not views: no result card gained a view, and nothing joined `shown`',
    viewedByResults.length === 0 &&
      (await call(readStore, { store: 'shown' })).length === shownBefore,
    { changed: viewedByResults.length },
  );
  if (watched.includes(openedId)) {
    check(
      'Opening a result is one deliberate open',
      cardsAfter[openedId].openCount === (cardsBefore[openedId].openCount ?? 0) + 1,
      [cardsBefore[openedId].openCount ?? 0, cardsAfter[openedId].openCount],
    );
  }

  // ── 6. Touch ──
  await tapElement({ selector: 'header button', text: 'Search' });
  await waitFor('search open by tap', searchState, undefined, (s) => s.open, 15_000);
  const lantern = await searchFor('lantern');
  const header = await evaluate(
    "document.querySelector('.search-header').getBoundingClientRect().bottom",
  );
  const target = lantern.tiles.find((t) => t.y >= header && t.y + t.h <= PHONE.height - 40);
  if (!target) throw new Error('No fully visible result to tap');
  await tap({ x: Math.round(target.x + target.w / 2), y: Math.round(target.y + target.h / 2) });
  const tapped = await waitFor(
    'tap opened a result',
    searchState,
    undefined,
    (s) => s.cardOpen,
    15_000,
  ).catch(() => call(searchState));
  check(
    'Touch: a tap on a result opens /card/{id}',
    tapped.pathname === `/card/${idByTitle.get(target.label)}`,
    tapped.path,
  );
  await sleep(500);
  await press('Escape');
  await waitFor('back to results', searchState, undefined, (s) => !s.cardOpen && s.open, 10_000);
  await tapElement({ selector: 'dialog.search-view button', text: 'Done' });
  const done = await waitFor(
    'Done closed search',
    searchState,
    undefined,
    (s) => !s.open && s.pathname === '/',
    10_000,
  ).catch(() => call(searchState));
  check('Touch: Done closes search', !done.open && done.pathname === '/', done.path);

  // ── 7. A save is searchable (storagemutated → dirty → sync by diff) ──
  await tapElement({ selector: 'button[aria-label="Save something"]' });
  await waitFor(
    'save screen',
    () => document.querySelector('textarea') !== null,
    undefined,
    Boolean,
    15_000,
  );
  await send('Input.insertText', { text: SAVED_TEXT });
  await tapElement({ selector: 'main button', text: 'Save' });
  await waitFor(
    'home after saving',
    () => location.pathname === '/' && document.querySelector('header') !== null,
    undefined,
    Boolean,
    20_000,
  );
  await sleep(800);
  await evaluate('document.activeElement?.blur()');
  await press('/');
  await waitFor('search open', searchState, undefined, (s) => s.open && s.inputFocused, 15_000);
  const quokka = await searchFor('quokka');
  check(
    'A card saved this session is found by the next search',
    quokka.tiles[0]?.label === SAVED_TEXT,
    quokka.tiles.slice(0, 3).map((t) => t.label),
  );
  check(
    'The index caught up by diff: one card changed, none rebuilt',
    quokka.lastSync?.detail.changed === 1 && quokka.lastSync?.detail.cards === CARD_COUNT + 1,
    quokka.lastSync?.detail,
  );

  // ── 8. No match ──
  const none = await searchFor('zzqxv');
  check(
    'No match: it says so, and counts nothing (F-18)',
    none.tiles.length === 0 &&
      /Nothing in your library matches/.test(none.text) &&
      !/\d/.test(none.text),
    none.text,
  );

  const typing = await evaluate('window.__perf');
  const renders = typing.measures.filter((m) => m.name === 'kindling:search-render');
  const warm = renders
    .slice(1)
    .map((m) => m.d)
    .sort((a, b) => a - b);
  const events = typing.events.map((e) => e.d).sort((a, b) => a - b);
  metrics.warm = {
    renders: warm.length,
    keystrokeToResultsMedianMs: ms(percentile(warm, 0.5)),
    keystrokeToResultsP95Ms: ms(percentile(warm, 0.95)),
    queryInWorkerLastMs: ms(
      typing.measures.filter((m) => m.name === 'kindling:search-query').at(-1)?.detail.engineMs,
    ),
  };
  metrics.events = typing.eventUnsupported
    ? 'Event Timing unsupported'
    : {
        over16ms: events.length,
        longestMs: ms(events.at(-1) ?? 0),
        p95Ms: ms(percentile(events, 0.95)),
        slowest: typing.events
          .sort((a, b) => b.d - a.d)
          .slice(0, 3)
          .map((e) => `${e.name} ${round(e.d)}ms`),
      };

  // ── 9. Reload and direct load ──
  // window.__perf is per document: keep each page's dialogs before leaving it.
  const modalsShown = [];
  const keepModals = async () => modalsShown.push(...(await evaluate('window.__perf.modals')));
  await keepModals();
  await navigate(`/search?q=${QUERY}`);
  const reloaded = await waitFor(
    'reloaded search',
    searchState,
    undefined,
    (s) =>
      s.open && s.value === QUERY && s.renders.some((r) => r.q === QUERY) && s.tiles.length > 0,
    60_000,
  ).catch(() => call(searchState));
  const want = expected(QUERY);
  check(
    'Reload: /search?q= reopens the search with its results',
    idByTitle.get(reloaded.tiles[0]?.label) === want[0],
    { value: reloaded.value, first: reloaded.tiles[0]?.label },
  );

  await keepModals();
  await navigate(`/card/${want[0]}?from=search&q=${QUERY}`);
  const direct = await waitFor(
    'card over search on a direct load',
    searchState,
    undefined,
    (s) => s.cardOpen && s.mounted,
    60_000,
  ).catch(() => call(searchState));
  check(
    'Direct load: a card opened from search is the one modal dialog, with search mounted beneath',
    direct.cardOpen &&
      direct.mounted &&
      direct.openDialogs === 1 &&
      direct.pathname === `/card/${want[0]}`,
    { path: direct.path, openDialogs: direct.openDialogs },
  );
  await waitFor(
    'results under the card',
    searchState,
    undefined,
    (s) => s.renders.some((r) => r.q === QUERY),
    60_000,
  ).catch(() => null);
  await sleep(800);
  await press('Escape');
  const landed = await waitFor(
    'closing lands on the results',
    searchState,
    undefined,
    (s) => !s.cardOpen && s.open && s.focus.tile,
    30_000,
  ).catch(() => call(searchState));
  check(
    '…and closing it lands on the results, focused on that card',
    landed.open && landed.pathname === '/search' && landed.focus.label === byId.get(want[0]).title,
    { path: landed.path, focus: landed.focus.label },
  );

  // The mechanism behind the direct-load bug, checked for every dialog in the
  // run rather than one route: a modal shown over another without a user
  // action joins its close-watcher group, and one Escape or Back closes both.
  await keepModals();
  const stacked = modalsShown.filter((m) => m.over.length > 0);
  const unprompted = stacked.filter((m) => !m.activated);
  check(
    'Every dialog shown over another follows a user action, so one Escape closes one dialog',
    stacked.length > 0 && unprompted.length === 0,
    { stacked: stacked.length, withoutUserAction: unprompted },
  );

  // ── 10. Nothing went wrong along the way ──
  check('No page exceptions or console errors', pageErrors.length === 0, pageErrors.slice(0, 10));

  console.log('\nFirst use:', metrics.firstUse);
  console.log('Later queries:', metrics.warm);
  console.log('Event Timing, events over 16ms:', metrics.events);
  const failed = results.filter((r) => !r.pass).length;
  console.log(
    `\n${results.length - failed}/${results.length} search checks passed in ${browser}, emulating a ${PHONE.width}×${PHONE.height} phone at ${CPU_THROTTLE}× CPU throttle on the main thread (workers are not throttled; an approximation of a mid-tier Android, not one)`,
  );
  exitCode = failed === 0 ? 0 : 1;
} catch (error) {
  console.error(error);
  for (const r of results.filter((x) => !x.pass)) console.error(`  failed: ${r.name}`);
} finally {
  await session?.close();
  await server.close();
  await ssr.close();
  process.exit(exitCode);
}
