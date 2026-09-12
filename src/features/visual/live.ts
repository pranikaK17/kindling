import { repo } from '@/core/db/repo';
import { TransientError } from '@/core/jobs/runner';
import { deleteBlob, getBlob, putBlob } from '@/core/storage/blobs';
import { imageProcessor } from '@/core/workers/image-client';
import type { ImageProcessor } from '@/core/workers/image-types';
import { type ImageCandidate, ImageSearchResponse } from '../../../api/_lib/imagesearch';
import { Metadata } from '../../../api/_lib/ogparse';
import { type PipelineDeps, libraryDHashes } from './pipeline';
import type { SearchDeps } from './search';

/**
 * The real I/O behind the pipeline and the picker. Everything in here is what
 * the tests replace, so it stays thin: fetch, parse, classify.
 */

export class SearchUnavailableError extends Error {
  constructor(readonly busy: boolean) {
    super(busy ? 'Image search is busy' : 'Image search is unavailable');
    this.name = 'SearchUnavailableError';
  }
}

/** Starts the worker on first use rather than at boot. */
const lazyProcessor: ImageProcessor = {
  process: async (input) => (await imageProcessor()).process(input),
  fingerprint: async (input) => (await imageProcessor()).fingerprint(input),
};

const RETRYABLE_STATUS = new Set([429, 503, 504]);

async function fetchMetadata(url: string): Promise<{ image: string | null }> {
  let response: Response;
  try {
    response = await fetch(`/api/metadata?url=${encodeURIComponent(url)}`);
  } catch {
    throw new TransientError('metadata: network');
  }
  if (RETRYABLE_STATUS.has(response.status)) {
    throw new TransientError(`metadata: HTTP ${response.status}`);
  }
  // A blocked URL, an error page, a non-HTML link: no image, and asking again
  // will not change that.
  if (!response.ok) return { image: null };

  // Parsed again here: the SW's network-first cache can replay this body.
  const parsed = Metadata.safeParse(await response.json().catch(() => null));
  return { image: parsed.success ? parsed.data.image : null };
}

async function search(query: string): Promise<ImageCandidate[]> {
  const response = await fetch(`/api/images?q=${encodeURIComponent(query)}`);
  if (!response.ok) throw new SearchUnavailableError(RETRYABLE_STATUS.has(response.status));
  return ImageSearchResponse.parse(await response.json()).results;
}

export const livePipelineDeps = (): PipelineDeps => ({
  repo,
  processor: lazyProcessor,
  storeVariant: (key, variant) =>
    putBlob(key, variant.blob, { durable: false, mime: variant.mime }),
  deleteBlob,
  readBlob: getBlob,
  fetchMetadata,
  online: () => typeof navigator === 'undefined' || navigator.onLine !== false,
});

export const liveSearchDeps = (): SearchDeps => ({
  search,
  processor: lazyProcessor,
  libraryHashes: () => libraryDHashes(repo),
});
