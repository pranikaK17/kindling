import { fileURLToPath } from 'node:url';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { type Plugin, defineConfig } from 'vite';
import { VitePWA } from 'vite-plugin-pwa';

/**
 * Serve `/api/*` in `npm run dev` from the same handler modules Vercel deploys.
 *
 * Without it, `/api/image` falls through to the SPA shell in dev: every proxied
 * image "decodes" an HTML page, enrichment silently fails, and the picker finds
 * nothing — so the pipeline could only ever be exercised in production. The
 * handlers are Web `Request → Response` functions, so this is a thin adapter,
 * and it runs them through the real SSRF guard. Dev server only; not in builds.
 */
function devApi(): Plugin {
  return {
    name: 'kindling-dev-api',
    apply: 'serve',
    configureServer(server) {
      server.middlewares.use(async (req, res, next) => {
        const route = req.url?.match(/^\/api\/(image|images|metadata)(?:\?|$)/)?.[1];
        if (!route) return next();
        try {
          const mod = await server.ssrLoadModule(`/api/${route}.ts`);
          const handler = mod.default as (request: Request) => Promise<Response>;
          const response = await handler(
            new Request(new URL(req.url ?? '/', 'http://localhost'), {
              method: req.method ?? 'GET',
              headers: { 'x-real-ip': req.socket.remoteAddress ?? 'dev' },
            }),
          );
          res.statusCode = response.status;
          response.headers.forEach((value, key) => res.setHeader(key, value));
          res.end(Buffer.from(await response.arrayBuffer()));
        } catch (error) {
          next(error);
        }
      });
    },
  };
}

export default defineConfig({
  resolve: {
    alias: { '@': fileURLToPath(new URL('./src', import.meta.url)) },
  },
  build: {
    target: 'es2022',
    // §9.1 budget: initial JS < 180KB gzipped. Warn well before we get there.
    chunkSizeWarningLimit: 220,
  },
  // Module workers, so the image worker's imports (Comlink, core/algo) are
  // bundled as ES modules rather than forced into an IIFE.
  worker: { format: 'es' },
  plugins: [
    devApi(),
    react(),
    tailwindcss(),
    VitePWA({
      // injectManifest (not generateSW): the POST share-target handler and the
      // /_kindling/blob/ resolver are custom fetch handlers Workbox cannot generate.
      strategies: 'injectManifest',
      srcDir: 'src',
      filename: 'sw.ts',
      registerType: 'prompt',
      injectManifest: {
        globPatterns: ['**/*.{js,css,html,svg,png,woff2}'],
      },
      devOptions: { enabled: true, type: 'module', navigateFallback: 'index.html' },
      manifest: {
        name: 'Kindling',
        short_name: 'Kindling',
        description: 'A browsable, visual memory for the things you save.',
        start_url: '/',
        scope: '/',
        display: 'standalone',
        display_override: ['standalone', 'minimal-ui'],
        orientation: 'portrait',
        background_color: '#0b0b0f',
        theme_color: '#0b0b0f',
        categories: ['productivity', 'utilities'],
        icons: [
          { src: '/icons/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
          { src: '/icons/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
          {
            src: '/icons/maskable-512.png',
            sizes: '512x512',
            type: 'image/png',
            purpose: 'maskable',
          },
        ],
        // F-1: load-bearing capture path. POST + multipart is required to
        // receive shared *screenshots*, not just links.
        share_target: {
          action: '/save',
          method: 'POST',
          enctype: 'multipart/form-data',
          params: {
            title: 'title',
            text: 'text',
            url: 'url',
            files: [{ name: 'image', accept: ['image/*'] }],
          },
        },
        shortcuts: [
          { name: 'Save something', url: '/save' },
          { name: 'Wander', url: '/?mode=wander' },
        ],
      },
    }),
  ],
});
