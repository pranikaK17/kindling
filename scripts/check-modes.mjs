#!/usr/bin/env node
/**
 * Drive mode editing and boards in a real Chromium, against the production
 * build (F-19, F-20, §5; ADR 0012).
 *
 * The unit tests hold the rules — an edit clears `isSeeded`, seeding follows
 * `seedName`, deleting a board strips it in one transaction. What only a
 * browser shows is whether the screens reach those rules: the editor replacing
 * the view sheet as the one open modal, a retune entering exactly one new
 * epoch, a renamed Wander surviving a reload without a second Wander seeded
 * beside it, a board made from the card view narrowing the feed, and a delete
 * confirmation that focuses its safe choice. So this seeds the feed check's
 * 2,000-card library and does all of it through the app's own buttons.
 *
 *   npm run check:modes                # vite build, then check
 *   npm run check:modes -- --no-build  # use the existing dist/ (CI, after Build)
 *   npm run check:modes -- --headed    # watch it
 */

import { existsSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { build, createServer, preview } from 'vite';
import { launch, sleep } from './lib/cdp.mjs';
import { CARD_COUNT, makeLibrary, paintImage, seedInPage } from './lib/library.mjs';

const args = new Set(process.argv.slice(2));

const PHONE = { width: 412, height: 915, deviceScaleFactor: 2.625, mobile: true };
const SESSION_SEED = 0x5eed_f00d;

// ── In-page functions (serialised; never run in Node) ───────────────────────

/** Every mode and board, and the named cards, as IndexedDB holds them. */
async function stored({ cardIds }) {
  const database = await new Promise((resolve, reject) => {
    const open = indexedDB.open('kindling');
    open.onsuccess = () => resolve(open.result);
    open.onerror = () => reject(open.error);
  });
  const read = (store, op) =>
    new Promise((resolve, reject) => {
      const request = op(database.transaction(store, 'readonly').objectStore(store));
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  const [modes, boards, cards] = await Promise.all([
    read('modes', (s) => s.getAll()),
    read('boards', (s) => s.getAll()),
    Promise.all(cardIds.map((id) => read('cards', (s) => s.get(id)))),
  ]);
  database.close();
  return { modes, boards, cards };
}

function ui() {
  const chipsIn = (selector) =>
    [...document.querySelectorAll(selector)].map((b) => ({
      name: b.textContent.trim(),
      pressed: b.getAttribute('aria-pressed') === 'true',
    }));
  const feed = document.querySelector('main [role="feed"]');
  const boards = document.querySelector('main.boards-screen');
  const editor = document.querySelector('dialog.mode-editor[open]');
  return {
    open: [...document.querySelectorAll('dialog[open]')].map((d) => d.className),
    chips: chipsIn('nav[aria-label="Modes"] .mode-chip'),
    headerInert: document.querySelector('header')?.inert ?? null,
    feedBusy: feed?.getAttribute('aria-busy') ?? null,
    tiles: document.querySelectorAll('main [role="feed"] .feed-tile').length,
    ranks: performance.getEntriesByName('kindling:rank').length,
    active: document.activeElement?.textContent?.trim().slice(0, 40) ?? null,
    editorText: editor?.textContent ?? null,
    editorConfirm: editor?.querySelector('[role="alertdialog"]') != null,
    viewBoards: chipsIn('dialog.view-sheet[open] .board-chip'),
    cardBoardsSection: document.querySelector('dialog.card-view[open] .card-boards') !== null,
    cardBoards: chipsIn('dialog.card-view[open] .card-boards .board-chip'),
    newBoardField:
      document.querySelector('dialog.card-view input[aria-label="New board name"]') !== null,
    boardsScreen: boards && {
      text: boards.textContent,
      rows: [...boards.querySelectorAll('.board-row .board-name')].map((n) => n.textContent.trim()),
      renaming: boards.querySelector('input[aria-label^="New name"]') !== null,
      confirming: boards.querySelector('[role="alertdialog"]') !== null,
    },
    resources: performance
      .getEntriesByType('resource')
      .map((e) => e.name.split('/').pop())
      .filter((n) => /\.js/.test(n)),
  };
}

/** Set a field as typing would, so React's onChange sees it. */
function setValue({ selector, value }) {
  const el = document.querySelector(selector);
  if (!el) return false;
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
  return true;
}

function rectOf({ selector, text }) {
  const el = [...document.querySelectorAll(selector)].find(
    (e) => text === undefined || e.textContent.trim() === text,
  );
  if (!el) return null;
  // Centre, not `nearest`: nearest leaves a button flush with the viewport
  // edge, where a touch point rounds outside it.
  el.scrollIntoView({ block: 'center' });
  const r = el.getBoundingClientRect();
  return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
}

// ── Reporting ───────────────────────────────────────────────────────────────

const results = [];
const check = (name, pass, detail) => {
  results.push({ name, pass: Boolean(pass), detail });
  const d =
    detail === undefined
      ? ''
      : ` — ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`;
  console.log(`${pass ? '✓' : '✗'} ${name}${d}`);
};
const live = (rows) => rows.filter((r) => r.deletedAt === 0);

// ── Run ─────────────────────────────────────────────────────────────────────

if (!args.has('--no-build')) {
  console.log('Building the production bundle…');
  await build({ logLevel: 'warn' });
}
if (!existsSync('dist/index.html')) {
  console.error('dist/index.html is missing. Run npm run build, or drop --no-build.');
  process.exit(2);
}

const ssr = await createServer({
  server: { middlewareMode: true },
  appType: 'custom',
  logLevel: 'warn',
});
const { Card } = await ssr.ssrLoadModule('/src/core/db/models.ts');
const { buildQuoteVisual } = await ssr.ssrLoadModule('/src/features/visual/quote.ts');
const library = makeLibrary({ Card, buildQuoteVisual });
const [x, y] = library.rows.map(({ row }) => row).filter((r) => r.visual.kind === 'quote');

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
    profilePrefix: 'kindling-modes-',
  });
  const { browser, send, evaluate, call, waitFor, navigate, tap, press, pageErrors } = session;

  /**
   * Tap an element once it has stopped moving.
   *
   * The editor's keyword suggestions are read from the library after it opens,
   * so a rect measured as it mounts points at a button the chips then push
   * down the sheet; the first run of this check tapped empty space below Save.
   * So measure until two measurements agree and the point is on screen.
   */
  const tapOn = async (query, timeout = 10_000) => {
    const deadline = Date.now() + timeout;
    let previous = null;
    for (;;) {
      const point = await call(rectOf, query);
      const still =
        point !== null &&
        previous !== null &&
        Math.abs(point.x - previous.x) < 1 &&
        Math.abs(point.y - previous.y) < 1;
      const onScreen =
        point !== null &&
        point.y > 0 &&
        point.y < PHONE.height &&
        point.x > 0 &&
        point.x < PHONE.width;
      if (still && onScreen) return tap(point);
      if (Date.now() > deadline) {
        throw new Error(
          `${point === null ? 'nothing to tap' : 'never settled where it could be tapped'}: ${JSON.stringify(query)} ${JSON.stringify(point)}`,
        );
      }
      previous = point;
      await sleep(120);
    }
  };
  const until = (label, predicate, timeout = 20_000) =>
    waitFor(label, ui, undefined, predicate, timeout);
  const settle = (label, predicate, timeout) =>
    until(label, predicate, timeout).catch(() => call(ui));
  const read = (cardIds = []) => call(stored, { cardIds });
  const ranked = (label) =>
    until(label, (u) => u.feedBusy === 'false' && u.tiles > 0 && u.chips.length > 0, 60_000);
  const openEditor = async (name) => {
    await tapOn({ selector: 'header button', text: 'View' });
    await until('the view sheet', (u) => u.open.some((c) => c.includes('view-sheet')));
    await tapOn({ selector: 'dialog.view-sheet button', text: `Edit ${name}` });
    return until('the mode editor', (u) => u.open.some((c) => c.includes('mode-editor')));
  };

  await Promise.all([
    send('Runtime.enable'),
    send('Page.enable'),
    send('Log.enable'),
    send('Page.bringToFront'),
  ]);
  await send('Emulation.setDeviceMetricsOverride', PHONE);
  await send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
  await send('Emulation.setFocusEmulationEnabled', { enabled: true });

  // ── 0. Seed ──
  await navigate('/');
  await waitFor(
    'service worker in control and the app booted',
    () => ({
      sw: navigator.serviceWorker.controller !== null,
      booted: document.querySelector('header, main') !== null,
    }),
    undefined,
    (s) => s.sw && s.booted,
    30_000,
  );
  await evaluate(
    `(${seedInPage.toString()})(${paintImage.toString()}, ${JSON.stringify({
      images: library.images,
      rows: library.rows,
      deleteKey: 'none',
      seed: SESSION_SEED,
    })})`,
  );
  console.log(`Seeded ${CARD_COUNT} cards`);

  await navigate('/');
  let s = await ranked('the feed ranked');
  check(
    'Lazy: no mode editor, boards or sheet code loads with the feed',
    s.resources.length > 0 &&
      !s.resources.some((n) => /ModeEditor|BoardsScreen|sheetParts|boards/i.test(n)),
    s.resources,
  );
  check(
    'Home: the four seeded modes, Wander first and active, ranked once',
    s.chips.map((c) => c.name).join() === 'Wander,Build,Learn,Skim' &&
      s.chips[0].pressed &&
      s.ranks === 1,
    { chips: s.chips, ranks: s.ranks },
  );

  // ── 1. Rename and retune Wander ──
  s = await openEditor('Wander');
  check(
    'Edit Wander replaces the view sheet: one modal open, not two',
    s.open.length === 1 && s.open[0].includes('mode-editor'),
    s.open,
  );
  check('The editor prints no values (F-18)', s.editorText !== null && !/\d/.test(s.editorText));

  await call(setValue, { selector: 'dialog.mode-editor input[name="mode-name"]', value: 'Drift' });
  await call(setValue, { selector: 'dialog.mode-editor input[name="jitter"]', value: '0.5' });
  // Variety is λ's complement (§7.1.4): 0.6 of variety stores λ = 0.4.
  await call(setValue, { selector: 'dialog.mode-editor input[name="lambda"]', value: '0.6' });
  await tapOn({ selector: 'dialog.mode-editor button[type="submit"]', text: 'Save' });
  s = await settle(
    'the edit saved and the feed ranked under it',
    (u) =>
      u.open.length === 0 &&
      u.chips.some((c) => c.name === 'Drift' && c.pressed) &&
      u.ranks >= 2 &&
      u.feedBusy === 'false',
    30_000,
  );
  let rows = await read();
  const drift = rows.modes.find((m) => m.name === 'Drift');
  check(
    'Saved: Drift is the active chip in Wander’s place, and no Wander remains',
    s.chips[0]?.name === 'Drift' && s.chips[0].pressed && !s.chips.some((c) => c.name === 'Wander'),
    s.chips,
  );
  check(
    'Stored: renamed and retuned, isSeeded cleared, seedName kept (ADR 0012)',
    drift !== undefined &&
      drift.isSeeded === false &&
      drift.seedName === 'Wander' &&
      drift.weights.jitter === 0.5 &&
      drift.weights.lambda === 0.4,
    drift && { isSeeded: drift.isSeeded, seedName: drift.seedName, weights: drift.weights },
  );
  check('A retune is one new epoch: ranked exactly once more (§7.2)', s.ranks === 2, s.ranks);

  // ── 2. A reload runs seeding again ──
  await navigate('/');
  s = await ranked('the feed ranked after a reload');
  rows = await read();
  check(
    'After a reload, seeding added no second Wander: four modes, Drift first and active',
    rows.modes.length === 4 &&
      live(rows.modes).length === 4 &&
      s.chips.map((c) => c.name).join() === 'Drift,Build,Learn,Skim' &&
      s.chips[0].pressed,
    { stored: rows.modes.map((m) => m.name), chips: s.chips.map((c) => c.name) },
  );

  await openEditor('Drift');
  await press('Escape');
  s = await settle(
    'Escape to close the editor',
    (u) => u.open.length === 0 && !u.headerInert,
    5_000,
  );
  check(
    'One Escape closes the editor, and the feed is usable again',
    s.open.length === 0 && s.headerInert === false,
    { open: s.open, headerInert: s.headerInert },
  );

  // ── 3. Boards from the card view ──
  await navigate(`/card/${x.id}`);
  await until('the card view’s boards', (u) => u.cardBoardsSection, 30_000);
  await tapOn({ selector: 'dialog.card-view .card-boards button', text: 'Put it on a board' });
  await until('the new board field', (u) => u.newBoardField);
  await call(setValue, {
    selector: 'dialog.card-view input[aria-label="New board name"]',
    value: 'Kitchen',
  });
  await tapOn({ selector: 'dialog.card-view .card-boards button[type="submit"]', text: 'Add' });
  s = await settle('Kitchen on the card', (u) =>
    u.cardBoards.some((b) => b.name === 'Kitchen' && b.pressed),
  );
  rows = await read([x.id]);
  const kitchen = rows.boards.find((b) => b.name === 'Kitchen');
  check(
    'Card view: a new board is made and the card put on it, in one step',
    kitchen !== undefined &&
      kitchen.deletedAt === 0 &&
      isDeepStrictEqual(rows.cards[0]?.boardIds, [kitchen.id]) &&
      s.cardBoards.some((b) => b.name === 'Kitchen' && b.pressed),
    { board: kitchen?.name, boardIds: rows.cards[0]?.boardIds, chips: s.cardBoards },
  );

  await navigate(`/card/${y.id}`);
  const chip = { selector: 'dialog.card-view .card-boards .board-chip', text: 'Kitchen' };
  await until('Kitchen offered on another card', (u) => u.cardBoards.length === 1, 30_000);
  await tapOn(chip);
  await until('on', (u) => u.cardBoards[0]?.pressed === true);
  await tapOn(chip);
  await until('off', (u) => u.cardBoards[0]?.pressed === false);
  const off = await read([y.id]);
  await tapOn(chip);
  await until('on again', (u) => u.cardBoards[0]?.pressed === true);
  rows = await read([y.id]);
  check(
    '…and another card is put on it and taken off in place',
    off.cards[0]?.boardIds.length === 0 &&
      isDeepStrictEqual(rows.cards[0]?.boardIds, [kitchen?.id]),
    { off: off.cards[0]?.boardIds, on: rows.cards[0]?.boardIds },
  );

  // ── 4. Narrow the feed to the board, and keep the view as a mode ──
  await navigate('/');
  await ranked('the feed ranked');
  await tapOn({ selector: 'header button', text: 'View' });
  await until('Kitchen offered in the view sheet', (u) => u.viewBoards.length === 1);
  await tapOn({ selector: 'dialog.view-sheet .board-chip', text: 'Kitchen' });
  s = await settle(
    'the feed narrowed to the board',
    (u) => u.feedBusy === 'false' && u.tiles === 2,
    30_000,
  );
  check(
    'View → Kitchen: the feed holds exactly the two cards on the board',
    s.tiles === 2,
    s.tiles,
  );

  await call(setValue, { selector: 'dialog.view-sheet form input', value: 'Kitchen table' });
  await tapOn({ selector: 'dialog.view-sheet button[type="submit"]', text: 'Save' });
  s = await settle(
    'the board mode active',
    (u) => u.open.length === 0 && u.chips.some((c) => c.name === 'Kitchen table' && c.pressed),
  );
  rows = await read();
  const table = rows.modes.find((m) => m.name === 'Kitchen table');
  check(
    'Save this view as a mode: it filters by the board (F-20)',
    table !== undefined && isDeepStrictEqual(table.filters.boardIds, [kitchen?.id]),
    table?.filters,
  );

  // ── 5. The Boards screen: rename, then delete ──
  await navigate('/boards');
  s = await until('the Boards screen', (u) => u.boardsScreen?.rows.length === 1, 30_000);
  check(
    'Boards screen: lists the board, with no counts (F-18)',
    s.boardsScreen.rows.join() === 'Kitchen' && !/\d/.test(s.boardsScreen.text),
    s.boardsScreen.rows,
  );
  await tapOn({ selector: 'main.boards-screen button', text: 'Rename' });
  await until('the rename field', (u) => u.boardsScreen?.renaming);
  await call(setValue, {
    selector: 'main.boards-screen input[aria-label^="New name"]',
    value: 'Pantry',
  });
  await tapOn({ selector: 'main.boards-screen button[type="submit"]', text: 'Save' });
  await settle('renamed', (u) => u.boardsScreen?.rows.join() === 'Pantry');
  rows = await read();
  const pantry = rows.boards.find((b) => b.id === kitchen?.id);
  check(
    'Rename: the same board, renamed, its palette kept',
    pantry?.name === 'Pantry' &&
      isDeepStrictEqual(pantry.palette, kitchen?.palette) &&
      pantry.updatedAt > kitchen.updatedAt,
    pantry && { name: pantry.name, palette: pantry.palette },
  );

  await tapOn({ selector: 'main.boards-screen button', text: 'Delete' });
  s = await until('the delete confirmation', (u) => u.boardsScreen?.confirming);
  check('Delete asks first, and focuses the safe choice', s.active === 'Keep it', s.active);
  await tapOn({ selector: 'main.boards-screen button', text: 'Delete it' });
  await settle(
    'the board deleted',
    (u) => u.boardsScreen?.rows.length === 0 && !u.boardsScreen.confirming,
  );
  rows = await read([x.id, y.id]);
  const gone = rows.boards.find((b) => b.id === kitchen?.id);
  const tableAfter = rows.modes.find((m) => m.id === table?.id);
  check('Deleted: the board is tombstoned', gone !== undefined && gone.deletedAt > 0);
  check(
    '…its cards stay in the library, off the board (ADR 0012)',
    rows.cards.length === 2 &&
      rows.cards.every((c) => c.deletedAt === 0 && c.boardIds.length === 0),
    rows.cards.map((c) => ({ deletedAt: c.deletedAt, boardIds: c.boardIds })),
  );
  check(
    '…and the mode that filtered by it no longer does',
    tableAfter?.deletedAt === 0 &&
      tableAfter.filters.boardIds.length === 0 &&
      tableAfter.updatedAt > table.updatedAt,
    tableAfter?.filters,
  );

  // ── 6. Delete a mode ──
  await navigate('/');
  s = await settle(
    'the board mode ranking the whole library',
    (u) =>
      u.feedBusy === 'false' &&
      u.tiles > 2 &&
      u.chips.some((c) => c.name === 'Kitchen table' && c.pressed),
    60_000,
  );
  check(
    'With its board gone, the mode ranks the whole library rather than nothing',
    s.tiles > 2 && s.chips.some((c) => c.name === 'Kitchen table' && c.pressed),
    s.tiles,
  );
  await openEditor('Kitchen table');
  await tapOn({ selector: 'dialog.mode-editor button', text: 'Delete this mode' });
  s = await until('the mode delete confirmation', (u) => u.editorConfirm);
  check(
    'Deleting a mode asks first, and focuses the safe choice',
    s.active === 'Keep it',
    s.active,
  );
  await tapOn({ selector: 'dialog.mode-editor button', text: 'Delete it' });
  s = await settle(
    'the mode deleted',
    (u) => u.open.length === 0 && !u.chips.some((c) => c.name === 'Kitchen table'),
  );
  rows = await read();
  check(
    'Deleted: the mode is tombstoned, and the feed falls back to Wander’s lineage, Drift',
    rows.modes.find((m) => m.id === table?.id)?.deletedAt > 0 &&
      s.chips[0]?.name === 'Drift' &&
      s.chips[0].pressed &&
      live(rows.modes).length === 4,
    s.chips,
  );

  check('No page exceptions or console errors', pageErrors.length === 0, pageErrors.slice(0, 10));

  const failed = results.filter((r) => !r.pass).length;
  console.log(
    `\n${results.length - failed}/${results.length} mode and board checks passed in ${browser}, emulating a ${PHONE.width}×${PHONE.height} phone`,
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
