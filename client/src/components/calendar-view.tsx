import { greenSlipGap, splitPlan } from './calendar-plan';
import { calendarOrigin, lineItemTimes, lineItemTitle } from '@/lib/line-calendar';
import { parseAircraftCode } from '@shared/aircraft';
import { decimalHoursToMinutes, formatDuration } from '@shared/durations';
import { calendarSummary } from './calendar-summary';
import { findBidCategoryParameters } from '@shared/bid-package-parameters';
import { monthIndex } from '@shared/months';
import React, { useState } from 'react';
import {
  format,
  startOfMonth,
  endOfMonth,
  eachDayOfInterval,
  isSameMonth,
  isSameDay,
  addMonths,
  subMonths,
  startOfWeek,
  endOfWeek,
  differenceInDays,
  isBefore,
  isAfter,
  startOfDay,
} from 'date-fns';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import {
  ChevronLeft,
  ChevronRight,
  Trash2,
  AlertTriangle,
  CalendarPlus,
} from 'lucide-react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { toast } from '@/hooks/use-toast';
import { PairingModal } from './pairing-modal';
import { AddCalendarEventDialog } from './add-calendar-event-dialog';
import { api } from '@/lib/api';
import { CALENDAR_KIND_LABELS } from '@/lib/line-calendar';
import { CALENDAR_KIND_STYLES } from '@/lib/calendar-kinds';
import type { CalendarEntryKind } from '@shared/schema';
import { bandOf, type Band, type PackageBands } from '@shared/package-bands';
import { BAND_LABEL, BAND_PILL } from '@/lib/band-style';

type CalendarEvent = {
  id: number;
  userId: number;
  /** Null for training, reserve, vacation and manual entries. */
  pairingId: number | null;
  kind?: CalendarEntryKind;
  title?: string | null;
  creditHours?: string | null;
  startDate: string;
  endDate: string;
  notes?: string;
  createdAt?: string;
  pairing: {
    id: number;
    bidPackageId?: number;
    pairingNumber: string;
    route: string;
    creditHours: string;
    blockHours: string;
    tafb: string;
    checkInTime?: string;
    pairingDays?: number; // Added for calculating working days
    layovers?: Array<{ city?: string; hotel?: string; duration?: string }> | null;
    flightSegments?: Array<{
      date?: string; // day letter A/B/C/D...
      blockTime?: string;
      isDeadhead?: boolean;
      flightNumber?: string;
      departure?: string;
      departureTime?: string;
      arrival?: string;
      arrivalTime?: string;
    }> | null;
  } | null;
};

/** Credit of an entry: the trip's, or an activity's own (training pays). */
const entryCredit = (event: CalendarEvent) =>
  parseFloat(
    String(event.pairing ? event.pairing.creditHours : (event.creditHours ?? 0))
  ) || 0;

const RATIO_BAND_LABEL: Record<Band, string> = {
  high: 'Best quarter',
  mid: 'Middle',
  low: 'Bottom quarter',
};
const RATIO_BAND_DOT: Record<Band, string> = {
  high: 'bg-green-500',
  mid: 'bg-muted-foreground',
  low: 'bg-red-500',
};

type CalendarViewProps = {
  userId: number;
  bidPackageId?: number;
  /** Package-wide best/bottom quarter by C/B, as coloured in the trip table. */
  creditBlockBands?: PackageBands | null;
};

