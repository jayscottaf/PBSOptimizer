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
