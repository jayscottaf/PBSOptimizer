export interface TimelineSegment {
  date?: string;
  day?: string;
  flightNumber?: string;
  departure?: string;
  arrival?: string;
  departureTime?: string;
  arrivalTime?: string;
  blockTime?: string;
  isDeadhead?: boolean;
}

/** Keep the printed day offsets: A/C is day 1/3, including trips beyond G. */
export function groupTripDays(segments: TimelineSegment[]) {
  const groups = new Map<string, TimelineSegment[]>();
  for (const segment of segments) {
    const raw = String(segment.date || segment.day || '').toUpperCase();
    const day = /^[A-Z]$/.test(raw) ? raw : '?';
    groups.set(day, [...(groups.get(day) ?? []), segment]);
  }
  return Array.from(groups, ([letter, flights]) => ({
    letter,
    day: letter === '?' ? null : letter.charCodeAt(0) - 64,
    flights,
  })).sort((a, b) => (a.day ?? Infinity) - (b.day ?? Infinity));
}

export function formatFlightTime(value?: string): string {
  const match = String(value ?? '').match(/^(\d{2})[.:]?(\d{2})$/);
  if (!match || Number(match[1]) > 23 || Number(match[2]) > 59)
    return value || '—';
  return `${match[1]}:${match[2]}`;
}

export type TripDay = ReturnType<typeof groupTripDays>[number];

export interface TimelineLayover {
  city?: string;
  airport?: string;
  duration?: string;
  hotel?: string;
}

const layoverCity = (layover: TimelineLayover) =>
  String(layover.city || layover.airport || '').toUpperCase();

/**
 * Put each layover in the gap between the flying days it separates, so the
 * itinerary reads in order. Layovers are listed in trip order: with one per
 * gap they map one-to-one; otherwise each gap takes the next layover in the
 * city its last flight lands in or the next day leaves from (the hotel can
 * be across town: land at SFO, sleep in SJC). `after[i]` is the layover
 * following day i; anything that can't be placed comes back in `unplaced`
 * so it's still shown.
 */
export function placeLayovers<L extends TimelineLayover>(
  days: TripDay[],
  layovers: L[]
): { after: (L | null)[]; unplaced: L[] } {
  const after: (L | null)[] = days.map(() => null);
  const gaps = days.filter(d => d.day !== null).length - 1;
  if (gaps <= 0) return { after, unplaced: layovers };
  if (layovers.length === gaps) {
    layovers.forEach((layover, index) => (after[index] = layover));
    return { after, unplaced: [] };
  }
  const unplaced: L[] = [];
  let next = 0;
  for (let index = 0; index < gaps && next < layovers.length; index++) {
    const flights = days[index].flights;
    const landsAt = String(
      flights[flights.length - 1]?.arrival ?? ''
    ).toUpperCase();
    const leavesFrom = String(
      days[index + 1]?.flights[0]?.departure ?? ''
    ).toUpperCase();
    const match = layovers.findIndex((layover, i) => {
      const city = layoverCity(layover);
      return i >= next && (!city || city === landsAt || city === leavesFrom);
    });
    if (match === -1) continue;
    unplaced.push(...layovers.slice(next, match));
    after[index] = layovers[match];
    next = match + 1;
  }
  return { after, unplaced: [...unplaced, ...layovers.slice(next)] };
}

/** "Thu, Jan 1" for trip day `day` (1-based) of a trip starting on `startIso`. */
export function tripDayDate(startIso: string, day: number): string | null {
  const [year, month, date] = startIso.split('-').map(Number);
  if (!year || !month || !date) return null;
  return new Date(Date.UTC(year, month - 1, date + day - 1)).toLocaleDateString(
    'en-US',
    { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' }
  );
}

/** Where the trip's first flight leaves from and its last flight lands. */
export function tripEnds(days: TripDay[]) {
  const flights = days.filter(d => d.day !== null).flatMap(d => d.flights);
  return {
    starts: flights[0]?.departure || null,
    ends: flights[flights.length - 1]?.arrival || null,
  };
}

/** "Day 2" or "Days 2–3": the days with no flying between two flying days. */
export function quietDaysLabel(fromDay: number, toDay: number): string | null {
  const first = fromDay + 1;
  const last = toDay - 1;
  if (last < first) return null;
  return first === last ? `Day ${first}` : `Days ${first}–${last}`;
}
