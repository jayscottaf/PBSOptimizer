import { packageBands, type PackageBands } from './package-bands';

/** Credit ÷ block: pay per hour actually flown. 0 when block is missing. */
export function creditBlockRatio(pairing: {
  creditHours?: unknown;
  blockHours?: unknown;
}): number {
  const credit = parseFloat(String(pairing.creditHours ?? '0')) || 0;
  const block = parseFloat(String(pairing.blockHours ?? '0')) || 0;
  return block > 0 ? credit / block : 0;
}

/**
 * Best/bottom quarter of a package by C/B ratio, at the two decimals the
 * table shows. Relative to the package because typical ratios differ by
 * base and fleet: fixed 1.30/1.20/1.10 cutoffs painted most NYC 220 trips
 * red.
 */
export function creditBlockBands(
  pairings: Array<{ creditHours?: unknown; blockHours?: unknown }>
): PackageBands | null {
  return packageBands(pairings.map(creditBlockRatio), 100);
}
