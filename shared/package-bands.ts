/**
 * Where a trip sits in its bid package on a "more is better" measure: the
 * best quarter (green), the bottom quarter (red), or the middle (plain).
 * Bands come from the whole package, so a trip keeps its colour however the
 * list is filtered, and they adjust to each base and fleet instead of using
 * fixed numbers.
 */
export type Band = 'high' | 'mid' | 'low';

export interface PackageBands {
  /** At or above this is the best quarter. */
  high: number;
  /** At or below this is the bottom quarter. */
  low: number;
}

export const BAND_SHARE = 0.25;

/**
 * `perUnit` rounds the high bar down to a readable step: 4 = 15 minutes of
 * decimal hours, 100 = two decimals. Null when there is too little spread
 * to tell good from bad (fewer than two values, or all about the same).
 */
export function packageBands(
  values: number[],
  perUnit: number,
  share = BAND_SHARE
): PackageBands | null {
  const sorted = values
    .filter(value => Number.isFinite(value) && value > 0)
    .sort((a, b) => b - a);
  if (sorted.length < 2) return null;
  const count = Math.max(1, Math.ceil(sorted.length * share));
  const high = Math.floor(sorted[count - 1] * perUnit) / perUnit;
  const low = sorted[sorted.length - count];
  return low < high ? { high, low } : null;
}

export function bandOf(
  value: number,
  bands: PackageBands | null | undefined
): Band | null {
  if (!bands || !Number.isFinite(value)) return null;
  if (value >= bands.high) return 'high';
  if (value <= bands.low) return 'low';
  return 'mid';
}
