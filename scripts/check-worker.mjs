#!/usr/bin/env node
/**
 * Run the image worker in a real Chromium and report what it produced.
 *
 * Unit tests cover the algorithms (core/algo) and the pipeline's decisions
 * (with a fake worker), but three things only exist in a browser: the
 * OffscreenCanvas encode, encoder support detection, and whether dHash
 * survives *real* canvas resampling and JPEG recompression — which is what
 * decides whether F-9 works at all.
 *
 * Then the search worker (§7.5, ADR 0010), on tests/browser/search-check.html:
 * a module worker behind Comlink answering exactly as the main thread does,
 * incremental syncs, and what a 2,000-card build costs — timed in the worker
 * and, because CDP does not throttle workers, on a throttled main thread.
 *
 * No Playwright dependency: this drives Chrome over the DevTools protocol with
 * Node's built-in fetch and WebSocket.
 *
 *   npm run check:worker              # offline checks
 *   npm run check:worker -- --network # also fetch through /api/image
 */

import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'vite';

const network = process.argv.includes('--network');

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

const server = await createServer({ server: { port: 0 }, logLevel: 'warn' });
await server.listen();
const page = `http://localhost:${server.httpServer.address().port}/tests/browser/worker-check.html${network ? '?network' : ''}`;

const profile = mkdtempSync(join(tmpdir(), 'kindling-chrome-'));
const debugPort = 9300 + Math.floor(Math.random() * 500);
const chrome = spawn(
  chromePath,
  [
    '--headless=new',
    `--remote-debugging-port=${debugPort}`,
    `--user-data-dir=${profile}`,
    '--no-first-run',
    '--no-default-browser-check',
    // Ubuntu 24.04 runners restrict the unprivileged user namespaces Chrome's
    // sandbox needs. Local runs keep the sandbox.
    ...(process.env.CI ? ['--no-sandbox'] : []),
    'about:blank',
  ],
  // detached: its own process group, so killing -pid reaches Chrome's
  // renderer, GPU and zygote children too (LOG Phase 4: killing the top
  // process alone left them writing into the profile dir after "exit").
  { stdio: 'ignore', detached: true },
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
  ws.onmessage = (event) => {
    const msg = JSON.parse(event.data);
    if (msg.method === 'Runtime.exceptionThrown') {
      console.error('page exception:', msg.params.exceptionDetails?.exception?.description);
    }
    if (msg.id !== undefined) {
      pending.get(msg.id)?.(msg);
      pending.delete(msg.id);
    }
  };
  const send = (method, params = {}) =>
    new Promise((resolve) => {
      nextId += 1;
      pending.set(nextId, resolve);
      ws.send(JSON.stringify({ id: nextId, method, params }));
    });

  // Enable before navigating, so an import failure in the page is reported
  // rather than surfacing as a silent timeout.
  await send('Runtime.enable');
  await send('Page.navigate', { url: page });

  const deadline = Date.now() + (network ? 60_000 : 30_000);
  let checks = null;
  while (Date.now() < deadline && !checks) {
    const reply = await send('Runtime.evaluate', {
      expression: 'JSON.stringify(window.__result ?? null)',
      returnByValue: true,
    });
    const value = reply.result?.result?.value;
    if (value && value !== 'null') checks = JSON.parse(value);
    else await sleep(250);
  }
  if (!checks) throw new Error('The check page never reported a result');

  // The search worker (§7.5, ADR 0010): a real module worker, structured clone
  // and Comlink, with its answers compared to the same index on the main thread.
  const evaluate = async (expression) =>
    (await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })).result
      ?.result?.value;
  await send('Page.navigate', { url: `${new URL(page).origin}/tests/browser/search-check.html` });
  const searchDeadline = Date.now() + 60_000;
  let searchChecks = null;
  while (Date.now() < searchDeadline && !searchChecks) {
    const value = await evaluate('JSON.stringify(window.__searchResult ?? null)');
    if (value && value !== 'null') searchChecks = JSON.parse(value);
    else await sleep(250);
  }
  if (!searchChecks) throw new Error('The search check page never reported a result');
  const unthrottled = await evaluate('window.__searchTimings');
  // CDP's CPU throttle slows the page's main thread and not a dedicated worker
  // (measured in Chrome 152: 4.06× against 1.01×, and the worker target refuses
  // the command). So the same build is also timed on the throttled main thread,
  // which is the only honest 4× number for it.
  await send('Emulation.setCPUThrottlingRate', { rate: 4 });
  const throttled = await evaluate('window.__measure()');
  await send('Emulation.setCPUThrottlingRate', { rate: 1 });
  ws.close();

  const all = [...checks, ...searchChecks];
  for (const c of all) {
    const detail =
      c.detail === undefined
        ? ''
        : ` — ${typeof c.detail === 'string' ? c.detail : JSON.stringify(c.detail)}`;
    console.log(`${c.pass ? '✓' : '✗'} ${c.name}${detail}`);
  }
  const rounded = (value) =>
    JSON.stringify(value, (_, v) => (typeof v === 'number' ? Math.round(v * 10) / 10 : v));
  console.log(`\nSearch, 2,000 cards, unthrottled: ${rounded(unthrottled)}`);
  console.log(`Search, main thread throttled 4× (the worker is not): ${rounded(throttled)}`);
  const failed = all.filter((c) => !c.pass).length;
  console.log(`\n${all.length - failed}/${all.length} worker checks passed in ${browser}`);
  exitCode = failed === 0 ? 0 : 1;
} catch (error) {
  console.error(error);
} finally {
  // Chrome keeps writing its profile for a moment after SIGTERM, and its
  // renderer/GPU/zygote children outlive it unless the whole process group
  // is killed. Deleting the directory too soon races that write and throws
  // ENOTEMPTY — which exited non-zero after every check had passed.
  const exited = new Promise((resolve) => chrome.once('exit', resolve));
  try {
    process.kill(-chrome.pid, 'SIGKILL');
  } catch {
    chrome.kill('SIGKILL');
  }
  await Promise.race([exited, sleep(3_000)]);
  await sleep(300);
  await server.close();
  // Best-effort: a leftover temp profile is not worth failing a check that
  // already got its answer.
  try {
    rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
  } catch (error) {
    console.warn(`[check-worker] could not remove ${profile}: ${error.message}`);
  }
  process.exit(exitCode);
}
