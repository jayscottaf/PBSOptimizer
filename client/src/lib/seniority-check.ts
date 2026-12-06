/**
 * Seniority numbers change every month (published on the 4th), but the
 * profile keeps whatever the pilot last typed. When a bid package for a
 * newer month arrives, ask the pilot to confirm or update their number.
 * Pure so the timing rules can be tested.
 */
import { parseAircraftCode } from '@shared/aircraft';
import { byPeriodNewestFirst, monthIndex } from '@shared/months';

/** Day of the month the new seniority list is published. */
export const SENIORITY_PUBLISHED_DAY = 4;

/** "2027-01" for a JAN 2027 package; null when the month is unreadable. */
export function periodKey(period: { month: string; year: number }) {
  const month = monthIndex(period.month);
  return month ? `${period.year}-${String(month).padStart(2, '0')}` : null;
}

/** Newest completed package in the pilot's base and fleet, if any. */
export function newestPackageForCategory<
  T extends {
    month: string;
    year: number;
    status: string;
    base: string;
    aircraft: string;
  },
>(packages: T[], category: { base: string; aircraft: string }): T | undefined {
  const fleet = parseAircraftCode(category.aircraft).baseType;
  return packages
    .filter(
      pkg =>
        pkg.status === 'completed' &&
        pkg.base.toUpperCase() === category.base.toUpperCase() &&
        parseAircraftCode(pkg.aircraft).baseType === fleet
    )
    .sort(byPeriodNewestFirst)[0];
}

/**
 * Ask when the newest package is for a month the pilot hasn't confirmed
 * their number for, unless they asked to be reminded later.
 */
export function shouldAskForSeniority(input: {
  newestPeriod: string | null;
  confirmedFor: string | null;
  snoozedUntil: number | null;
  now: Date;
}): boolean {
  if (!input.newestPeriod) return false;
  if (input.confirmedFor && input.confirmedFor >= input.newestPeriod) {
    return false;
  }
  return !(input.snoozedUntil && input.now.getTime() < input.snoozedUntil);
}

/**
 * "Remind me later": before the 4th, wait for the new list to be published;
 * otherwise ask again tomorrow.
 */
export function snoozeUntil(now: Date): number {
  const next =
    now.getDate() < SENIORITY_PUBLISHED_DAY
      ? new Date(now.getFullYear(), now.getMonth(), SENIORITY_PUBLISHED_DAY)
      : new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
  return next.getTime();
}
