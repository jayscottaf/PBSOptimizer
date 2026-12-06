import { parseAircraftCode } from './aircraft';
import { monthIndex } from './months';

interface PackageLike {
  id: number;
  month: string;
  year: number;
  base: string;
  aircraft: string;
  status?: string | null;
  uploadedAt?: string | Date | null;
}

const sameBidMonth = (a: PackageLike, b: PackageLike) => {
  const month = monthIndex(a.month);
  return (
    !!month &&
    a.year === b.year &&
    monthIndex(b.month) === month &&
    a.base.toUpperCase() === b.base.toUpperCase() &&
    parseAircraftCode(a.aircraft).baseType ===
      parseAircraftCode(b.aircraft).baseType
  );
};

/**
 * Earlier uploads of the same bid package: same month, year, base and fleet
 * (seat suffixes like "220-B" ignored). Only completed ones carry trips.
 */
export function earlierVersionsOf<P extends PackageLike>(
  current: PackageLike,
  packages: P[]
): P[] {
  return packages.filter(
    pkg =>
      pkg.id !== current.id &&
      pkg.status === 'completed' &&
      sameBidMonth(pkg, current)
  );
}

const uploadedTime = (pkg: PackageLike) =>
  new Date(pkg.uploadedAt ?? 0).getTime() || 0;

/**
 * Completed uploads that a newer completed upload of the same bid month
 * replaces, mapped to that newest copy's id. The newest copy (latest upload,
 * then highest id) is never in the map.
 */
export function replacedPackages(packages: PackageLike[]): Map<number, number> {
  const completed = packages.filter(pkg => pkg.status === 'completed');
  const replaced = new Map<number, number>();
  for (const pkg of completed) {
    const newest = completed
      .filter(other => sameBidMonth(other, pkg))
      .sort((a, b) => uploadedTime(b) - uploadedTime(a) || b.id - a.id)[0];
    if (newest && newest.id !== pkg.id) replaced.set(pkg.id, newest.id);
  }
  return replaced;
}
