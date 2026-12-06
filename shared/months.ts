const MONTHS = [
  'JAN',
  'FEB',
  'MAR',
  'APR',
  'MAY',
  'JUN',
  'JUL',
  'AUG',
  'SEP',
  'OCT',
  'NOV',
  'DEC',
];

/** "SEP", "Sep", "September" -> 9; 0 when unrecognized. */
export function monthIndex(month: string): number {
  return (
    MONTHS.indexOf(
      String(month ?? '')
        .trim()
        .slice(0, 3)
        .toUpperCase()
    ) + 1
  );
}

/**
 * Newest period first. Months stored as text ("SEP", "September") sort
 * alphabetically in SQL, which put SEP ahead of DEC and OCT; this orders
 * them as calendar months.
 */
export function byPeriodNewestFirst(
  a: { month: string; year: number },
  b: { month: string; year: number }
): number {
  return b.year - a.year || monthIndex(b.month) - monthIndex(a.month);
}
