import { packageBands, type PackageBands } from './package-bands';

/**
 * Credit per day: total pay credit divided by the days the trip spans.
 * Total credit favours long trips (a 5-day nearly always out-credits a turn);
 * per day compares trips of any length by what they pay for the days given up.
 */
export function creditPerDay(pairing: {
  creditHours?: unknown;
  pairingDays?: unknown;
}): number {
  const credit = parseFloat(String(pairing.creditHours ?? '0')) || 0;
  const days = Math.max(1, Number(pairing.pairingDays) || 1);
  return credit / days;
}

/** Share of a package's trips the "High credit/day" chip aims to keep. */
export const HIGH_CREDIT_PER_DAY_SHARE = 0.25;

/**
 * The credit per day (decimal hours) the best quarter of a package's trips
 * reach, rounded down to 15 minutes so the label reads cleanly ("5:30").
 * Taken from the whole package, so it means the same thing all month
 * whatever else is filtered. Null when there are no trips to measure.
 */
export function highCreditPerDayCutoff(
  pairings: Array<{ creditHours?: unknown; pairingDays?: unknown }>,
  share = HIGH_CREDIT_PER_DAY_SHARE
): number | null {
  const values = pairings
    .map(creditPerDay)
    .filter(value => value > 0)
    .sort((a, b) => b - a);
  if (!values.length) return null;
  const index = Math.max(0, Math.ceil(values.length * share) - 1);
  return Math.floor(values[index] * 4) / 4;
}

/** Best/bottom quarter of a package by credit per day (see package-bands). */
export function creditPerDayBands(
  pairings: Array<{ creditHours?: unknown; pairingDays?: unknown }>
): PackageBands | null {
  return packageBands(pairings.map(creditPerDay), 4);
}
