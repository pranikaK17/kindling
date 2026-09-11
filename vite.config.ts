import { fileURLToPath } from 'node:url';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';
import { VitePWA } from 'vite-plugin-pwa';

export default defineConfig({
  resolve: {
    alias: { '@': fileURLToPath(new URL('./src', import.meta.url)) },
  },
  build: {
    target: 'es2022',
    // §9.1 budget: initial JS < 180KB gzipped. Warn well before we get there.
    chunkSizeWarningLimit: 220,
  },
  plugins: [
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
