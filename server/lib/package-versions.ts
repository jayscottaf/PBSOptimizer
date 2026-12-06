import { parseAircraftCode } from '../../shared/aircraft';
import { monthIndex } from '../../shared/months';

interface PackageLike {
  id: number;
  month: string;
  year: number;
  base: string;
  aircraft: string;
  status?: string | null;
}

/**
 * Earlier uploads of the same bid package: same month, year, base and fleet
 * (seat suffixes like "220-B" ignored). Only completed ones carry trips.
 */
export function earlierVersionsOf<P extends PackageLike>(
  current: PackageLike,
  packages: P[]
): P[] {
  const month = monthIndex(current.month);
  const fleet = parseAircraftCode(current.aircraft).baseType;
  if (!month) return [];
  return packages.filter(
    pkg =>
      pkg.id !== current.id &&
      pkg.status === 'completed' &&
      pkg.year === current.year &&
      monthIndex(pkg.month) === month &&
      pkg.base.toUpperCase() === current.base.toUpperCase() &&
      parseAircraftCode(pkg.aircraft).baseType === fleet
  );
}

interface TripKey {
  id: number;
  pairingNumber: string;
  effectiveDates: string | null;
}

const datesKey = (dates: string | null) =>
  String(dates ?? '')
    .toUpperCase()
    .replace(/\s+/g, ' ')
    .trim();

/**
 * For each trip in an earlier copy, the same trip in the new copy: matched by
 * trip number and effective dates, or by trip number alone when the new copy
 * has only one trip with that number (the dates may read differently after a
 * parser fix). Ambiguous or missing trips are left out, never guessed.
 */
export function matchTripsAcrossVersions(
  earlier: TripKey[],
  latest: TripKey[]
): Map<number, number> {
  const byNumberAndDates = new Map<string, number[]>();
  const byNumber = new Map<string, number[]>();
  for (const trip of latest) {
    const exact = `${trip.pairingNumber}|${datesKey(trip.effectiveDates)}`;
    byNumberAndDates.set(exact, [
      ...(byNumberAndDates.get(exact) ?? []),
      trip.id,
    ]);
    byNumber.set(trip.pairingNumber, [
      ...(byNumber.get(trip.pairingNumber) ?? []),
      trip.id,
    ]);
  }
  const moves = new Map<number, number>();
  for (const trip of earlier) {
    const exact = byNumberAndDates.get(
      `${trip.pairingNumber}|${datesKey(trip.effectiveDates)}`
    );
    const sameNumber = byNumber.get(trip.pairingNumber);
    const target =
      exact?.length === 1
        ? exact[0]
        : sameNumber?.length === 1
          ? sameNumber[0]
          : undefined;
    if (target !== undefined) moves.set(trip.id, target);
  }
  return moves;
}
