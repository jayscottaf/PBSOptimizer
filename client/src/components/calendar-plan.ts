import { decimalHoursToMinutes } from '../../../shared/durations';

// PWA 23 U.1.a, regular line holders only. No bank draw assumed.
export function greenSlipGap(alvHours: number, creditHours: number, incomplete = false) {
  const alv = decimalHoursToMinutes(alvHours);
  if (!Number.isFinite(alv) || alv <= 300) return null;
  const trigger = Math.min(alv - 300, 72 * 60);
  const credit = decimalHoursToMinutes(creditHours);
  return { trigger, remaining: incomplete || !Number.isFinite(credit) ? null : trigger - credit };
}

export function splitPlan<T extends { id: number }>(events: T[], excluded: number[]) {
  const ids = new Set(excluded);
  return {
    included: events.filter(event => !ids.has(event.id)),
    parked: events.filter(event => ids.has(event.id)),
  };
}
