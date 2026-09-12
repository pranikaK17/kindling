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
  ws.close();
  if (!checks) throw new Error('The check page never reported a result');

  for (const c of checks) {
    const detail =
      c.detail === undefined
        ? ''
        : ` — ${typeof c.detail === 'string' ? c.detail : JSON.stringify(c.detail)}`;
    console.log(`${c.pass ? '✓' : '✗'} ${c.name}${detail}`);
  }
  const failed = checks.filter((c) => !c.pass).length;
  console.log(`\n${checks.length - failed}/${checks.length} worker checks passed in ${browser}`);
  exitCode = failed === 0 ? 0 : 1;
} catch (error) {
  console.error(error);
} finally {
  // Chrome keeps writing its profile for a moment after SIGTERM. Deleting the
  // directory before it exits races that write and throws ENOTEMPTY — which
  // exited non-zero after every check had passed.
  const exited = new Promise((resolve) => chrome.once('exit', resolve));
  chrome.kill();
  await Promise.race([exited, sleep(3_000)]);
  await server.close();
  rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  process.exit(exitCode);
}
