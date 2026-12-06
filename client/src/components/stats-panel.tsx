import { hasRedeye } from '@/lib/pbsDerivations';
import { countHighCredit, pct } from '@/lib/packageStats';
import { decimalHoursToMinutes, formatDuration } from '@shared/durations';
import { findBidCategoryParameters } from '@shared/bid-package-parameters';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Progress } from '@/components/ui/progress';
import type { Pairing, BidPackage } from '@/lib/api';
import React, { useMemo, useState } from 'react';
import { BarChart2 } from 'lucide-react';

type AvgByDaysStats = Record<
  number,
  { credit: number; block: number; count?: number }
>;

type RatioBreakdown = {
  excellent: number;
  good: number;
  average: number;
  poor: number;
};

type PercentileThresholds = {
  excellent: number;
  good: number;
  average: number;
};

interface BackendStatistics {
  likelyToHold: number;
  highCredit: number;
  avgByDays?: AvgByDaysStats;
  ratioBreakdown?: RatioBreakdown;
  percentileThresholds?: PercentileThresholds;
  pairingTypeBreakdown?: Record<number, number>;
}

interface StatsPanelProps {
  pairings: Pairing[];
  bidPackage?: BidPackage;
  position?: 'A' | 'B';
  hideHeader?: boolean;
  statistics?: BackendStatistics;
  bidPackageStats?: {
    totalPairings: number;
    creditBlockRatios: {
      min: number;
      max: number;
      average: number;
    };
    pairingTypeBreakdown?: Record<number, number>;
    avgByDays?: Record<number, { credit: number; block: number }>;
    ratioBreakdown?: {
      excellent: number;
      good: number;
      average: number;
      poor: number;
    };
    layoverCities?: Array<{
      city: string;
      count: number;
      nights?: number | null;
    }>;
    checkInStations?: Array<{ station: string; count: number }>;
  } | null;
  onTripLengthFilter?: (days: number) => void;
  /** Package-wide high credit/day bar (decimal hours), as on the chip. */
  creditPerDayCutoff?: number | null;
}

interface ComputedStats {
  totalPairings: number;
  likelyToHold: number;
  highCredit: number;
  avgCreditHours: number;
  avgBlockHours: number;
  avgByDays: AvgByDaysStats;
  ratioBreakdown: RatioBreakdown;
  percentileThresholds: PercentileThresholds | null;
  pairingTypeBreakdown: Record<number, number>;
  layoverCities: Array<{ city: string; count: number }>;
}

