/**
 * The minimum bar for an image to become a visual without a human looking at
 * it first — PRD §12.5, answered with a measurable rule rather than left as a
 * judgement call. See ADR 0007.
 *
 * Applied to rung 4 (a scraped OG image is assigned automatically) and to rung
 * 5 candidates (so the picker never offers a tile that will look broken in the
 * grid). Not applied to a shared screenshot, which is the user's own choice, or
 * to YouTube and GitHub, whose sizes are known.
 */

/**
 * Half the 600px grid variant's width. Below it, the grid tile is upscaled on
 * any phone at 2× density — the soft, favicon-sized OG image that sites fall
 * back to when an article has no picture.
 */
export const MIN_IMAGE_WIDTH = 300;
export const MIN_IMAGE_HEIGHT = 150;

/**
 * 3:1 either way. Past that a masonry tile (F-14 forbids cropping) is a sliver
 * or a banner, and the typeset card reads better.
 */
export const MAX_ASPECT = 3;

export function meetsQualityBar(width: number, height: number): boolean {
  if (width < MIN_IMAGE_WIDTH || height < MIN_IMAGE_HEIGHT) return false;
  const ratio = width / height;
  return ratio <= MAX_ASPECT && ratio >= 1 / MAX_ASPECT;
}
