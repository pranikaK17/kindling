import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { extractMetadata } from '../api/_lib/ogparse';
import { BlockedRequestError, safeGet } from '../api/_lib/ssrf';

/**
 * Integration tests for the guard, against a real listening socket.
 *
 * The unit tests in ssrf.test.ts cover `validateUrl` and the IP classifier in
 * isolation, but the control that actually prevents SSRF is the custom `lookup`
 * hook at connect time, and that one cannot be verified without a real
 * connection attempt. So this suite stands up a server on loopback — the single
 * most sensitive destination there is — and asserts we refuse to talk to it.
 */

let server: http.Server;
let port = 0;
let hits = 0;

const HTML = `<!doctype html>
<html><head>
  <title>Raw &amp; Unfiltered</title>
  <meta property="og:title" content="Distributed caching, explained">
  <meta content="A post about cache invalidation" property="og:description">
  <meta name='twitter:image' content='/img/cover.png'>
  <meta property="og:site_name" content="Example Blog">
  <link rel="canonical" href="https://example.com/canonical-post">
</head><body>ignored</body></html>`;

beforeAll(async () => {
  server = http.createServer((req, res) => {
    hits += 1;
    if (req.url === '/redirect-to-self') {
      res.writeHead(302, { Location: `http://127.0.0.1:${port}/` });
      res.end();
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(HTML);
  });

  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      port = (server.address() as AddressInfo).port;
      resolve();
    });
  });
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

describe('safeGet against a live loopback server', () => {
  it('is a real, reachable server (so the refusal below means something)', async () => {
    // Control case: prove the target actually answers, using a plain request.
    const body = await new Promise<string>((resolve, reject) => {
      http
        .get(`http://127.0.0.1:${port}/`, (res) => {
          let text = '';
          res.on('data', (c) => {
            text += String(c);
          });
          res.on('end', () => resolve(text));
        })
        .on('error', reject);
    });
    expect(body).toContain('og:title');
  });

  it('refuses to fetch loopback by IP', async () => {
    const before = hits;
    await expect(safeGet(`http://127.0.0.1:${port}/`, opts())).rejects.toThrow(BlockedRequestError);
    // Never even opened a connection.
    expect(hits).toBe(before);
  });

  it('refuses to fetch loopback by name', async () => {
    const before = hits;
    await expect(safeGet(`http://localhost:${port}/`, opts())).rejects.toThrow(BlockedRequestError);
    expect(hits).toBe(before);
  });

  it('refuses the IPv6 loopback literal', async () => {
    await expect(safeGet(`http://[::1]:${port}/`, opts())).rejects.toThrow(BlockedRequestError);
  });

  it('refuses a non-web port even on a public-looking host', async () => {
    await expect(safeGet('http://example.com:6379/', opts())).rejects.toThrow(BlockedRequestError);
  });

  it('rejects a non-HTML content type before reading a body', async () => {
    await expect(
      safeGet(`http://127.0.0.1:${port}/`, {
        ...opts(),
        allowedContentTypes: ['application/json'],
      }),
    ).rejects.toThrow(BlockedRequestError);
  });

  it('never leaks the target address in the public message', async () => {
    try {
      await safeGet(`http://127.0.0.1:${port}/`, opts());
      expect.unreachable('should have been blocked');
    } catch (error) {
      const e = error as BlockedRequestError;
      expect(e.publicMessage).toBe('That URL could not be fetched.');
      expect(e.publicMessage).not.toContain('127.0.0.1');
      expect(e.publicMessage).not.toContain(String(port));
    }
  });
});

describe('OG extraction against the fixture', () => {
  it('reads tags regardless of attribute order or quote style', () => {
    const meta = extractMetadata(HTML, 'https://example.com/post');

    expect(meta.title).toBe('Distributed caching, explained');
    // content-before-property ordering
    expect(meta.description).toBe('A post about cache invalidation');
    // single-quoted attributes, and a relative URL resolved against the page
    expect(meta.image).toBe('https://example.com/img/cover.png');
    expect(meta.siteName).toBe('Example Blog');
    expect(meta.canonical).toBe('https://example.com/canonical-post');
  });

  it('falls back to <title> and decodes entities', () => {
    const meta = extractMetadata(
      '<html><head><title>Raw &amp; Unfiltered</title></head></html>',
      'https://example.com/',
    );
    expect(meta.title).toBe('Raw & Unfiltered');
  });

  it('drops a javascript: og:image rather than passing it through', () => {
    const meta = extractMetadata(
      `<meta property="og:image" content="javascript:alert(1)">`,
      'https://example.com/',
    );
    expect(meta.image).toBeNull();
  });

  it('survives malformed markup without throwing', () => {
    for (const html of ['', '<meta', '<meta>', '<meta property>', '<title>', '<<<>>>']) {
      expect(() => extractMetadata(html, 'https://example.com/')).not.toThrow();
    }
  });
});

const opts = () => ({
  accept: 'text/html',
  allowedContentTypes: ['text/html', 'application/xhtml+xml'] as const,
  stopAt: '</head>',
});