export function StatsPanel({
  pairings,
  bidPackage,
  position,
  hideHeader = false,
  statistics,
  bidPackageStats,
  onTripLengthFilter,
  creditPerDayCutoff = null,
}: StatsPanelProps) {
  const stats = useMemo<ComputedStats>(() => {
    if (!pairings || !Array.isArray(pairings) || pairings.length === 0) {
      return {
        totalPairings: 0,
        likelyToHold: 0,
        highCredit: 0,
        avgCreditHours: 0,
        avgBlockHours: 0,
        avgByDays: {},
        ratioBreakdown: {
          excellent: 0,
          good: 0,
          average: 0,
          poor: 0,
        },
        percentileThresholds: null,
        pairingTypeBreakdown: {},
        layoverCities: [],
      };
    }

    // Helper function to parse Delta PBS hours format (handles both string and number)
    const parseHours = (hours: any): number => {
      if (typeof hours === 'number') {
        return hours;
      }
      if (typeof hours === 'string') {
        return parseFloat(hours) || 0;
      }
      return 0;
    };

    // Use total from pairings length
    const totalPairings = pairings.length;

    // Prefer backend-provided statistics when available; otherwise calculate from current page
    const highCreditCount =
      statistics?.highCredit ??
      countHighCredit(pairings as any[], creditPerDayCutoff);
    const getHoldProb = (value: any): number =>
      typeof value === 'number' ? value : parseFloat(String(value)) || 0;
    const likelyToHoldCount =
      statistics?.likelyToHold ??
      pairings.filter(p => getHoldProb((p as any).holdProbability) >= 70)
        .length;

    const totalCredit = pairings.reduce(
      (sum, p) => sum + parseHours(p.creditHours),
      0
    );
    const totalBlock = pairings.reduce(
      (sum, p) => sum + parseHours(p.blockHours),
      0
    );
    const avgCreditHours =
      pairings.length > 0 ? totalCredit / pairings.length : 0;
    const avgBlockHours =
      pairings.length > 0 ? totalBlock / pairings.length : 0;

    // Calculate averages by pairing days (1-5 days) from current page OR use backend stats
    const avgByDays: {
      [key: number]: { credit: number; block: number; count: number };
    } = {};

    if (statistics?.avgByDays) {
      // Use backend-provided stats (covers ALL pairings)
      Object.keys(statistics.avgByDays).forEach(key => {
        const days = parseInt(key);
        avgByDays[days] = {
          credit: statistics.avgByDays![days].credit,
          block: statistics.avgByDays![days].block,
          count: 0, // Count not needed from backend
        };
      });
    } else {
      // Fallback: calculate from current page pairings
      const maxDays = pairings.reduce(
        (m, p: any) => Math.max(m, Number(p.pairingDays) || 1),
        1
      );
      for (let days = 1; days <= maxDays; days++) {
        const dayPairings = pairings.filter((p: any) => p.pairingDays === days);
        if (dayPairings.length > 0) {
          const dayCredit = dayPairings.reduce(
            (sum, p) => sum + parseHours(p.creditHours),
            0
          );
          const dayBlock = dayPairings.reduce(
            (sum, p) => sum + parseHours(p.blockHours),
            0
          );
          avgByDays[days] = {
            credit: dayCredit / dayPairings.length,
            block: dayBlock / dayPairings.length,
            count: dayPairings.length,
          };
        }
      }
    }
    // Calculate credit-to-block ratio breakdown
    // Use backend global ratio breakdown when available so the sidebar card reflects all pairings, not just current page
    // Use percentile-based categorization if bidPackageStats are available (consistent with calendar view)
    const hasStats =
      !!bidPackageStats && (bidPackageStats.totalPairings || 0) > 0;
    const minRatio = hasStats
      ? bidPackageStats.creditBlockRatios.min
      : undefined;
    const maxRatio = hasStats
      ? bidPackageStats.creditBlockRatios.max
      : undefined;

    // Calculate percentile thresholds for display
    let percentileThresholds = null;
    if (
      hasStats &&
      minRatio !== undefined &&
      maxRatio !== undefined &&
      maxRatio > minRatio
    ) {
      const range = maxRatio - minRatio;
      percentileThresholds = {
        excellent: minRatio + range * 0.75, // 75th percentile
        good: minRatio + range * 0.5, // 50th percentile
        average: minRatio + range * 0.25, // 25th percentile
      };
    }

    // Calculate pairing type breakdown by trip length
    const pairingTypeBreakdown = pairings.reduce(
      (acc, pairing) => {
        const days = pairing.pairingDays;
        if (days !== undefined && days >= 1) {
          acc[days] = (acc[days] || 0) + 1;
        }
        return acc;
      },
      {} as { [key: number]: number }
    );

    // Layover-city counts (fallback for when backend stats aren't loaded).
    // Count each pairing once per distinct city it overnights in.
    const layoverCityCounts = new Map<string, number>();
    for (const p of pairings) {
      const layovers = Array.isArray((p as any).layovers)
        ? (p as any).layovers
        : [];
      const cities = new Set<string>();
      for (const l of layovers as Array<{ city?: string }>) {
        const city = String(l?.city || '')
          .trim()
          .toUpperCase();
        if (city) cities.add(city);
      }
      for (const city of cities) {
        layoverCityCounts.set(city, (layoverCityCounts.get(city) || 0) + 1);
      }
    }
    const layoverCities = [...layoverCityCounts.entries()]
      .map(([city, count]) => ({ city, count }))
      .sort((a, b) => b.count - a.count || a.city.localeCompare(b.city));

    const ratioBreakdown =
      statistics?.ratioBreakdown ??
      pairings.reduce(
        (acc, pairing) => {
          const credit = parseHours(pairing.creditHours);
          const block = parseHours(pairing.blockHours);
          const ratio = block > 0 ? credit / block : 0;

          // Use percentile-based categorization if we have bid package stats
          if (
            hasStats &&
            minRatio !== undefined &&
            maxRatio !== undefined &&
            maxRatio > minRatio
          ) {
            const range = maxRatio - minRatio;
            const percentile = (ratio - minRatio) / range;

            if (percentile >= 0.75) {
              acc.excellent++;
            } else if (percentile >= 0.5) {
              acc.good++;
            } else if (percentile >= 0.25) {
              acc.average++;
            } else {
              acc.poor++;
            }
          } else {
            // Fallback to fixed thresholds if no stats available
            if (ratio >= 1.3) {
              acc.excellent++;
            } else if (ratio >= 1.2) {
              acc.good++;
            } else if (ratio >= 1.1) {
              acc.average++;
            } else {
              acc.poor++;
            }
          }
          return acc;
        },
        { excellent: 0, good: 0, average: 0, poor: 0 }
      );

    return {
      totalPairings, // This will now show the correct total
      likelyToHold: likelyToHoldCount,
      highCredit: highCreditCount,
      avgCreditHours: pairings.length > 0 ? totalCredit / pairings.length : 0,
      avgBlockHours: pairings.length > 0 ? totalBlock / pairings.length : 0,
      avgByDays,
      ratioBreakdown,
      percentileThresholds,
      pairingTypeBreakdown,
      layoverCities,
    };
  }, [pairings, statistics, bidPackageStats, creditPerDayCutoff]);

  const highCreditLabel =
    creditPerDayCutoff === null
      ? 'High credit/day'
      : `High credit/day (${formatDuration(decimalHoursToMinutes(creditPerDayCutoff), ':')}+)`;

  // Prefer whole-package layover stats from the backend; fall back to the
  // per-page computation above when they haven't loaded yet.
  const layoverStats = bidPackageStats?.layoverCities?.length
    ? bidPackageStats.layoverCities
    : stats.layoverCities;
  const layoverTotal = bidPackageStats?.totalPairings || stats.totalPairings;
  // Nights mode: overnights across the month from real operating dates
  // (a five-Fridays trip counts 5x; a one-off counts once). Only offered
  // when the backend could compute it — the client-side fallback stats
  // have no operating-date data.
  const nightsAvailable =
    (bidPackageStats?.layoverCities ?? []).some(
      c => typeof c.nights === 'number'
    ) ?? false;
  const [layoverMode, setLayoverMode] = useState<'trips' | 'nights'>('trips');
  const showNights = layoverMode === 'nights' && nightsAvailable;
  const totalNights = (bidPackageStats?.layoverCities ?? []).reduce(
    (sum, c) => sum + (c.nights ?? 0),
    0
  );
  const layoverRows = showNights
    ? [...layoverStats].sort(
        (a, b) =>
          ((b as any).nights ?? 0) - ((a as any).nights ?? 0) ||
          a.city.localeCompare(b.city)
      )
    : layoverStats;

  const layoverSection =
    layoverStats.length > 0 ? (
      <div className="mt-6 pt-4 border-t border-border">
        <div className="mb-3 flex items-center justify-between gap-2">
          <h4 className="text-sm font-medium text-foreground">
            🏨 Layover Cities
          </h4>
          {nightsAvailable && (
            <div
              className="flex rounded-md border border-border p-0.5"
              role="group"
              aria-label="Layover count mode"
            >
              {(
                [
                  ['trips', 'Trips'],
                  ['nights', 'Nights'],
                ] as const
              ).map(([mode, label]) => (
                <button
                  key={mode}
                  type="button"
                  aria-pressed={layoverMode === mode}
                  data-testid={`layover-mode-${mode}`}
                  onClick={() => setLayoverMode(mode)}
                  className={`rounded px-2 py-0.5 text-[11px] font-medium transition-colors ${
                    layoverMode === mode
                      ? 'bg-primary text-primary-foreground'
                      : 'text-muted-foreground hover:text-foreground'
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>
          )}
        </div>
        <div className="space-y-1">
          <div className="grid grid-cols-3 gap-2 text-xs font-medium text-muted-foreground pb-1 border-b border-border">
            <div>City</div>
            <div className="text-right">#</div>
            <div className="text-right">%</div>
          </div>
          <div className="max-h-64 overflow-y-auto space-y-1">
            {layoverRows.map(row => {
              const value = showNights ? ((row as any).nights ?? 0) : row.count;
              const denom = showNights ? totalNights : layoverTotal;
              const pct = denom > 0 ? ((value / denom) * 100).toFixed(0) : '0';
              return (
                <div
                  key={row.city}
                  className="grid grid-cols-3 gap-2 text-xs py-1"
                >
                  <span className="text-secondary-foreground font-medium">
                    {row.city}
                  </span>
                  <span className="text-foreground font-medium text-right">
                    {value}
                  </span>
                  <span className="text-foreground font-medium text-right">
                    {pct}%
                  </span>
                </div>
              );
            })}
          </div>
          <p className="pt-1 text-[11px] text-muted-foreground">
            {showNights
              ? 'Overnights across the month, from each trip\u2019s real operating dates \u2014 % of all layover nights.'
              : 'Trips that include a layover there \u2014 % of all pairings.'}
          </p>
        </div>
      </div>
    ) : null;

  // Trip lengths present in this package (narrowbody tops out at 5 days,
  // widebody trips run 6-7+). Drives both Trip Types tables so a 6-day row
  // appears the moment a package contains one.
  const tripDayList = useMemo(() => {
    const keys = new Set<number>([
      ...Object.keys(bidPackageStats?.pairingTypeBreakdown ?? {}).map(Number),
      ...Object.keys(stats.pairingTypeBreakdown).map(Number),
    ]);
    const days = [...keys].filter(d => Number.isFinite(d) && d >= 1);
    days.sort((a, b) => a - b);
    return days.length > 0 ? days : [1, 2, 3, 4, 5];
  }, [bidPackageStats?.pairingTypeBreakdown, stats.pairingTypeBreakdown]);

  // Check-in station mix — where this month's pairings actually start.
  // Percentages are of pairings with a parseable first segment (the same
  // denominator the backend groups over), not of every pairing, so the
  // shares always total 100%.
  const stationStats = bidPackageStats?.checkInStations ?? [];
  const stationTotal = stationStats.reduce((sum, s) => sum + s.count, 0);

  const categoryParameters = findBidCategoryParameters(
    bidPackage?.alvTable,
    bidPackage?.base,
    bidPackage?.aircraft,
    position
  );
  const publishedSupply = categoryParameters?.tripSupply;
  const commutability = categoryParameters?.commutability;
  const marketChanges = categoryParameters?.marketChanges;
  const blockChangePercent = marketChanges
    ? ((marketChanges.currentBlockHours - marketChanges.previousBlockHours) /
        marketChanges.previousBlockHours) *
      100
    : 0;

  const publishedAnalyticsSection =
    publishedSupply || commutability || marketChanges ? (
      <div className="mt-6 border-t border-border pt-4">
        <div className="mb-3 flex flex-wrap items-start justify-between gap-2">
          <div>
            <h4 className="text-sm font-medium text-foreground">
              Published category outlook
            </h4>
            <p className="mt-0.5 text-[11px] text-muted-foreground">
              Airline planning data for {bidPackage?.base}{' '}
              {bidPackage?.aircraft} {position}
            </p>
          </div>
          {publishedSupply && (
            <div className="text-right">
              <div className="text-sm font-semibold text-foreground">
                {publishedSupply.totalTrips.toLocaleString()} departures
              </div>
              <div className="text-[11px] text-muted-foreground">
                {publishedSupply.averageTripDays.toFixed(2)} average days
              </div>
            </div>
          )}
        </div>

        {commutability && (
          <div className="mb-4 grid grid-cols-3 gap-2 rounded-lg border border-border bg-muted/40 p-3 text-center">
            {[
              ['Both ways', commutability.bothEndsPercent],
              ['Commute in', commutability.startPercent],
              ['Commute home', commutability.endPercent],
            ].map(([label, value]) => (
              <div key={String(label)}>
                <div className="text-base font-semibold text-foreground">
                  {value}%
                </div>
                <div className="text-[11px] text-muted-foreground">{label}</div>
              </div>
            ))}
          </div>
        )}

        {publishedSupply && (
          <div className="space-y-1">
            <p className="text-[11px] text-muted-foreground">
              Tap a row to filter the trip list to that length.
            </p>
            <div className="grid grid-cols-4 gap-2 border-b border-border pb-1 text-xs font-medium text-muted-foreground">
              <div>Trip</div>
              <div className="text-right">Departures</div>
              <div className="text-right">Trip mix</div>
              <div className="text-right">Credit mix</div>
            </div>
            {publishedSupply.byDays.map(day => (
              <button
                key={day.days}
                type="button"
                className="grid min-h-11 w-full grid-cols-4 items-center gap-2 rounded px-1 text-xs transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring md:min-h-8"
                onClick={() => onTripLengthFilter?.(day.days)}
                aria-label={`Show only ${day.days}-day trips`}
              >
                <span className="text-left font-medium text-secondary-foreground">
                  {day.days}-day
                </span>
                <span className="text-right font-medium text-foreground">
                  {day.count}
                </span>
                <span className="text-right font-medium text-foreground">
                  {day.tripPercent}%
                </span>
                <span className="text-right font-medium text-foreground">
                  {day.hoursPercent}%
                </span>
              </button>
            ))}
          </div>
        )}

        {marketChanges && (
          <div className="mt-4 rounded-lg border border-border p-3">
            <div className="flex items-baseline justify-between gap-3">
              <span className="text-xs font-medium text-foreground">
                Monthly block hours
              </span>
              <span
                className={`text-xs font-semibold ${blockChangePercent >= 0 ? 'text-green-600' : 'text-red-600'}`}
              >
                {blockChangePercent >= 0 ? '+' : ''}
                {blockChangePercent.toFixed(1)}%
              </span>
            </div>
            <div className="mt-1 text-[11px] text-muted-foreground">
              {marketChanges.currentBlockHours.toLocaleString()} this month ·{' '}
              {marketChanges.previousBlockHours.toLocaleString()} prior month
            </div>
            {(marketChanges.addedRoutes.length > 0 ||
              marketChanges.removedRoutes.length > 0) && (
              <div className="mt-3 grid gap-2 sm:grid-cols-2">
                <div>
                  <div className="mb-1 text-[11px] font-medium text-green-600">
                    Added markets
                  </div>
                  <div className="flex flex-wrap gap-1">
                    {marketChanges.addedRoutes.map(route => (
                      <span
                        key={`added-${route}`}
                        className="rounded bg-green-500/10 px-1.5 py-0.5 text-[10px] text-green-700 dark:text-green-400"
                      >
                        {route.slice(0, 3)}–{route.slice(3)}
                      </span>
                    ))}
                  </div>
                </div>
                <div>
                  <div className="mb-1 text-[11px] font-medium text-red-600">
                    Removed markets
                  </div>
                  <div className="flex flex-wrap gap-1">
                    {marketChanges.removedRoutes.map(route => (
                      <span
                        key={`removed-${route}`}
                        className="rounded bg-red-500/10 px-1.5 py-0.5 text-[10px] text-red-700 dark:text-red-400"
                      >
                        {route.slice(0, 3)}–{route.slice(3)}
                      </span>
                    ))}
                  </div>
                </div>
              </div>
            )}
          </div>
        )}
      </div>
    ) : null;

  const checkInStationSection =
    stationStats.length > 0 ? (
      <div className="mt-6 pt-4 border-t border-border">
        <h4 className="text-sm font-medium text-foreground mb-3">
          🛫 Check-In Stations
        </h4>
        <div className="space-y-1">
          <div className="grid grid-cols-3 gap-2 text-xs font-medium text-muted-foreground pb-1 border-b border-border">
            <div>Station</div>
            <div className="text-right">#</div>
            <div className="text-right">%</div>
          </div>
          <div className="space-y-1">
            {stationStats.map(({ station, count }) => {
              const pct =
                stationTotal > 0
                  ? ((count / stationTotal) * 100).toFixed(0)
                  : '0';
              return (
                <div
                  key={station}
                  className="grid grid-cols-3 gap-2 text-xs py-1"
                >
                  <span className="text-secondary-foreground font-medium">
                    {station}
                  </span>
                  <span className="text-foreground font-medium text-right">
                    {count}
                  </span>
                  <span className="text-foreground font-medium text-right">
                    {pct}%
                  </span>
                </div>
              );
            })}
          </div>
          <p className="pt-1 text-[11px] text-muted-foreground">
            Where each pairing begins (first leg departure).
          </p>
        </div>
      </div>
    ) : null;

  // Show processing status for current bid package. There's no reliable way
  // to know the expected pairing count until parsing finishes, so this is an
  // indeterminate indicator rather than a percentage — a real total was
  // previously guessed via a hardcoded fallback (534) that was wrong for
  // most fleets, driven by an SSE stream that couldn't work in production
  // anyway (parsing runs synchronously inside the upload request, so there's
  // no separate process left to push updates from by the time a stream could
  // connect). The client instead polls GET /api/bid-packages/:id for status.
  const isProcessing = bidPackage?.status === 'processing';
  const isFailed = bidPackage?.status === 'failed';
  const displayTotalPairings = stats.totalPairings;
  const redeyeCount = pairings.filter(hasRedeye).length;
  const redeyeStat = (
    <div className="text-center">
      <div className="text-xl lg:text-2xl font-bold text-primary">
        {redeyeCount}{' '}
        <span className="text-sm font-medium">
          ({pct(redeyeCount, pairings.length)})
        </span>
      </div>
      <div className="text-xs lg:text-sm text-muted-foreground">
        Red-eye pairings
      </div>
      <div className="text-xs text-muted-foreground">
        At least one leg departs 22:00–04:59
      </div>
    </div>
  );

  if (hideHeader) {
    return (
      <div className="p-0">
        {isProcessing && (
          <div className="space-y-2">
            <div className="flex justify-between text-xs text-muted-foreground">
              <span>Processing bid package…</span>
              <span>{displayTotalPairings} pairings saved so far</span>
            </div>
            <Progress value={undefined} className="h-2 animate-pulse" />
          </div>
        )}
        {isFailed && (
          <div className="space-y-2">
            <div className="text-xs text-red-600 bg-red-50 p-2 rounded">
              PDF processing failed. Please try uploading again.
            </div>
          </div>
        )}
        <div className="grid grid-cols-2 lg:grid-cols-2 xl:grid-cols-4 gap-3 lg:gap-4">
          {redeyeStat}
          <div className="text-center">
            <div className="text-xl lg:text-2xl font-bold text-blue-600">
              {displayTotalPairings}
            </div>
            <div className="text-xs lg:text-sm text-muted-foreground">
              Total Pairings
            </div>
            {isProcessing && (
              <span className="text-xs text-orange-600">Processing...</span>
            )}
            {isFailed && <span className="text-xs text-red-600">Failed</span>}
          </div>
          <div className="text-center">
            <div className="text-xl lg:text-2xl font-bold text-green-600">
              {stats.likelyToHold}
            </div>
            <div className="text-xs lg:text-sm text-muted-foreground">
              Estimated hold ≥70%
            </div>
          </div>
          <div className="text-center">
            <div className="text-xl lg:text-2xl font-bold text-purple-600">
              {stats.highCredit}
            </div>
            <div className="text-xs lg:text-sm text-muted-foreground">
              {highCreditLabel}
            </div>
          </div>
        </div>

        {publishedAnalyticsSection}

        {/* Combined Trip Types Table */}
        {stats.totalPairings > 0 && (
          <div className="mt-6 pt-4 border-t border-border">
            <h4 className="text-sm font-medium text-foreground mb-3">
              ✈️ Trip Types
            </h4>
            <div className="space-y-1">
              {/* Header row */}
              <p className="text-[11px] text-muted-foreground">
                Tap a row to filter the trip list to that length.
              </p>
              <div className="grid grid-cols-4 gap-2 text-xs font-medium text-muted-foreground pb-1 border-b border-border">
                <div>Trip</div>
                <div className="text-right">%</div>
                <div className="text-right">Avg Credit</div>
                <div className="text-right">Avg Block</div>
              </div>
              {/* Data rows */}
              {tripDayList.map(days => {
                // Use global stats from bidPackageStats when available (always shows all pairings regardless of filters)
                const count =
                  bidPackageStats?.pairingTypeBreakdown?.[days] ??
                  stats.pairingTypeBreakdown[days] ??
                  0;
                const totalForPercentage =
                  bidPackageStats?.totalPairings ?? stats.totalPairings;
                const percentage =
                  totalForPercentage > 0
                    ? ((count / totalForPercentage) * 100).toFixed(0)
                    : 0;
                const avgData =
                  bidPackageStats?.avgByDays?.[days] ?? stats.avgByDays[days];

                return (
                  <button
                    key={days}
                    type="button"
                    className="grid min-h-11 w-full grid-cols-4 items-center gap-2 rounded px-1 text-xs transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring md:min-h-8"
                    onClick={() => onTripLengthFilter?.(days)}
                    aria-label={`Show only ${days}-day trips`}
                  >
                    <span className="text-secondary-foreground font-medium">
                      {days}-day
                    </span>
                    <span className="text-foreground font-medium text-right">
                      {percentage}%
                    </span>
                    <span className="text-foreground font-medium text-right">
                      {avgData
                        ? formatDuration(
                            decimalHoursToMinutes(avgData.credit),
                            ':'
                          )
                        : '-'}
                    </span>
                    <span className="text-foreground font-medium text-right">
                      {avgData
                        ? formatDuration(
                            decimalHoursToMinutes(avgData.block),
                            ':'
                          )
                        : '-'}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>
        )}

        {/* Credit/Block Ratio Breakdown */}
        {stats.totalPairings > 0 && (
          <div className="mt-6 pt-4 border-t border-border">
            <h4 className="text-sm font-medium text-foreground mb-3 flex items-center">
              <BarChart2 className="h-4 w-4 mr-2" />
              Credit/Block Ratio Quality
            </h4>
            <div className="space-y-2">
              <div className="flex items-center justify-between">
                <div className="flex items-center">
                  <div className="w-3 h-3 bg-green-500 rounded mr-2"></div>
                  <span className="text-xs text-muted-foreground">
                    Excellent
                    {stats.percentileThresholds
                      ? ` (≥${stats.percentileThresholds.excellent.toFixed(2)})`
                      : ' (≥75%)'}
                  </span>
                </div>
                <div className="text-sm font-medium text-green-700">
                  {bidPackageStats?.ratioBreakdown?.excellent ??
                    stats.ratioBreakdown.excellent}{' '}
                  (
                  {(
                    ((bidPackageStats?.ratioBreakdown?.excellent ??
                      stats.ratioBreakdown.excellent) /
                      (bidPackageStats?.totalPairings ||
                        displayTotalPairings ||
                        1)) *
                    100
                  ).toFixed(0)}
                  %)
                </div>
              </div>
              <div className="flex items-center justify-between">
                <div className="flex items-center">
                  <div className="w-3 h-3 bg-yellow-500 rounded mr-2"></div>
                  <span className="text-xs text-muted-foreground">
                    Good
                    {stats.percentileThresholds
                      ? ` (${stats.percentileThresholds.good.toFixed(2)}-${(stats.percentileThresholds.excellent - 0.01).toFixed(2)})`
                      : ' (50-75%)'}
                  </span>
                </div>
                <div className="text-sm font-medium text-yellow-700">
                  {bidPackageStats?.ratioBreakdown?.good ??
                    stats.ratioBreakdown.good}{' '}
                  (
                  {(
                    ((bidPackageStats?.ratioBreakdown?.good ??
                      stats.ratioBreakdown.good) /
                      (bidPackageStats?.totalPairings ||
                        displayTotalPairings ||
                        1)) *
                    100
                  ).toFixed(0)}
                  %)
                </div>
              </div>
              <div className="flex items-center justify-between">
                <div className="flex items-center">
                  <div className="w-3 h-3 bg-orange-500 rounded mr-2"></div>
                  <span className="text-xs text-muted-foreground">
                    Average
                    {stats.percentileThresholds
                      ? ` (${stats.percentileThresholds.average.toFixed(2)}-${(stats.percentileThresholds.good - 0.01).toFixed(2)})`
                      : ' (25-50%)'}
                  </span>
                </div>
                <div className="text-sm font-medium text-orange-700">
                  {bidPackageStats?.ratioBreakdown?.average ??
                    stats.ratioBreakdown.average}{' '}
                  (
                  {(
                    ((bidPackageStats?.ratioBreakdown?.average ??
                      stats.ratioBreakdown.average) /
                      (bidPackageStats?.totalPairings ||
                        displayTotalPairings ||
                        1)) *
                    100
                  ).toFixed(0)}
                  %)
                </div>
              </div>
              <div className="flex items-center justify-between">
                <div className="flex items-center">
                  <div className="w-3 h-3 bg-red-500 rounded mr-2"></div>
                  <span className="text-xs text-muted-foreground">
                    Poor
                    {stats.percentileThresholds
                      ? ` (<${stats.percentileThresholds.average.toFixed(2)})`
                      : ' (<25%)'}
                  </span>
                </div>
                <div className="text-sm font-medium text-red-700">
                  {bidPackageStats?.ratioBreakdown?.poor ??
                    stats.ratioBreakdown.poor}{' '}
                  (
                  {(
                    ((bidPackageStats?.ratioBreakdown?.poor ??
                      stats.ratioBreakdown.poor) /
                      (bidPackageStats?.totalPairings ||
                        displayTotalPairings ||
                        1)) *
                    100
                  ).toFixed(0)}
                  %)
                </div>
              </div>
            </div>
          </div>
        )}

        {checkInStationSection}
        {layoverSection}
      </div>
    );
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>Quick Stats</CardTitle>
      </CardHeader>
      <CardContent className="p-6">
        {isProcessing && (
          <div className="space-y-2">
            <div className="flex justify-between text-xs text-muted-foreground">
              <span>Processing bid package…</span>
              <span>{displayTotalPairings} pairings saved so far</span>
            </div>
            <Progress value={undefined} className="h-2 animate-pulse" />
          </div>
        )}
        {isFailed && (
          <div className="space-y-2">
            <div className="text-xs text-red-600 bg-red-50 p-2 rounded">
              PDF processing failed. Please try uploading again.
            </div>
          </div>
        )}
        <div className="grid grid-cols-2 lg:grid-cols-2 xl:grid-cols-4 gap-3 lg:gap-4">
          {redeyeStat}
          <div className="text-center">
            <div className="text-xl lg:text-2xl font-bold text-blue-600">
              {displayTotalPairings}
            </div>
            <div className="text-xs lg:text-sm text-muted-foreground">
              Total Pairings
            </div>
            {isProcessing && (
              <span className="text-xs text-orange-600">Processing...</span>
            )}
            {isFailed && <span className="text-xs text-red-600">Failed</span>}
          </div>
          <div className="text-center">
            <div className="text-xl lg:text-2xl font-bold text-green-600">
              {stats.likelyToHold}
            </div>
            <div className="text-xs lg:text-sm text-muted-foreground">
              Estimated hold ≥70%
            </div>
          </div>
          <div className="text-center">
            <div className="text-xl lg:text-2xl font-bold text-purple-600">
              {stats.highCredit}
            </div>
            <div className="text-xs lg:text-sm text-muted-foreground">
              {highCreditLabel}
            </div>
          </div>
        </div>

        {publishedAnalyticsSection}

        {/* Combined Trip Types Table */}
        {stats.totalPairings > 0 && (
          <div className="mt-6 pt-4 border-t border-border">
            <h4 className="text-sm font-medium text-foreground mb-3">
              ✈️ Trip Types
            </h4>
            <div className="space-y-1">
              {/* Header row */}
              <p className="text-[11px] text-muted-foreground">
                Tap a row to filter the trip list to that length.
              </p>
              <div className="grid grid-cols-4 gap-2 text-xs font-medium text-muted-foreground pb-1 border-b border-border">
                <div>Trip</div>
                <div className="text-right">%</div>
                <div className="text-right">Avg Credit</div>
                <div className="text-right">Avg Block</div>
              </div>
              {/* Data rows */}
              {tripDayList.map(days => {
                // Use global stats from bidPackageStats when available (always shows all pairings regardless of filters)
                const count =
                  bidPackageStats?.pairingTypeBreakdown?.[days] ??
                  stats.pairingTypeBreakdown[days] ??
                  0;
                const totalForPercentage =
                  bidPackageStats?.totalPairings ?? stats.totalPairings;
                const percentage =
                  totalForPercentage > 0
                    ? ((count / totalForPercentage) * 100).toFixed(0)
                    : 0;
                const avgData =
                  bidPackageStats?.avgByDays?.[days] ?? stats.avgByDays[days];

                return (
                  <button
                    key={days}
                    type="button"
                    className="grid min-h-11 w-full grid-cols-4 items-center gap-2 rounded px-1 text-xs transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring md:min-h-8"
                    onClick={() => onTripLengthFilter?.(days)}
                    aria-label={`Show only ${days}-day trips`}
                  >
                    <span className="text-secondary-foreground font-medium">
                      {days}-day
                    </span>
                    <span className="text-foreground font-medium text-right">
                      {percentage}%
                    </span>
                    <span className="text-foreground font-medium text-right">
                      {avgData
                        ? formatDuration(
                            decimalHoursToMinutes(avgData.credit),
                            ':'
                          )
                        : '-'}
                    </span>
                    <span className="text-foreground font-medium text-right">
                      {avgData
                        ? formatDuration(
                            decimalHoursToMinutes(avgData.block),
                            ':'
                          )
                        : '-'}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>
        )}

        {/* Credit/Block Ratio Breakdown */}
        {stats.totalPairings > 0 && (
          <div className="mt-6 pt-4 border-t border-border">
            <h4 className="text-sm font-medium text-foreground mb-3 flex items-center">
              <BarChart2 className="h-4 w-4 mr-2" />
              Credit/Block Ratio Quality
            </h4>
            <div className="space-y-2">
              <div className="flex items-center justify-between">
                <div className="flex items-center">
                  <div className="w-3 h-3 bg-green-500 rounded mr-2"></div>
                  <span className="text-xs text-muted-foreground">
                    Excellent
                    {stats.percentileThresholds
                      ? ` (≥${stats.percentileThresholds.excellent.toFixed(2)})`
                      : ' (≥75%)'}
                  </span>
                </div>
                <div className="text-sm font-medium text-green-700">
                  {bidPackageStats?.ratioBreakdown?.excellent ??
                    stats.ratioBreakdown.excellent}{' '}
                  (
                  {(
                    ((bidPackageStats?.ratioBreakdown?.excellent ??
                      stats.ratioBreakdown.excellent) /
                      (bidPackageStats?.totalPairings || stats.totalPairings)) *
                    100
                  ).toFixed(0)}
                  %)
                </div>
              </div>
              <div className="flex items-center justify-between">
                <div className="flex items-center">
                  <div className="w-3 h-3 bg-yellow-500 rounded mr-2"></div>
                  <span className="text-xs text-muted-foreground">
                    Good
                    {stats.percentileThresholds
                      ? ` (${stats.percentileThresholds.good.toFixed(2)}-${(stats.percentileThresholds.excellent - 0.01).toFixed(2)})`
                      : ' (50-75%)'}
                  </span>
                </div>
                <div className="text-sm font-medium text-yellow-700">
                  {bidPackageStats?.ratioBreakdown?.good ??
                    stats.ratioBreakdown.good}{' '}
                  (
                  {(
                    ((bidPackageStats?.ratioBreakdown?.good ??
                      stats.ratioBreakdown.good) /
                      (bidPackageStats?.totalPairings || stats.totalPairings)) *
                    100
                  ).toFixed(0)}
                  %)
                </div>
              </div>
              <div className="flex items-center justify-between">
                <div className="flex items-center">
                  <div className="w-3 h-3 bg-orange-500 rounded mr-2"></div>
                  <span className="text-xs text-muted-foreground">
                    Average
                    {stats.percentileThresholds
                      ? ` (${stats.percentileThresholds.average.toFixed(2)}-${(stats.percentileThresholds.good - 0.01).toFixed(2)})`
                      : ' (25-50%)'}
                  </span>
                </div>
                <div className="text-sm font-medium text-orange-700">
                  {bidPackageStats?.ratioBreakdown?.average ??
                    stats.ratioBreakdown.average}{' '}
                  (
                  {(
                    ((bidPackageStats?.ratioBreakdown?.average ??
                      stats.ratioBreakdown.average) /
                      (bidPackageStats?.totalPairings || stats.totalPairings)) *
                    100
                  ).toFixed(0)}
                  %)
                </div>
              </div>
              <div className="flex items-center justify-between">
                <div className="flex items-center">
                  <div className="w-3 h-3 bg-red-500 rounded mr-2"></div>
                  <span className="text-xs text-muted-foreground">
                    Poor
                    {stats.percentileThresholds
                      ? ` (<${stats.percentileThresholds.average.toFixed(2)})`
                      : ' (<25%)'}
                  </span>
                </div>
                <div className="text-sm font-medium text-red-700">
                  {bidPackageStats?.ratioBreakdown?.poor ??
                    stats.ratioBreakdown.poor}{' '}
                  (
                  {(
                    ((bidPackageStats?.ratioBreakdown?.poor ??
                      stats.ratioBreakdown.poor) /
                      (bidPackageStats?.totalPairings || stats.totalPairings)) *
                    100
                  ).toFixed(0)}
                  %)
                </div>
              </div>
            </div>
          </div>
        )}

        {checkInStationSection}
        {layoverSection}
      </CardContent>
    </Card>
  );
}
