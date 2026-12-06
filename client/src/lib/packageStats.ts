import { maxLayoverMinutes } from '@/lib/layover';
import { creditPerDay } from '@/lib/credit-per-day';

/** Pure KPI calculations over the client-side pairing list. */

interface PairingLike {
  holdProbability?: number | string | null;
  creditHours?: number | string | null;
  layovers?: unknown;
  [key: string]: unknown;
}

export function countLikelyToHold(
  pairings: PairingLike[],
  minPct = 70
): number {
  return pairings.filter(p => Number(p.holdProbability ?? 0) >= minPct).length;
}

/** Trips at or above the package's high credit-per-day cutoff (see
 *  highCreditPerDayCutoff); none when there is no cutoff yet. */
export function countHighCredit(
  pairings: PairingLike[],
  cutoff: number | null
): number {
  if (cutoff === null) return 0;
  return pairings.filter(p => creditPerDay(p) >= cutoff).length;
}

export function countLongLayover(
  pairings: PairingLike[],
  minHours = 20
): number {
  const minMinutes = minHours * 60;
  return pairings.filter(p => maxLayoverMinutes(p) >= minMinutes).length;
}

export function pct(part: number, total: number): string {
  if (!total) return '0%';
  return `${Math.round((part / total) * 100)}%`;
}
