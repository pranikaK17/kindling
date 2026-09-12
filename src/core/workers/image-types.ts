import type { Variant } from '@/core/db/models';

/**
 * The image worker's contract (§7.7) — shared by the worker, its main-thread
 * client, and the pipeline's test fakes.
 *
 * Outcomes are returned, not thrown. An Error crossing a worker boundary is
 * structured-cloned into a plain Error with its class stripped, so the pipeline
 * could not tell "404, try the next thumbnail size" from "cannot decode, give
 * up" from "offline, try later". A discriminated union survives the clone.
 */

export type ImageInput = { kind: 'blob'; blob: Blob } | { kind: 'url'; url: string };

export type LoadFailure =
  | { ok: false; reason: 'network' }
  | { ok: false; reason: 'http'; status: number }
  | { ok: false; reason: 'undecodable' }
  | { ok: false; reason: 'unsupported'; detail: string };

export interface EncodedVariant {
  blob: Blob;
  width: number;
  height: number;
  mime: Variant['mime'];
}

export interface ProcessedImage {
  /** Intrinsic size of the decoded original — what masonry packs on (§7.3). */
  width: number;
  height: number;
  grid: EncodedVariant;
  detail: EncodedVariant | null;
  thumbhash: string;
  dominant: [string, string, string] | null;
  dhash: string;
}

export type ProcessOutcome = { ok: true; image: ProcessedImage } | LoadFailure;

export type FingerprintOutcome =
  | { ok: true; width: number; height: number; dhash: string }
  | LoadFailure;

export interface ImageProcessor {
  /** Decode, derive both variants, and fingerprint. */
  process(input: ImageInput): Promise<ProcessOutcome>;
  /** Decode and dHash only — for F-9 over search candidates, where no bytes are kept. */
  fingerprint(input: ImageInput): Promise<FingerprintOutcome>;
}
