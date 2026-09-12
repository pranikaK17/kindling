import { rgbaToThumbHash, thumbHashToApproximateAspectRatio } from 'thumbhash';

/**
 * ThumbHash (§7.3): ~25 bytes on the record, decoded to a blurred placeholder
 * at paint with zero network cost. Chosen over BlurHash in the PRD for alpha
 * support and because it encodes aspect ratio.
 *
 * `thumbhash` is Evan Wallace's reference implementation — pure arithmetic, no
 * I/O, no DOM — so wrapping it here keeps core/algo's contract intact. The
 * encoder itself was not hand-rolled: it is the format's specification.
 */

/** The encoder refuses anything larger; the worker draws to fit this first. */
export const THUMBHASH_MAX_SIDE = 100;

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

export function base64ToBytes(base64: string): Uint8Array {
  const binary = atob(base64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) out[i] = binary.charCodeAt(i);
  return out;
}

export function encodeThumbHash(width: number, height: number, rgba: ArrayLike<number>): string {
  if (width > THUMBHASH_MAX_SIDE || height > THUMBHASH_MAX_SIDE) {
    throw new Error(`ThumbHash input must fit ${THUMBHASH_MAX_SIDE}px; got ${width}×${height}`);
  }
  return bytesToBase64(rgbaToThumbHash(width, height, rgba));
}

export const thumbHashAspectRatio = (base64: string): number =>
  thumbHashToApproximateAspectRatio(base64ToBytes(base64));
