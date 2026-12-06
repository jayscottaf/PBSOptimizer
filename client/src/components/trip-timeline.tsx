import {
  groupTripDays,
  formatFlightTime,
  placeLayovers,
  quietDaysLabel,
  tripDayDate,
  tripEnds,
  type TimelineLayover,
  type TimelineSegment,
} from '@/lib/trip-timeline';
import { formatLayoverMinutes, layoverDurationToMinutes } from '@/lib/layover';
import { formatDuration, printedDurationMinutes } from '@shared/durations';

interface Props {
  segments: TimelineSegment[];
  layovers?: TimelineLayover[] | null;
  /** ISO date the trip departs, when it has exactly one: dates each day. */
  startDate?: string;
}

function LayoverCard({
  layover,
  quietDays,
}: {
  layover: TimelineLayover;
  quietDays?: string | null;
}) {
  const city = layover.city || layover.airport;
  return (
    <div className="rounded-lg border border-l-4 border-l-emerald-500 bg-emerald-500/5 px-3 py-2.5">
      <div className="flex items-baseline justify-between gap-3">
        <p className="font-semibold">{city ? `${city} layover` : 'Layover'}</p>
        <p className="font-semibold tabular-nums text-emerald-700 dark:text-emerald-400">
          {formatLayoverMinutes(layoverDurationToMinutes(layover.duration))}
        </p>
      </div>
      {layover.hotel && (
        <p className="mt-0.5 text-sm text-muted-foreground">{layover.hotel}</p>
      )}
      {quietDays && (
        <p className="mt-0.5 text-xs text-muted-foreground">
          No flying on {quietDays}
        </p>
      )}
    </div>
  );
}

export function TripTimeline({ segments, layovers, startDate }: Props) {
  const days = groupTripDays(segments);
  if (!days.length)
    return (
      <p className="text-sm text-muted-foreground">
        No flight segments available. Check the original report below.
      </p>
    );
  const { after, unplaced } = placeLayovers(
    days,
    Array.isArray(layovers) ? layovers : []
  );
  const { starts, ends } = tripEnds(days);
  return (
    <div className="space-y-4">
      {starts && ends && (
        <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1 text-sm">
          <p>
            <span className="text-muted-foreground">Starts</span>{' '}
            <span className="text-base font-semibold">{starts}</span>
          </p>
          <p>
            <span className="text-muted-foreground">Ends</span>{' '}
            <span className="text-base font-semibold">{ends}</span>
          </p>
          {starts !== ends && (
            <p className="w-full rounded-md bg-amber-500/10 px-2 py-1 text-xs text-amber-800 dark:text-amber-300">
              Ends at a different airport than it starts.
            </p>
          )}
        </div>
      )}
      <ol
        aria-label="Trip itinerary"
        className="space-y-5 border-l-2 border-primary/30 pl-5"
      >
        {days.map(({ letter, day, flights }, index) => {
          const previous = index > 0 ? days[index - 1] : null;
          const next = days[index + 1];
          // Days with no flying are noted on the layover that covers them;
          // only say it here when no layover was printed for that gap.
          const uncoveredQuiet =
            day && previous?.day && !after[index - 1]
              ? quietDaysLabel(previous.day, day)
              : null;
          const date = day && startDate ? tripDayDate(startDate, day) : null;
          return (
            <li key={letter} className="relative">
              <span
                aria-hidden="true"
                className="absolute -left-[27px] top-1 h-3 w-3 rounded-full border-2 border-background bg-primary"
              />
              {uncoveredQuiet && (
                <p className="mb-2 text-xs text-muted-foreground">
                  No flights listed on {uncoveredQuiet}
                </p>
              )}
              <h4 className="mb-2 text-sm font-semibold">
                {day ? `Day ${day}` : 'Day not specified'}
                {day && (
                  <span className="font-normal text-muted-foreground">
                    {' · '}
                    {date ?? letter}
                  </span>
                )}
              </h4>
              <div className="space-y-2">
                {flights.map((flight, flightIndex) => (
                  <div
                    key={flightIndex}
                    className="rounded-lg border bg-card px-3 py-2.5"
                  >
                    <div className="flex items-baseline justify-between gap-3">
                      <p className="font-semibold">
                        {flight.departure || '—'}{' '}
                        <span aria-label="to" className="text-muted-foreground">
                          →
                        </span>{' '}
                        {flight.arrival || '—'}
                      </p>
                      <p className="text-right text-xs text-muted-foreground">
                        Flight {flight.flightNumber || '—'}
                        {flight.isDeadhead && (
                          <span className="ml-1.5 rounded bg-amber-500/15 px-1.5 py-0.5 font-medium text-amber-800 dark:text-amber-300">
                            Deadhead
                          </span>
                        )}
                      </p>
                    </div>
                    <div className="mt-1 flex items-baseline justify-between gap-3 text-sm">
                      <p className="tabular-nums text-muted-foreground">
                        Dep{' '}
                        <span className="font-semibold text-foreground">
                          {formatFlightTime(flight.departureTime)}
                        </span>
                        {' · '}Arr{' '}
                        <span className="font-semibold text-foreground">
                          {formatFlightTime(flight.arrivalTime)}
                        </span>
                      </p>
                      <p className="tabular-nums text-xs text-muted-foreground">
                        Block{' '}
                        {formatDuration(
                          printedDurationMinutes(flight.blockTime),
                          ':'
                        )}
                      </p>
                    </div>
                  </div>
                ))}
                {after[index] && (
                  <LayoverCard
                    layover={after[index]!}
                    quietDays={
                      day && next?.day ? quietDaysLabel(day, next.day) : null
                    }
                  />
                )}
              </div>
            </li>
          );
        })}
      </ol>
      {unplaced.length > 0 && (
        <section aria-label="Other layovers" className="space-y-2">
          <h4 className="text-sm font-semibold">
            Layovers not matched to a day
          </h4>
          <p className="text-xs text-muted-foreground">
            The report lists these, but the flights above don&apos;t show where
            they fit. Check the original report below.
          </p>
          {unplaced.map((layover, index) => (
            <LayoverCard key={index} layover={layover} />
          ))}
        </section>
      )}
    </div>
  );
}
