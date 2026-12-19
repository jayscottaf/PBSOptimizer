import { differenceInCalendarDays, format } from 'date-fns';
import {
  decimalHoursToMinutes,
  printedDurationMinutes,
} from '../../../shared/durations';
import type { CarryOutCreditAllocation } from '../../../shared/bid-package-parameters';

type Entry = {
  startDate: string;
  endDate: string;
  kind?: string;
  creditHours?: string | null;
  pairing: {
    pairingNumber: string;
    creditHours: string;
    blockHours: string;
    bidPackageId?: number;
    flightSegments?: Array<{
      date?: string;
      blockTime?: string;
      isDeadhead?: boolean;
    }> | null;
  } | null;
};

// Only split block when the printed legs reconcile with the trip total.
function splitBlock(
  trip: NonNullable<Entry['pairing']>,
  first: number,
  last: number
) {
  let total = 0,
    included = 0;
  for (const leg of trip.flightSegments ?? []) {
    if (leg.isDeadhead) continue;
    if (!leg.date || !/^[A-Z]$/.test(leg.date)) return null;
    const offset = leg.date.charCodeAt(0) - 65;
    const minutes = printedDurationMinutes(leg.blockTime?.replace(/^\./, '0.'));
    total += minutes;
    if (offset >= first && offset <= last) included += minutes;
  }
  return total === decimalHoursToMinutes(trip.blockHours) ? included : null;
}

export function calendarSummary(
  events: Entry[],
  start: Date,
  end: Date,
  allocationsFor: (packageId?: number) => CarryOutCreditAllocation[] = () => []
) {
  const bidPeriodDays = differenceInCalendarDays(end, start) + 1;
  const duty = new Set<number>();
  let entries = 0,
    pairings = 0,
    credit = 0,
    block = 0;
  let partialCredit = false,
    partialBlock = false;
  for (const event of events) {
    const departure = new Date(event.startDate);
    const from = differenceInCalendarDays(departure, start);
    const to = differenceInCalendarDays(new Date(event.endDate), start);
    const first = Math.max(0, from),
      last = Math.min(bidPeriodDays - 1, to);
    if (!(first <= last)) continue;
    entries++;
    if (event.kind !== 'vacation') {
      for (let day = first; day <= last; day++) duty.add(day);
    }
    const trip = event.pairing;
    if (trip || event.kind === 'pairing') pairings++;
    const minutes = decimalHoursToMinutes(
      trip?.creditHours ?? event.creditHours ?? 0
    );
    if (first === from && last === to) {
      credit += minutes;
      block += decimalHoursToMinutes(trip?.blockHours ?? 0);
      continue;
    }
    const split =
      trip &&
      allocationsFor(trip.bidPackageId).find(
        row =>
          row.pairingNumber === trip.pairingNumber &&
          row.departureDate === format(departure, 'MM/dd') &&
          row.arrivalDate === format(new Date(event.endDate), 'MM/dd')
      );
    if (split && !(from < 0 && to >= bidPeriodDays)) {
      credit += decimalHoursToMinutes(
        from < 0 ? split.carryOutCreditHours : split.currentMonthCreditHours
      );
    } else if (minutes) partialCredit = true;
    if (trip) {
      const part = splitBlock(trip, first - from, last - from);
      if (part === null) partialBlock = true;
      else block += part;
    }
  }
  return {
    entries,
    pairings,
    bidPeriodDays,
    totalWorkingDays: duty.size,
    totalDaysOff: bidPeriodDays - duty.size,
    totalCreditHours: credit / 60,
    totalBlockHours: block / 60,
    partialCredit,
    partialBlock,
  };
}
