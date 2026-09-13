/**
 * A Chrome DevTools Protocol session for the browser checks: headless Chrome,
 * driven with Node's built-in fetch and WebSocket, no Playwright.
 *
 * check-feed.mjs and check-search.mjs share it.
 */

import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function findChrome() {
  return [
    process.env.CHROME_PATH,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ].find((p) => p && existsSync(p));
}

/** Key → [virtual key code, `code`]. */
const KEYS = {
  Backspace: [8, 'Backspace'],
  Tab: [9, 'Tab'],
  Enter: [13, 'Enter'],
  Escape: [27, 'Escape'],
  ' ': [32, 'Space'],
  PageUp: [33, 'PageUp'],
  PageDown: [34, 'PageDown'],
  End: [35, 'End'],
  Home: [36, 'Home'],
  ArrowLeft: [37, 'ArrowLeft'],
  ArrowUp: [38, 'ArrowUp'],
  ArrowRight: [39, 'ArrowRight'],
  ArrowDown: [40, 'ArrowDown'],
  '/': [191, 'Slash'],
};

function keyOf(key) {
  if (KEYS[key]) return KEYS[key];
  if (/^[a-z]$/i.test(key)) return [key.toUpperCase().charCodeAt(0), `Key${key.toUpperCase()}`];
  if (/^\d$/.test(key)) return [key.charCodeAt(0), `Digit${key}`];
  return [0, ''];
}

export async function launch({ origin, width, height, headed = false, profilePrefix }) {
  const chromePath = findChrome();
  if (!chromePath) throw new Error('No Chrome or Chromium found. Set CHROME_PATH.');
  const profile = mkdtempSync(join(tmpdir(), profilePrefix ?? 'kindling-check-'));
  const debugPort = 9300 + Math.floor(Math.random() * 500);
  const chrome = spawn(
    chromePath,
    [
      ...(headed ? [] : ['--headless=new']),
      `--remote-debugging-port=${debugPort}`,
      `--user-data-dir=${profile}`,
      `--window-size=${width},${height}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--hide-scrollbars',
      // Ubuntu runners restrict the user namespaces Chrome's sandbox needs.
      ...(process.env.CI ? ['--no-sandbox'] : []),
      'about:blank',
    ],
    // detached: its own process group, so killing -pid reaches Chrome's
    // renderer, GPU and zygote children too. Killing the top process alone
    // left them writing into the profile dir after "exit", and rmSync's
    // retries were not enough on the Ubuntu runner (ENOTEMPTY, LOG Phase 4).
    { stdio: 'ignore', detached: true },
  );

  let ws = null;
  const close = async () => {
    ws?.close();
    const exited = new Promise((resolve) => chrome.once('exit', resolve));
    try {
      process.kill(-chrome.pid, 'SIGKILL');
    } catch {
      chrome.kill('SIGKILL');
    }
    await Promise.race([exited, sleep(3_000)]);
    // A little more room for children to release their file handles, then
    // clean up best-effort: a leftover temp profile is not worth failing a
    // check that already got its answer.
    await sleep(300);
    try {
      rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
    } catch (error) {
      console.warn(`[cdp] could not remove ${profile}: ${error.message}`);
    }
  };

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

    ws = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      ws.onopen = resolve;
      ws.onerror = reject;
    });

    let nextId = 0;
    const pending = new Map();
    const listeners = new Map();
    const pageErrors = [];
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
      throw new Error(`timed out: ${label} (last: ${JSON.stringify(value)?.slice(0, 400)})`);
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

    /** A key with no text: navigation, Escape, and shortcuts such as "/". */
    const press = async (key) => {
      const [vk, code] = keyOf(key);
      const base = { key, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk };
      await send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...base });
      await send('Input.dispatchKeyEvent', { type: 'keyUp', ...base });
      await sleep(120);
    };

    /**
     * Typing as a keyboard does it — keydown, keypress, input, keyup per
     * character — so Event Timing sees each keystroke, which insertText would
     * not produce.
     */
    const typeText = async (text, delayMs = 60) => {
      for (const ch of text) {
        const [vk, code] = keyOf(ch);
        const base = { key: ch, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk };
        await send('Input.dispatchKeyEvent', {
          type: 'keyDown',
          text: ch,
          unmodifiedText: ch,
          ...base,
        });
        await send('Input.dispatchKeyEvent', { type: 'keyUp', ...base });
        await sleep(delayMs);
      }
    };

    return {
      browser,
      send,
      once,
      evaluate,
      call,
      waitFor,
      navigate,
      touch,
      tap,
      press,
      typeText,
      pageErrors,
      /** A 404 on a URL containing this is expected, not a fault. */
      expectMissing: (fragment) => {
        expectedMissing = fragment;
      },
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}
