/**
 * Affinity (§7.1 step 2): cosine similarity between a mode's sparse tag-weight
 * vector and a card's tag vector.
 *
 * A card's vector is binary — a card either carries a tag or it does not — so
 * the cosine reduces to the summed weights of the card's tags over the product
 * of the two norms. The mode's side is prepared once per ranking pass rather
 * than once per card.
 */

export type TagWeights = Readonly<Record<string, number>>;

export interface PreparedWeights {
  readonly weights: ReadonlyMap<string, number>;
  readonly norm: number;
}

export function prepareWeights(tagWeights: TagWeights): PreparedWeights {
  const weights = new Map<string, number>();
  for (const [tag, weight] of Object.entries(tagWeights)) {
    if (!Number.isFinite(weight) || weight === 0) continue;
    weights.set(tag, weight);
  }
  // hypot, not sqrt of summed squares: squaring a weight of 1e-170 underflows
  // to zero, and a mode with real preferences would rank as if it had none.
  return { weights, norm: Math.hypot(...weights.values()) };
}

const clamp = (x: number): number => (x > 1 ? 1 : x < -1 ? -1 : x);

/** Cosine of the prepared weights against a binary vector over `tags`. */
export function tagAffinity(prepared: PreparedWeights, tags: readonly string[]): number {
  if (prepared.norm === 0 || tags.length === 0) return 0;
  const distinct = new Set(tags);
  let dot = 0;
  for (const tag of distinct) dot += prepared.weights.get(tag) ?? 0;
  return clamp(dot / (prepared.norm * Math.sqrt(distinct.size)));
}

/** General sparse cosine. Zero when either vector has no weight. */
export function sparseCosine(a: TagWeights, b: TagWeights): number {
  const pa = prepareWeights(a);
  const pb = prepareWeights(b);
  if (pa.norm === 0 || pb.norm === 0) return 0;
  const [small, large] = pa.weights.size <= pb.weights.size ? [pa, pb] : [pb, pa];
  let dot = 0;
  for (const [tag, weight] of small.weights) dot += weight * (large.weights.get(tag) ?? 0);
  return clamp(dot / (pa.norm * pb.norm));
}
