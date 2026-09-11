/**
 * WCAG 2.1 relative luminance and contrast ratio.
 *
 * §9.2 requires a minimum 4.5:1 on quote-card templates and says to validate
 * it programmatically "since template ground colours are dynamic". That is the
 * right instinct: a hand-picked palette is only verified for the palette you
 * looked at, and these grounds are derived from image k-means at save time.
 */

export interface Rgb {
  r: number;
  g: number;
  b: number;
}

export function parseHex(hex: string): Rgb {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  if (!m?.[1]) throw new Error(`Not a 6-digit hex colour: ${hex}`);
  const n = Number.parseInt(m[1], 16);
  return { r: (n >> 16) & 0xff, g: (n >> 8) & 0xff, b: n & 0xff };
}

export const toHex = ({ r, g, b }: Rgb): string =>
  `#${[r, g, b].map((c) => Math.round(c).toString(16).padStart(2, '0')).join('')}`;

/** Per WCAG: linearise each channel, then weight by human luminance response. */
export function relativeLuminance(color: Rgb | string): number {
  const { r, g, b } = typeof color === 'string' ? parseHex(color) : color;
  const lin = (c: number): number => {
    const s = c / 255;
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}

/** 1:1 (identical) to 21:1 (black on white). */
export function contrastRatio(a: Rgb | string, b: Rgb | string): number {
  const la = relativeLuminance(a);
  const lb = relativeLuminance(b);
  const [hi, lo] = la > lb ? [la, lb] : [lb, la];
  return (hi + 0.05) / (lo + 0.05);
}

export const AA_NORMAL = 4.5;
export const AA_LARGE = 3;

export const meetsAA = (fg: Rgb | string, bg: Rgb | string, large = false): boolean =>
  contrastRatio(fg, bg) >= (large ? AA_LARGE : AA_NORMAL);

/**
 * Pick the ink for a given ground.
 *
 * Tries the near-black and near-white inks first, since a tinted ink on a
 * saturated ground is what gives the cards their character. Only if neither
 * clears the threshold does it fall back to pure black or white, which always
 * can — one of them is guaranteed to, because a colour cannot be simultaneously
 * too dark for white and too light for black at a 4.5 threshold.
 */
export function inkFor(ground: string, large = false): string {
  const candidates = ['#f4f1ea', '#14131a', '#ffffff', '#000000'];
  const threshold = large ? AA_LARGE : AA_NORMAL;

  let best = '#ffffff';
  let bestRatio = 0;

  for (const ink of candidates) {
    const ratio = contrastRatio(ink, ground);
    if (ratio >= threshold) return ink;
    if (ratio > bestRatio) {
      best = ink;
      bestRatio = ratio;
    }
  }

  return best;
}