export function CalendarView({
  userId,
  bidPackageId,
  creditBlockBands,
}: CalendarViewProps) {
  // Get user profile from localStorage for ALV matching
  const [userProfile, setUserProfile] = useState<{
    base?: string;
    aircraft?: string;
    position?: string;
  }>({});

  React.useEffect(() => {
    try {
      const base = localStorage.getItem('base') || undefined;
      const aircraft = localStorage.getItem('aircraft') || undefined;
      const position = localStorage.getItem('position') || undefined;
      setUserProfile({ base, aircraft, position });
    } catch (error) {
      console.error('Error loading user profile:', error);
    }
  }, []);

  // Get latest bid package info for dynamic date initialization
  const { data: bidPackages = [] } = useQuery({
    queryKey: ['bidPackages'],
    queryFn: async () => {
      const response = await fetch('/api/bid-packages');
      if (!response.ok) {
        throw new Error('Failed to fetch bid packages');
      }
      return response.json();
    },
    staleTime: 15 * 60 * 1000,
  });

  const selectedPackage = React.useMemo(() => {
    if (!bidPackages || bidPackages.length === 0) {
      return null;
    }
    const packagesArray = (bidPackages as any[]).slice();
    if (bidPackageId) return packagesArray.find(pkg => pkg.id === bidPackageId);
    packagesArray.sort(
      (a, b) =>
        new Date(b.uploadedAt).getTime() - new Date(a.uploadedAt).getTime()
    );
    const mostRecentCompleted = packagesArray.find(
      (pkg: any) => pkg.status === 'completed'
    );
    return mostRecentCompleted || packagesArray[0];
  }, [bidPackages, bidPackageId]);

  const [currentDate, setCurrentDate] = useState(() => new Date());
  const selectedMonth = monthIndex(selectedPackage?.month);
  const selectedYear = Number(selectedPackage?.year);
  React.useEffect(() => {
    if (selectedMonth && selectedYear) setCurrentDate(new Date(selectedYear, selectedMonth - 1, 1));
  }, [selectedMonth, selectedYear]);
  const latestBidPackage = selectedMonth === currentDate.getMonth() + 1 &&
    selectedYear === currentDate.getFullYear() ? selectedPackage : null;

  const categoryAlv = findBidCategoryParameters(latestBidPackage?.alvTable,
    userProfile.base, userProfile.aircraft, userProfile.position)?.alvHours;
  const userALV = Number(categoryAlv ?? latestBidPackage?.alvHours);
  const hasAlv = Number.isFinite(userALV) && userALV > 5;

  const [openPairingId, setOpenPairingId] = useState<number | null>(null);
  const queryClient = useQueryClient();

  const monthStart = startOfMonth(currentDate);
  const monthEnd = endOfMonth(currentDate);

  // Prefer the bid period dates from the PDF when present (e.g. May 2 → June 1
  // for a "May" Delta bid package). Falling back to the calendar month keeps
  // older packages (uploaded before the schema change) working unchanged.
  // The bid_period_start/end columns have stored both ISO ('YYYY-MM-DD') and
  // human-readable ('January 31, 2026') strings depending on when the
  // package was parsed, so this needs to handle both instead of assuming ISO
  // and silently producing an Invalid Date for the other format.
  const parseLocalDate = (raw: string): Date | null => {
    const isoMatch = raw.match(/^(\d{4})-(\d{2})-(\d{2})/);
    if (isoMatch) {
      // Parse as local date components (not `new Date(iso)`) to avoid the
      // UTC-midnight interpretation shifting the date by a day depending on
      // the browser's timezone.
      const [, y, m, d] = isoMatch;
      return new Date(Number(y), Number(m) - 1, Number(d));
    }
    const parsed = new Date(raw);
    return isNaN(parsed.getTime()) ? null : parsed;
  };
  const bidStart = latestBidPackage?.bidPeriodStart
    ? parseLocalDate(latestBidPackage.bidPeriodStart as string)
    : null;
  const bidEnd = latestBidPackage?.bidPeriodEnd
    ? parseLocalDate(latestBidPackage.bidPeriodEnd as string)
    : null;
  const viewStart = bidStart ?? monthStart;
  const viewEnd = bidEnd ?? monthEnd;

  const calendarStart = startOfWeek(viewStart, { weekStartsOn: 0 }); // Sunday
  const calendarEnd = endOfWeek(viewEnd, { weekStartsOn: 0 });
  const calendarDays = eachDayOfInterval({
    start: calendarStart,
    end: calendarEnd,
  });

  const isInBidPeriod = (day: Date) => {
    if (!bidStart || !bidEnd) {
      return isSameMonth(day, currentDate);
    }
    const d = startOfDay(day).getTime();
    return d >= startOfDay(bidStart).getTime() && d <= startOfDay(bidEnd).getTime();
  };

  // Fetch calendar events for current month - using a wider range to catch carryover pairings
  const { data: allEvents = [], isLoading } = useQuery<CalendarEvent[]>({
    queryKey: [
      'calendar',
      userId,
      currentDate.getMonth() + 1,
      currentDate.getFullYear(),
      calendarStart.getTime(), calendarEnd.getTime(),
    ],
    queryFn: async () => {
      // Get events for a wider range to ensure we catch all carryover pairings
      const startOfCalendarView = calendarStart;
      const endOfCalendarView = calendarEnd;
      console.log('Fetching calendar events for date range:', {
        start: startOfCalendarView.toISOString(),
        end: endOfCalendarView.toISOString(),
        month: currentDate.getMonth() + 1,
        year: currentDate.getFullYear(),
      });

      const response = await fetch(
        `/api/users/${userId}/calendar?startDate=${startOfCalendarView.toISOString()}&endDate=${endOfCalendarView.toISOString()}`
      );
      if (!response.ok) {
        throw new Error('Failed to fetch calendar events');
      }
      const result = await response.json();
      console.log('Calendar events fetched:', result);
      return result;
    },
    staleTime: 0, // Always fetch fresh data
    refetchOnMount: true,
  });

  const [reportOnly, setReportOnly] = useState(false);
  const seniority = Number(localStorage.getItem('seniorityNumber'));
  const {baseType: aircraft, position: seat} = parseAircraftCode(userProfile.aircraft ?? '');
  const category = {
    base: userProfile.base ?? '', aircraft, position: userProfile.position || seat || '',
    seniority, month: format(currentDate, 'MMM').toUpperCase(), year: currentDate.getFullYear(),
  };
  const {data: line} = useQuery({
    queryKey: ['wide-calendar-line', userId, category],
    queryFn: () => api.getWideLine(category),
    enabled: !!(category.base && aircraft && category.position && seniority),
    retry: false,
  });
  const origins = new Map(allEvents.map(event => [event.id, calendarOrigin(event, line)]));
  const filtered = reportOnly && !!line;
  // Reconstruct the original award even if an entry was removed from the plan.
  const awarded: CalendarEvent[] = line?.items.map((item, index) => {
    const { start, end } = lineItemTimes(item, line);
    const saved = allEvents.find(event =>
      calendarOrigin(event, { ...line, items: [item] }).inReport);
    return {
      id: -(index + 1), userId, kind: item.kind, title: lineItemTitle(item),
      pairingId: item.pairingId, pairing: saved?.pairing ?? null,
      startDate: start.toISOString(), endDate: end.toISOString(),
      creditHours: item.creditHours?.toString(), createdAt: saved?.createdAt,
    };
  }) ?? [];
  const planKey = 'pbs:excluded:' + userId + ':' + format(viewStart, 'yyyy-MM-dd') + ':' + format(viewEnd, 'yyyy-MM-dd');
  const [plans, setPlans] = useState<Record<string, number[]>>({});
  const excluded = React.useMemo<number[]>(() => {
    if (plans[planKey]) return plans[planKey];
    try {
      const saved = JSON.parse(localStorage.getItem(planKey) ?? '[]');
      return Array.isArray(saved) ? saved.filter(Number.isInteger) : [];
    } catch { return []; }
  }, [plans, planKey]);
  const updatePlan = (ids: number[]) => {
    setPlans(prev => ({ ...prev, [planKey]: ids }));
    try { localStorage.setItem(planKey, JSON.stringify(ids)); }
    catch { toast({ title: 'Plan changes will last only for this session' }); }
  };
  const { included, parked } = splitPlan(allEvents, excluded);
  const planTrips = allEvents.filter(event => (event.pairing || event.kind === 'pairing') &&
    startOfDay(new Date(event.startDate)) <= viewEnd && new Date(event.endDate) >= viewStart);
  const events = filtered ? awarded : included;

  // Fetch bid package stats for the active bid package
  const { data: bidPackageStats } = useQuery({
    queryKey: ['bid-package-stats', bidPackageId || null],
    queryFn: async () => {
      if (!bidPackageId) {
        return null;
      }
      const response = await fetch(`/api/bid-packages/${bidPackageId}/stats`);
      if (!response.ok) {
        return null;
      }
      return response.json();
    },
    enabled: !!bidPackageId,
    staleTime: 5 * 60 * 1000,
  });

  // Remove from calendar mutation
  const removeFromCalendarMutation = useMutation({
    // Removes just this entry: a trip may be on the calendar on other dates,
    // and training/reserve/vacation entries have no pairing at all.
    mutationFn: async ({
      userId,
      eventId,
    }: {
      userId: number;
      eventId: number;
    }) => api.removeCalendarEntry(userId, eventId),
    onSuccess: () => {
      // Invalidate both the calendar view query and the dashboard calendar query
      queryClient.invalidateQueries({
        queryKey: [
          'calendar',
          userId,
          currentDate.getMonth() + 1,
          currentDate.getFullYear(),
        ],
      });
      // Also invalidate the dashboard's calendar events query to recalculate conflicts
      queryClient.invalidateQueries({ queryKey: ['calendarEvents', userId] });
      toast({ title: 'Removed from calendar' });
    },
    onError: () => {
      toast({
        title: 'Error',
        description: 'Failed to remove the calendar entry',
        variant: 'destructive',
      });
    },
  });

  // Pilot's home base (filters out LGA/JFK/EWR etc. from the displayed route).
  const homeBase = (userProfile.base || '').toUpperCase();

  // Build the label shown on a calendar pairing bar. Prefer the actual
  // layovers list when present (e.g. "BOS · ATL" for a 3-day trip with two
  // overnights). Fall back to scanning the route string when layovers are
  // missing (older rows or 1-day turns with no overnight).
  const getPairingLabel = (
    pairing: NonNullable<CalendarEvent['pairing']>
  ): string => {
    const layoverCities = (pairing.layovers ?? [])
      .map(l => (l?.city || '').toUpperCase())
      .filter(c => c && c !== homeBase);
    if (layoverCities.length > 0) {
      return Array.from(new Set(layoverCities)).join(' · ');
    }
    // Fallback: 1-day turn, or layovers field empty. Pick non-base airports
    // from the route string. Use the pilot's actual base when set; otherwise
    // fall back to the original NYC-area filter so legacy data still works.
    const baseFilter = new Set(
      homeBase ? [homeBase] : ['JFK', 'LGA', 'EWR', 'NYC']
    );
    const airports = (pairing.route || '')
      .split('-')
      .map(a => a.trim().toUpperCase())
      .filter(a => a && !baseFilter.has(a));
    return airports.length > 0 ? Array.from(new Set(airports)).join(' · ') : '';
  };

  // Check for FAA crew rest violations
  const checkCrewRestViolations = (
    events: CalendarEvent[]
  ): CalendarEvent[] => {
    // Copy before sorting: `events` is the React Query cache array, and
    // sorting it in place silently reorders cached data for every consumer.
    const sortedEvents = [...events].sort(
      (a, b) =>
        new Date(a.startDate).getTime() - new Date(b.startDate).getTime()
    );

    const violatingEvents: CalendarEvent[] = [];

    for (let i = 0; i < sortedEvents.length - 1; i++) {
      const currentEnd = new Date(sortedEvents[i].endDate);
      const nextStart = new Date(sortedEvents[i + 1].startDate);

      // Calculate hours between trips
      const hoursBetween =
        (nextStart.getTime() - currentEnd.getTime()) / (1000 * 60 * 60);

      // FAA requires minimum 10 hours rest between duty periods
      if (hoursBetween < 10) {
        violatingEvents.push(sortedEvents[i], sortedEvents[i + 1]);
      }
    }

    return violatingEvents;
  };

  const crewRestViolations = checkCrewRestViolations(events);

  const getEventSpan = (
    event: CalendarEvent,
    startDay: Date
  ): { span: number; isStart: boolean; dayOffset: number } => {
    const eventStart = new Date(event.startDate);
    const eventEnd = new Date(event.endDate);
    const weekStart = startOfWeek(startDay, { weekStartsOn: 0 });
    const weekEnd = endOfWeek(startDay, { weekStartsOn: 0 });

    const displayStart = isBefore(eventStart, weekStart)
      ? weekStart
      : eventStart;
    const displayEnd = isAfter(eventEnd, weekEnd) ? weekEnd : eventEnd;

    // Normalize to start-of-day to calculate calendar days, not hours
    // This fixes pairings with duty times that don't span full days
    const normalizedStart = startOfDay(displayStart);
    const normalizedEnd = startOfDay(displayEnd);
    const span = differenceInDays(normalizedEnd, normalizedStart) + 1;

    const isStart =
      isSameDay(eventStart, displayStart) || isSameDay(eventStart, startDay);

    // Trip-day index (0-based) of the first visible day in this week segment.
    // 0 when the trip starts this week; >0 when it carried over from a prior week.
    const dayOffset = differenceInDays(
      startOfDay(displayStart),
      startOfDay(eventStart)
    );

    return { span, isStart, dayOffset };
  };

  const getEventsForWeek = (weekStartDay: Date): CalendarEvent[] => {
    const weekEndDay = endOfWeek(weekStartDay, { weekStartsOn: 0 });
    return events.filter(event => {
      const eventStart = new Date(event.startDate);
      const eventEnd = new Date(event.endDate);
      return !(
        isAfter(eventStart, weekEndDay) || isBefore(eventEnd, weekStartDay)
      );
    });
  };

  const handleRemoveFromCalendar = (eventId: number) => {
    removeFromCalendarMutation.mutate({ userId, eventId });
  };

  const navigateMonth = (direction: 'prev' | 'next') => {
    setCurrentDate(prev =>
      direction === 'next' ? addMonths(prev, 1) : subMonths(prev, 1)
    );
  };

  const summarize = (items: CalendarEvent[]) =>
    calendarSummary(items, viewStart, viewEnd, id => {
      const pkg = id ? bidPackages.find((p: any) => p.id === id) : latestBidPackage;
      return findBidCategoryParameters(pkg?.alvTable, userProfile.base,
        userProfile.aircraft, userProfile.position)?.carryOutCreditAllocations ?? [];
    });
  const proposed = summarize(included);
  const gap = greenSlipGap(userALV, proposed.totalCreditHours, proposed.partialCredit || isLoading);
  const summary = filtered ? summarize(awarded) : proposed;
  const { entries, pairings, totalBlockHours, bidPeriodDays } = summary;
  const totalDaysOff = filtered ? line.daysOff ?? summary.totalDaysOff : summary.totalDaysOff;
  const totalWorkingDays = bidPeriodDays - totalDaysOff;
  const totalCreditHours = filtered ? line.totalCreditHours ?? summary.totalCreditHours : summary.totalCreditHours;
  const partialCredit = filtered && typeof line.totalCreditHours === 'number' ? false : summary.partialCredit;
  const partialBlock = summary.partialBlock || events.some(e => e.kind === 'pairing' && !e.pairing);
  const clockHours = (hours: number) => formatDuration(decimalHoursToMinutes(hours), ':');
  const ratio = !partialCredit && !partialBlock && totalBlockHours > 0
    ? totalCreditHours / totalBlockHours : 0;

  // Use actual bid package statistics for efficiency scoring
  const hasStats =
    !!latestBidPackage && ratio > 0 && !!bidPackageStats && (bidPackageStats.totalPairings || 0) > 0;
  const minRatio = hasStats ? bidPackageStats.creditBlockRatios.min : undefined;
  const maxRatio = hasStats ? bidPackageStats.creditBlockRatios.max : undefined;
  const avgRatio = hasStats
    ? bidPackageStats.creditBlockRatios.average
    : undefined;

  // Rate the line's C/B the same way the trip table colours trips: the
  // package's best quarter, bottom quarter or middle (not fixed cutoffs,
  // which don't fit every base, fleet and month).
  const ratioBand = latestBidPackage && ratio > 0 ? bandOf(ratio, creditBlockBands) : null;
  const ratioLabel = ratioBand ? RATIO_BAND_LABEL[ratioBand] : 'Not rated';
  const ratioDotColor = ratioBand
    ? RATIO_BAND_DOT[ratioBand]
    : 'bg-muted-foreground';

  // Calculate weeks for the calendar
  const weeks = [];
  for (let i = 0; i < calendarDays.length; i += 7) {
    weeks.push(calendarDays.slice(i, i + 7));
  }

  return (
    <div className="space-y-4">
      {/* Teaching empty state — a blank grid gives new users no clue that
          the calendar fills from "Add to calendar" on pairings. */}
      {!isLoading && !filtered && !parked.length && entries === 0 && (
        <Card>
          <CardContent className="flex items-start gap-3 p-4 text-sm">
            <CalendarPlus className="mt-0.5 h-5 w-5 shrink-0 text-primary" />
            <div>
              <p className="font-medium">Preview your month here</p>
              <p className="text-muted-foreground">
                Star pairings you like, then use “Add to calendar” from the
                pairing table or Favorites — total credit, days off, and
                crew-rest conflicts appear automatically as you lay out the
                month.
              </p>
            </div>
          </CardContent>
        </Card>
      )}
      {/* Navigation Header */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 sm:gap-4">
          <Button
            variant="outline"
            size="sm"
            onClick={() => navigateMonth('prev')}
            aria-label="Previous month"
          >
            <ChevronLeft className="h-4 w-4" />
          </Button>
          <div className="min-w-0 text-center sm:min-w-[200px]">
            <h2 className="text-2xl font-bold">
              {format(currentDate, 'MMMM yyyy')}
            </h2>
            <p className="text-sm text-muted-foreground">
              {bidPackageId && latestBidPackage
                ? `Bid Package: ${latestBidPackage.month} ${latestBidPackage.year}`
                : 'Calendar View'}
            </p>
          </div>
          <Button
            variant="outline"
            size="sm"
            onClick={() => navigateMonth('next')}
            aria-label="Next month"
          >
            <ChevronRight className="h-4 w-4" />
          </Button>
        </div>
        {!filtered && <AddCalendarEventDialog
          userId={userId}
          defaultDate={currentDate}
          onAdded={() => {
            queryClient.invalidateQueries({ queryKey: ['calendar'] });
            queryClient.invalidateQueries({ queryKey: ['calendarEvents'] });
          }}
        />}
        {crewRestViolations.length > 0 && (
          <div className="flex items-center gap-2 text-red-600 bg-red-50 px-3 py-2 rounded">
            <AlertTriangle className="h-4 w-4" />
            <span className="text-sm font-medium">
              {crewRestViolations.length} FAA Rest Violations
            </span>
          </div>
        )}
      </div>

      <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border bg-card p-3 text-sm">
        <div>
          <div className="flex flex-wrap gap-x-5 font-semibold tabular-nums">
            <span>{typeof line?.totalCreditHours === 'number'
              ? 'Awarded ' + clockHours(line.totalCreditHours) : 'Awarded —'}</span>
            <span>Proposed {proposed.partialCredit ? 'subtotal ' : ''}{isLoading ? '…' : clockHours(proposed.totalCreditHours)}</span>
            {typeof line?.totalCreditHours === 'number' && !proposed.partialCredit && !isLoading && (
              <span className="text-muted-foreground">
                {proposed.totalCreditHours >= line.totalCreditHours ? '+' : '−'}
                {clockHours(Math.abs(proposed.totalCreditHours - line.totalCreditHours))} credit
              </span>
            )}
          </div>
          <div className="text-xs text-muted-foreground">
            {line ? 'Wide Report #' + line.seniority + (filtered
              ? ' · Original award, read only' : ' · Proposed counts included entries. Dashed trips are outside the award.')
              : 'No matching Wide Report loaded. Proposed counts included entries.'}
          </div>
        </div>
        <div role="group" aria-label="Calendar and totals" className="flex gap-1">
          <Button size="sm" variant={filtered ? 'default' : 'outline'} aria-pressed={filtered} disabled={!line} onClick={() => setReportOnly(true)}>Awarded</Button>
          <Button size="sm" variant={!filtered ? 'default' : 'outline'} aria-pressed={!filtered} onClick={() => setReportOnly(false)}>Proposed</Button>
        </div>
      </div>
      {!filtered && (
        <section className="rounded-lg border bg-card p-3 text-sm space-y-2">
          <div className="flex flex-wrap justify-between gap-2 font-semibold tabular-nums" aria-live="polite">
            <span>Green slip trigger {gap && formatDuration(gap.trigger, ':')}</span>
            <span className="text-primary">
              {!gap ? 'ALV unavailable' : gap.remaining === null
                ? (isLoading ? 'Loading credit…' : 'Incomplete credit · gap unknown')
                : gap.remaining > 0 ? formatDuration(gap.remaining, ':') + ' more credit needed'
                : gap.remaining === 0 ? 'At trigger' : formatDuration(-gap.remaining, ':') + ' above trigger'}
            </span>
          </div>
          <p className="text-xs text-muted-foreground">
            Regular line estimate · {hasAlv && (categoryAlv ? 'Category' : 'Package') + ' ALV ' + clockHours(userALV) + ' · '}
            ALV minus 5:00, capped at 72:00. Includes entered vacation and training credit. No bank draw assumed.
          </p>
          {planTrips.length > 0 && (
            <details className="border-t pt-2">
              <summary className="cursor-pointer font-medium">Try a drop · {parked.length} excluded</summary>
              <p className="my-2 text-xs text-muted-foreground">
                Changes only this proposed calendar on this device. Excluding a trip removes its credit. Add any replacement credit separately.
              </p>
              {planTrips.map(event => {
                const off = excluded.includes(event.id);
                const trip = summarize([event]);
                return (
                  <div key={event.id} className="flex items-center justify-between gap-2 border-t py-2 tabular-nums">
                    <span className={off ? 'text-muted-foreground' : ''}>
                      {event.pairing?.pairingNumber ?? event.title} · {format(new Date(event.startDate), 'MMM d')}
                      {!isSameDay(new Date(event.startDate), new Date(event.endDate)) && ' – ' + format(new Date(event.endDate), 'MMM d')}
                      {' · '}{trip.partialCredit ? 'Split unknown' : clockHours(trip.totalCreditHours)}
                    </span>
                    <Button size="sm" variant={off ? 'default' : 'outline'}
                      onClick={() => updatePlan(off ? excluded.filter(id => id !== event.id) : [...excluded, event.id])}>
                      {off ? 'Restore' : 'Exclude'}
                    </Button>
                  </div>
                );
              })}
            </details>
          )}
        </section>
      )}
      {isLoading ? (
        <div className="flex justify-center p-8">
          <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-blue-600" />
        </div>
      ) : (
        <div className="bg-card border rounded-lg overflow-hidden">
          {/* Day headers */}
          <div className="grid grid-cols-7 bg-muted border-b">
            {['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].map(day => (
              <div
                key={day}
                className="p-3 text-center font-semibold text-secondary-foreground border-r last:border-r-0"
              >
                {day}
              </div>
            ))}
          </div>

          {/* Calendar weeks */}
          {weeks.map((week, weekIndex) => {
            const weekEvents = getEventsForWeek(week[0]);

            return (
              <div
                key={weekIndex}
                className="relative border-b last:border-b-0"
              >
                {/* Day numbers and basic layout */}
                <div className="grid grid-cols-7 min-h-[120px]">
                  {week.map((day, _dayIndex) => {
                    const inBidPeriod = isInBidPeriod(day);
                    const isToday = isSameDay(day, new Date());

                    return (
                      <div
                        key={day.toISOString()}
                        className={`p-2 border-r  last:border-r-0 relative ${
                          !inBidPeriod
                            ? 'bg-muted text-muted-foreground dark:text-muted-foreground'
                            : 'bg-card'
                        }`}
                      >
                        <div
                          className={`text-lg font-semibold ${
                            isToday
                              ? 'bg-blue-600 text-white rounded-full w-8 h-8 flex items-center justify-center'
                              : inBidPeriod
                                ? 'text-foreground'
                                : 'text-muted-foreground dark:text-muted-foreground'
                          }`}
                        >
                          {format(day, 'd')}
                        </div>
                      </div>
                    );
                  })}
                </div>

                {/* Pairing bars overlay */}
                <div className="absolute inset-0 pointer-events-none">
                  {weekEvents
                    .map((event, eventIndex) => {
                      const eventStart = new Date(event.startDate);

                      // Find which day in the week this event starts
                      let startDayIndex = -1;
                      for (let i = 0; i < week.length; i++) {
                        if (
                          isSameDay(week[i], eventStart) ||
                          (isBefore(eventStart, week[i]) && i === 0)
                        ) {
                          startDayIndex = i;
                          break;
                        }
                      }

                      if (startDayIndex === -1) {
                        return null;
                      }

                      const { span, dayOffset } = getEventSpan(
                        event,
                        week[startDayIndex]
                      );
                      const isViolation = crewRestViolations.some(
                        v => v.id === event.id
                      );

                      const topOffset = 40 + eventIndex * 30; // Stack events vertically
                      const leftOffset = startDayIndex * (100 / 7) + 0.5; // Percentage based positioning
                      const width = span * (100 / 7) - 1; // Span across days

                      // Per-day label = the city the pilot ends up in that
                      // day. Group flight segments by day letter (A/B/C/D)
                      // and take each day's last arrival.
                      //
                      // Edge case: a long layover (>24h) means one calendar
                      // day has no flights — segments may be A, C, D with
                      // B missing. Walk every letter from first to last
                      // present and carry the previous endpoint forward
                      // when a day has no flights (still in same city).
                      const segments = event.pairing?.flightSegments ?? [];
                      const grouped = segments.reduce<Record<string, typeof segments>>(
                        (acc, seg) => {
                          const d = (seg?.date || 'A').toUpperCase();
                          (acc[d] ||= []).push(seg);
                          return acc;
                        },
                        {}
                      );
                      const dayOrder = 'ABCDEFGHIJKLMN'.split('');
                      const presentLetters = dayOrder.filter(d => grouped[d]);
                      const firstIdx = presentLetters.length
                        ? dayOrder.indexOf(presentLetters[0])
                        : -1;
                      const lastIdx = presentLetters.length
                        ? dayOrder.indexOf(
                            presentLetters[presentLetters.length - 1]
                          )
                        : -1;
                      const dayEndpoints: string[] = [];
                      let carry = '';
                      for (let idx = firstIdx; idx >= 0 && idx <= lastIdx; idx++) {
                        const letter = dayOrder[idx];
                        if (grouped[letter]) {
                          const last = grouped[letter][grouped[letter].length - 1];
                          carry = (last?.arrival || carry).toUpperCase();
                        }
                        dayEndpoints.push(carry);
                      }

                      // Fallback for older rows without flightSegments: use
                      // the last 3-letter airport code from the route string.
                      const routeAirports =
                        (event.pairing?.route || '').match(/\b[A-Z]{3}\b/g) ?? [];
                      const finalDestination =
                        routeAirports[routeAirports.length - 1] || '';
                      const tripDays = event.pairing?.pairingDays ?? span;
                      const kind: CalendarEntryKind = event.pairing
                        ? 'pairing'
                        : (event.kind ?? 'other');
                      const label = event.pairing
                        ? event.pairing.pairingNumber
                        : event.title || CALENDAR_KIND_LABELS[kind];

                      const source = filtered ? {inReport:true, label:'Wide Report', origin:null} : origins.get(event.id)!;
                      const extra = !source.inReport && (line || source.origin === 'Manual');
                      const added = event.createdAt ? format(new Date(event.createdAt), 'MMM d, yyyy h:mm a') : '';
                      const detail = [label, source.label, line && (source.inReport ? 'On report' : 'Off report'), added && 'Added ' + added].filter(Boolean).join(' · ');
                      const dayLabels = Array.from({ length: span }, (_, i) => {
                        const tripDayIdx = dayOffset + i;
                        const fromSegments = dayEndpoints[tripDayIdx];
                        if (fromSegments) {
                          return fromSegments;
                        }
                        if (tripDayIdx >= tripDays - 1) {
                          return finalDestination;
                        }
                        return '';
                      });

                      return (
                        <div
                          key={event.id}
                          title={detail}
                          aria-label={detail}
                          className={`absolute pointer-events-auto group ${
                            event.pairingId ? 'cursor-pointer' : ''
                          } ${
                            isViolation
                              ? 'bg-red-500'
                              : extra ? 'bg-slate-700' : CALENDAR_KIND_STYLES[kind].bar
                          }`}
                          style={{
                            left: `${leftOffset}%`,
                            width: `${width}%`,
                            top: `${topOffset}px`,
                            height: '24px',
                            outline: extra ? '2px dashed #fbbf24' : undefined,
                            outlineOffset: '-2px',
                          }}
                          onClick={() =>
                            event.pairingId && setOpenPairingId(event.pairingId)
                          }
                        >
                          {/* Pairing number floats at the top-left so it doesn't
                              steal space from the day-aligned layover segments. */}
                          <span className="absolute top-0 left-1 text-[10px] font-bold leading-none text-white">
                            {event.pairing ? label : ''} {source.origin === 'Manual' ? 'Manual' : extra ? 'Extra' : source.inReport ? 'Wide' : '?'}
                          </span>

                          {/* Trips: one segment per visible day showing that
                              day's overnight city. Other entries: their title. */}
                          <div className="flex h-full text-white text-xs">
                            {event.pairing ? (
                              dayLabels.map((dayLabel, i) => (
                                <div
                                  key={i}
                                  className="flex-1 flex items-center justify-center px-1 truncate border-r border-blue-400/40 last:border-r-0"
                                >
                                  {dayLabel}
                                </div>
                              ))
                            ) : (
                              <div className="flex flex-1 items-center justify-center truncate px-5 font-medium">
                                {label}
                              </div>
                            )}
                          </div>

                          {!filtered && <Button
                            variant="ghost"
                            size="sm"
                            aria-label="Remove from calendar"
                            className="absolute top-0 right-0 h-5 w-5 p-0 hover:bg-red-100"
                            onClick={e => {
                              e.stopPropagation();
                              handleRemoveFromCalendar(event.id);
                            }}
                            disabled={removeFromCalendarMutation.isPending}
                          >
                            <Trash2 className="h-3 w-3 text-white" />
                          </Button>}

                          {/* Tooltip on hover */}
                          <div className="absolute bottom-full left-0 mb-2 px-2 py-1 bg-popover text-popover-foreground text-xs rounded opacity-0 group-hover:opacity-100 transition-opacity whitespace-nowrap z-10">
                            {event.pairing ? '' : `${CALENDAR_KIND_LABELS[kind]} `}
                            {label}
                            {entryCredit(event) > 0 &&
                              `: ${entryCredit(event)} credit hrs`}
                            <div>{source.label}{added && ' · Added ' + added}</div>
                            {isViolation && (
                              <div className="text-red-300">
                                ⚠️ FAA Rest Violation
                              </div>
                            )}
                          </div>
                        </div>
                      );
                    })
                    .filter(Boolean)}
                </div>
              </div>
            );
          })}
        </div>
      )}

      {entries > 0 && (
        <Card className="mt-6">
          <CardHeader>
            <div className="flex items-center justify-between">
              <CardTitle className="text-xl font-semibold text-foreground">
                {filtered ? 'Awarded · Wide Report' : 'Proposed · Included entries'}
              </CardTitle>
              <span className="text-sm text-muted-foreground">
                {format(viewStart, 'MMM d, yyyy')} – {format(viewEnd, 'MMM d, yyyy')}
              </span>
            </div>
          </CardHeader>
          <CardContent className="p-6">
            {(partialCredit || partialBlock) && (
              <p className="mb-4 text-sm text-muted-foreground">
                {partialCredit && partialBlock ? 'Credit and block subtotals exclude' : partialCredit ? 'Credit subtotal excludes' : 'Block subtotal excludes'} entries with missing hours or an unverified split across periods.
              </p>
            )}
            <div className="grid grid-cols-1 md:grid-cols-3 gap-6 mb-6">
              {/* Total Pairings */}
              <div className="space-y-3">
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-2">
                    <div className="w-8 h-8 bg-blue-100 rounded-lg flex items-center justify-center">
                      📋
                    </div>
                    <div>
                      <div className="text-sm text-muted-foreground">
                        Total Pairings
                      </div>
                      <div className="text-xs text-muted-foreground">In period</div>
                    </div>
                  </div>
                  <div className="text-right">
                    <div className="text-2xl font-bold text-foreground">
                      {pairings}
                    </div>
                  </div>
                </div>
              </div>

              {/* Credit Hours */}
              <div className="space-y-3">
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-2">
                    <div className="w-8 h-8 bg-green-100 rounded-lg flex items-center justify-center">
                      ⏱️
                    </div>
                    <div>
                      <div className="text-sm text-muted-foreground">{partialCredit ? 'Credit subtotal' : 'Credit Hours'}</div>
                      {hasAlv && !partialCredit && <div className="text-xs text-muted-foreground">ALV: {clockHours(userALV)}</div>}
                    </div>
                  </div>
                  <div className="text-right">
                    <div className="text-2xl font-bold text-foreground">
                      {formatDuration(decimalHoursToMinutes(totalCreditHours), ':')}
                    </div>
                    {hasAlv && !partialCredit && <div className={`text-xs px-2 py-1 rounded-full ${
                      totalCreditHours >= userALV
                        ? 'text-green-600 bg-green-100'
                        : 'text-orange-600 bg-orange-100'
                    }`}>
                      {totalCreditHours >= userALV ? '+' : ''}{(totalCreditHours - userALV).toFixed(1)}h
                    </div>}
                  </div>
                </div>
                {hasAlv && !partialCredit && <div className="space-y-1">
                  <div className="flex justify-between text-xs text-muted-foreground">
                    <span>Progress</span>
                    <span>{clockHours(totalCreditHours)} / {clockHours(userALV)}</span>
                  </div>
                  <div className="w-full bg-muted rounded-full h-2">
                    <div
                      className="bg-green-500 h-2 rounded-full transition-all duration-300"
                      style={{
                        width: `${Math.min((totalCreditHours / userALV) * 100, 100)}%`,
                      }}
                    ></div>
                  </div>
                </div>}
              </div>

              {/* Block Hours */}
              <div className="space-y-3">
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-2">
                    <div className="w-8 h-8 bg-orange-100 rounded-lg flex items-center justify-center">
                      🛫
                    </div>
                    <div>
                      <div className="text-sm text-muted-foreground">{partialBlock ? 'Block subtotal' : 'Block Hours'}</div>
                      <div className="text-xs text-muted-foreground">Flight time</div>
                    </div>
                  </div>
                  <div className="text-right">
                    <div className="text-2xl font-bold text-foreground">
                      {formatDuration(decimalHoursToMinutes(totalBlockHours), ':')}
                    </div>
                  </div>
                </div>
              </div>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-3 gap-6">
              {/* Days Working */}
              <div className="space-y-3">
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-2">
                    <div className="w-8 h-8 bg-purple-100 rounded-lg flex items-center justify-center">
                      📅
                    </div>
                    <div>
                      <div className="text-sm text-muted-foreground">Days Working</div>
                    </div>
                  </div>
                  <div className="text-right">
                    <div className="text-2xl font-bold text-foreground">
                      {totalWorkingDays}
                    </div>
                  </div>
                </div>
                <div className="space-y-1">
                  <div className="flex justify-between text-xs text-muted-foreground">
                    <span>Progress</span>
                    <span>{totalWorkingDays}/{bidPeriodDays}</span>
                  </div>
                  <div className="w-full bg-muted rounded-full h-2">
                    <div
                      className="bg-purple-500 h-2 rounded-full transition-all duration-300"
                      style={{
                        width: `${Math.min((totalWorkingDays / bidPeriodDays) * 100, 100)}%`,
                      }}
                    ></div>
                  </div>
                </div>
              </div>

              {/* Days Off */}
              <div className="space-y-3">
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-2">
                    <div className="w-8 h-8 bg-emerald-100 rounded-lg flex items-center justify-center">
                      🏖️
                    </div>
                    <div>
                      <div className="text-sm text-muted-foreground">Days Off</div>
                    </div>
                  </div>
                  <div className="text-right">
                    <div className="text-2xl font-bold text-foreground">
                      {totalDaysOff}
                    </div>
                  </div>
                </div>
                <div className="space-y-1">
                  <div className="flex justify-between text-xs text-muted-foreground">
                    <span>Progress</span>
                    <span>{totalDaysOff}/{bidPeriodDays}</span>
                  </div>
                  <div className="w-full bg-muted rounded-full h-2">
                    <div
                      className="bg-emerald-500 h-2 rounded-full transition-all duration-300"
                      style={{
                        width: `${Math.min((totalDaysOff / bidPeriodDays) * 100, 100)}%`,
                      }}
                    ></div>
                  </div>
                </div>
              </div>

              {/* Credit/Block Ratio */}
              <div className="space-y-3">
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-2">
                    <div className="w-8 h-8 bg-blue-100 rounded-lg flex items-center justify-center">
                      📊
                    </div>
                    <div>
                      <div className="text-sm text-muted-foreground">
                        Credit/Block Ratio
                      </div>
                      <div
                        className={`text-xs px-2 py-1 rounded-full ${
                          ratioBand
                            ? BAND_PILL[ratioBand]
                            : 'text-muted-foreground bg-muted'
                        }`}
                        title={ratioBand ? BAND_LABEL[ratioBand] : undefined}
                      >
                        {ratioLabel}
                      </div>
                    </div>
                  </div>
                  <div className="text-right">
                    <div className="text-2xl font-bold text-foreground">
                      {ratio ? ratio.toFixed(2) : '—'}
                    </div>
                    <div className="flex items-center gap-1 justify-end">
                      <div className={`w-2 h-2 ${ratioDotColor} rounded-full`}></div>
                      <span className="text-xs text-muted-foreground">({ratioLabel})</span>
                    </div>
                  </div>
                </div>
              </div>
            </div>

            {hasStats && maxRatio > minRatio && (
            <div className="mt-6 p-4 bg-gradient-to-r from-blue-50 to-indigo-50 dark:from-blue-900/20 dark:to-indigo-900/20 rounded-lg border border-blue-100 dark:border-blue-800">
              <div className="flex items-center justify-between mb-3">
                <div className="flex items-center gap-3">
                  <div className="w-10 h-10 bg-blue-100 dark:bg-blue-900/40 rounded-lg flex items-center justify-center">
                    📈
                  </div>
                  <div>
                    <div className="text-sm font-medium text-foreground">
                      Position in credit/block range
                    </div>
                    <div className="text-xs text-muted-foreground">
                      From lowest to highest across {bidPackageStats?.totalPairings || 0}{' '}
                      pairings in bid package
                    </div>
                  </div>
                </div>
                <div className="text-right">
                  <div className="text-3xl font-bold text-blue-600 dark:text-blue-400">
                    {hasStats &&
                    minRatio !== undefined &&
                    maxRatio !== undefined &&
                    maxRatio > minRatio
                      ? Math.round(
                          Math.min(
                            100,
                            Math.max(
                              0,
                              ((ratio - minRatio) / (maxRatio - minRatio)) * 100
                            )
                          )
                        )
                      : 0}
                    %
                  </div>
                  <div className="text-sm text-blue-600 dark:text-blue-400 font-medium">
                    {hasStats ? ratioLabel : 'Insufficient data'}
                  </div>
                </div>
              </div>

              {hasStats && (
                <div className="text-xs text-muted-foreground space-y-1">
                  <div className="flex justify-between">
                    <span>Your ratio: {ratio.toFixed(2)}</span>
                    <span>Package average: {avgRatio!.toFixed(2)}</span>
                  </div>
                  <div className="flex justify-between">
                    <span>
                      Package range: {minRatio!.toFixed(2)} -{' '}
                      {maxRatio!.toFixed(2)}
                    </span>
                    <span
                      className={
                        ratio > (avgRatio as number)
                          ? 'text-green-600 dark:text-green-400'
                          : 'text-orange-600 dark:text-orange-400'
                      }
                    >
                      {ratio > (avgRatio as number) ? '+' : ''}
                      {(
                        ((ratio - (avgRatio as number)) /
                          (avgRatio as number)) *
                        100
                      ).toFixed(1)}
                      % vs avg
                    </span>
                  </div>
                </div>
              )}
            </div>)}
          </CardContent>
        </Card>
      )}

      {openPairingId !== null && (
        <PairingModal
          pairingId={openPairingId}
          onClose={() => setOpenPairingId(null)}
        />
      )}
    </div>
  );
}
