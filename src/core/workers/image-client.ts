import type { ImageProcessor } from './image-types';

/**
 * Main-thread handle on the image worker, via Comlink so calls are typed rather
 * than hand-rolled postMessage plumbing (§8).
 *
 * Only ever reached through a dynamic `import()`, so neither Comlink nor the
 * worker bundle is part of the initial JS the §9.1 budget measures. The worker
 * itself starts on first use, not at boot.
 */

export const imageWorkerSupported = (): boolean =>
  typeof Worker !== 'undefined' &&
  typeof OffscreenCanvas !== 'undefined' &&
  typeof createImageBitmap === 'function';

let processor: Promise<ImageProcessor> | null = null;

export function imageProcessor(): Promise<ImageProcessor> {
  processor ??= (async () => {
    const { wrap } = await import('comlink');
    const worker = new Worker(new URL('./image.worker.ts', import.meta.url), {
      type: 'module',
      name: 'kindling-image',
    });
    const remote = wrap<ImageProcessor>(worker);
    return {
      process: (input) => remote.process(input),
      fingerprint: (input) => remote.fingerprint(input),
    };
  })();
  return processor;
}
