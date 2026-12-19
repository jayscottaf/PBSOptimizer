import { reviewBanners } from './lib/stored-bid-review';
import { registerBidReviewRoutes } from './routes/bid-review';
import { decodeReasonsUpload } from './lib/decode-reasons-upload';
import { categorySeniorityInput } from '../shared/category-seniority';
import {
  getCategorySeniority,
  getCategoryComparisons,
  getAnalysisSeniority,
} from './lib/category-seniority';
import type { Express, NextFunction, Request, Response } from 'express';
import { createServer, type Server } from 'http';
import { storage, type SavedTripsMove } from './storage';
import { accessControl, publicUser } from './lib/access-control';
import { seedDatabase } from './seedData';
import { pdfParser, type ParseReport } from './pdfParser';
import {
  db,
  reconnectDatabase,
  executeWithRetry,
  getDatabaseHealth,
} from './db';
import {
  eq,
  gte,
  lte,
  sql,
  and,
  or,
  like,
  asc,
  desc,
  inArray,
  type SQL,
} from 'drizzle-orm';
import {
  pairings,
  bidPackages,
  users,
  userFavorites,
  userCalendarEvents,
  CALENDAR_ENTRY_KINDS,
} from '../shared/schema';
import { HoldProbabilityCalculator } from './holdProbabilityCalculator';
import { buildHoldProbabilityBulkUpdate } from './holdProbabilityUpdate';
import { openaiAssistant } from './openaiAssistant';
import { ReasonsReportParser } from './reasonsReportParser';
import { TripMatcher } from './tripMatcher';
import { persistReasonsImport } from './lib/reasons-import';
import { parseReasonsCredits } from './lib/reasons-credit';
import multer from 'multer';
import { z } from 'zod';
import {
  insertBidPackageSchema,
  bidHistory,
  reasonsReportPreferences,
  type Pairing,
} from '../shared/schema';
import { simulateBid } from './lib/bidSimulator';
import { exportBid } from './lib/bidExporter';
import { parseAircraftCode } from './lib/aircraft';
import type { DraftBid } from '../shared/bidTypes';
import { findBidCategoryParameters } from '../shared/bid-package-parameters';
import {
  parseWideSchedulePdf,
  type WideScheduleEvent,
} from './wideScheduleParser';
import { buildLineCalendarItems } from './lib/wide-line-calendar';
import { byPeriodNewestFirst } from '../shared/months';
import { replacedPackages } from '../shared/package-versions';
import {
  expandOperatingDates,
  periodMonthNumber,
} from '../shared/operatingDates';
import { buildWideScheduleValidation } from './lib/wide-schedule-validation';
import * as fs from 'fs/promises';

type ApiErrorCode =
  | 'INVALID_FILE_TYPE'
  | 'FILE_TOO_LARGE'
  | 'MISSING_FILE'
  | 'INVALID_UPLOAD_DATA'
  | 'BID_PACKAGE_PARSE_FAILED'
  | 'REASONS_METADATA_FAILED'
  | 'REASONS_PROCESSING_FAILED'
  | 'WIDE_SCHEDULE_PARSE_FAILED'
  | 'WIDE_SCHEDULE_VALIDATION_FAILED'
  | 'UPLOAD_FAILED'
  | 'INVALID_SIMULATION_REQUEST'
  | 'INVALID_EXPORT_REQUEST'
  | 'INVALID_QUERY'
  | 'BID_OUTCOMES_FAILED'
  | 'INVALID_INPUT'
  | 'CALENDAR_FAILED'
  | 'REREAD_FAILED'
  | 'NOT_FOUND';

function sendApiError(
  res: Response,
  status: number,
  message: string,
  code: ApiErrorCode,
  details?: unknown
) {
  return res.status(status).json({
    message,
    code,
    ...(details ? { details } : {}),
  });
}

// Optimized hold probability recalculation with batching
async function recalculateHoldProbabilitiesOptimized(
  bidPackageId: number,
  seniorityPercentile: number,
  seniorityNumber?: number
) {
  try {
    console.log(
      `Starting optimized hold probability recalculation for bid package ${bidPackageId} with seniority ${seniorityPercentile}%`
    );

    // Fetch bid package to get base/aircraft
    const [bidPackage] = await db
      .select()
      .from(bidPackages)
      .where(eq(bidPackages.id, bidPackageId))
      .limit(1);

    if (!bidPackage) {
      console.log('Bid package not found');
      return;
    }

    // Fetch all pairings in one query
    const allPairings = await db
      .select()
      .from(pairings)
      .where(eq(pairings.bidPackageId, bidPackageId));

    if (allPairings.length === 0) {
      console.log('No pairings found for recalculation');
      return;
    }

    // Calculate all hold probabilities in memory
    const updates: Array<{
      id: number;
      holdProbability: number;
      reasoning?: string[];
    }> = [];

    // Use historical data if seniority number is provided
    const useHistoricalData = seniorityNumber !== undefined;

    // Fetch base history once and precompute pairing frequency once, instead
    // of re-querying/re-scanning per pairing (was an N+1 / O(n^2) pattern
    // that made "optimized" recalculation the opposite of optimized).
    // Aircraft is matched on normalized base type: packages say "A220" while
    // Reasons Reports say "220-B" — an exact-string filter returns nothing.
    const pkgAircraftBase = parseAircraftCode(bidPackage.aircraft).baseType;
    const historicalData = useHistoricalData
      ? (
          await db
            .select()
            .from(bidHistory)
            .where(eq(bidHistory.base, bidPackage.base))
        ).filter(
          h => parseAircraftCode(h.aircraft).baseType === pkgAircraftBase
        )
      : [];
    // Period rosters make seniority numbers comparable across years —
    // the empirical hold path needs them to convert awards to percentiles.
    const rosters = useHistoricalData
      ? await storage.getCategoryRosters(bidPackage.base, bidPackage.aircraft)
      : new Map<string, number[]>();
    const frequencyMap =
      HoldProbabilityCalculator.buildPairingFrequencyMap(allPairings);

    for (const pairing of allPairings) {
      let holdProbabilityResult;

      // Extract layover cities for location-based adjustments
      const layoverCities =
        (pairing.layovers as any[])
          ?.map((l: any) => l.city)
          .filter((c: string) => c) || [];

      if (useHistoricalData && seniorityNumber) {
        // Try historical calculation first (now with bid month for seasonal adjustments)
        holdProbabilityResult =
          HoldProbabilityCalculator.calculateHoldProbabilityWithHistory(
            pairing,
            seniorityNumber,
            seniorityPercentile,
            historicalData,
            bidPackage.month,
            rosters,
            bidPackage.year
          );
      } else {
        // Fall back to estimate-based calculation with location data
        const desirabilityScore =
          HoldProbabilityCalculator.calculateDesirabilityScore(
            pairing,
            bidPackage.month
          );
        const pairingFrequency = frequencyMap.get(pairing.pairingNumber) || 0;
        holdProbabilityResult =
          HoldProbabilityCalculator.calculateHoldProbability({
            seniorityPercentile,
            desirabilityScore,
            pairingFrequency,
            includesDeadheads: pairing.deadheads || 0,
            bidMonth: bidPackage.month,
            layoverCities,
          });
      }

      // A category with no imported award history gets the seniority
      // heuristic — say so, loudly and first. The estimate is not backed by
      // this fleet's outcomes, and the percentile it uses was entered for
      // the pilot's own category, which may be a different fleet entirely.
      const reasoning =
        useHistoricalData && historicalData.length === 0
          ? [
              `No award history imported for ${bidPackage.base} ${bidPackage.aircraft} — this is a generic seniority-based estimate, not one backed by this fleet's outcomes. Your seniority percentile also describes your own category, not this one.`,
              ...holdProbabilityResult.reasoning,
            ]
          : holdProbabilityResult.reasoning;

      updates.push({
        id: pairing.id,
        holdProbability: holdProbabilityResult.probability,
        reasoning,
      });
    }

    // Bulk update via a single CASE-based UPDATE per batch. This collapses
    // thousands of round-trips to Neon into a handful of statements.
    const batchSize = 500;
    for (let i = 0; i < updates.length; i += batchSize) {
      const batch = updates.slice(i, i + batchSize);
      const stmt = buildHoldProbabilityBulkUpdate(batch);
      if (stmt) {
        await db.execute(stmt);
      }
    }

    console.log(
      `✅ Optimized recalculation completed: ${updates.length} pairings updated in ${Math.ceil(updates.length / batchSize)} batches`
    );
  } catch (error) {
    console.error('Error in optimized hold probability recalculation:', error);
    throw error;
  }
}

// Tracks in-flight recalculations per bid package so concurrent requests for
// the same package coalesce onto one run instead of racing separate batch
// UPDATEs against each other with different seniority values.
const inFlightRecalculations = new Map<number, Promise<void>>();

// Runs (and awaits) recalculation, serialized per bid package. Must be
// awaited by the caller before responding — a fire-and-forget
// `.then()` here never completes once the HTTP response is sent on a
// serverless runtime like Vercel, which kills the function immediately after.
async function recalculateHoldProbabilitiesSerialized(
  bidPackageId: number,
  seniorityPercentile: number,
  seniorityNumber?: number
): Promise<void> {
  const existing = inFlightRecalculations.get(bidPackageId);
  if (existing) {
    await existing;
  }

  const run = recalculateHoldProbabilitiesOptimized(
    bidPackageId,
    seniorityPercentile,
    seniorityNumber
  ).finally(() => {
    if (inFlightRecalculations.get(bidPackageId) === run) {
      inFlightRecalculations.delete(bidPackageId);
    }
  });

  inFlightRecalculations.set(bidPackageId, run);
  await run;
}

// Configure multer for file uploads - use memory storage for serverless
const upload = multer({
  storage: multer.memoryStorage(), // Use memory storage instead of disk for Vercel
  fileFilter: (req, file, cb) => {
    if (file.mimetype === 'application/pdf' || file.mimetype === 'text/plain') {
      cb(null, true);
    } else {
      cb(
        Object.assign(new Error('Only PDF and TXT files are allowed'), {
          code: 'INVALID_FILE_TYPE',
          status: 400,
        })
      );
    }
  },
  limits: {
    fileSize: 10 * 1024 * 1024, // 10MB limit
  },
});

// Configure multer for reasons report HTML uploads
const uploadReasonsReport = multer({
  storage: multer.memoryStorage(), // Use memory storage instead of disk for Vercel
  fileFilter: (req, file, cb) => {
    if (
      file.mimetype === 'text/html' ||
      /\.html?(\.gz)?$/i.test(file.originalname)
    ) {
      cb(null, true);
    } else {
      cb(
        Object.assign(
          new Error('Only HTML files are allowed for reasons reports'),
          {
            code: 'INVALID_FILE_TYPE',
            status: 400,
          }
        )
      );
    }
  },
  limits: {
    fileSize: 10 * 1024 * 1024, // 10MB limit
  },
});

function handleMulterUpload(
  middleware: (req: Request, res: Response, next: NextFunction) => void
) {
  return (req: Request, res: Response, next: NextFunction) => {
    middleware(req, res, error => {
      if (!error) {
        next();
        return;
      }

      if (error instanceof multer.MulterError) {
        if (error.code === 'LIMIT_FILE_SIZE') {
          sendApiError(
            res,
            413,
            'File is too large. Maximum upload size is 10 MB.',
            'FILE_TOO_LARGE'
          );
          return;
        }

        sendApiError(res, 400, error.message, 'UPLOAD_FAILED');
        return;
      }

      const uploadError = error as Error & {
        status?: number;
        code?: ApiErrorCode;
      };
      sendApiError(
        res,
        uploadError.status || 400,
        uploadError.message || 'Upload failed',
        uploadError.code || 'UPLOAD_FAILED'
      );
    });
  };
}

// Use the new circuit breaker-enabled database execution
const withDatabaseRetry = executeWithRetry;

export async function registerRoutes(app: Express) {
  app.use(accessControl());
  app.get('/api/access', (_req, res) => res.redirect('/'));
  // This deployment is single-user. IDs identify records, never grant access.
  app.use('/api', async (req, res, next) => {
    try {
      if (req.body?.userId !== undefined || req.query.userId !== undefined) {
        const primary = await storage.getPrimaryUser();
        const supplied = [req.body?.userId, req.query.userId].filter(
          id => id !== undefined
        );
        if (!primary || supplied.some(id => Number(id) !== primary.id)) {
          return res
            .status(403)
            .json({ message: 'Profile does not belong to this deployment' });
        }
      }
      next();
    } catch (error) {
      next(error);
    }
  });
  app.param('userId', async (req, res, next, value) => {
    try {
      const primary = await storage.getPrimaryUser();
      if (!primary || Number(value) !== primary.id)
        return res
          .status(403)
          .json({ message: 'Profile does not belong to this deployment' });
      next();
    } catch (error) {
      next(error);
    }
  });
  registerBidReviewRoutes(app);

  // Health check endpoint (enhanced for PWA Stage 7)
  app.head('/api/health', (req, res) => {
    res.status(200).end();
  });

  app.get('/api/health', async (req, res) => {
    try {
      const dbHealth = await getDatabaseHealth();

      res.status(dbHealth.connected ? 200 : 503).json({
        status: dbHealth.connected ? 'ok' : 'error',
        timestamp: new Date().toISOString(),
        uptime: process.uptime(),
        version: '1.2.0',
        environment: process.env.NODE_ENV || 'development',
        database: dbHealth.connected ? 'connected' : 'disconnected',
        circuitBreaker: dbHealth.circuitBreakerState,
        poolInfo: dbHealth.poolInfo,
        config: {
          hasDatabaseUrl: !!process.env.DATABASE_URL,
          port: process.env.PORT || '5000',
        },
      });
    } catch (error) {
      res.status(503).json({
        status: 'error',
        timestamp: new Date().toISOString(),
        uptime: process.uptime(),
        version: '1.2.0',
        environment: process.env.NODE_ENV || 'development',
        database: 'disconnected',
        error: error instanceof Error ? error.message : 'Unknown error',
      });
    }
  });

  // Seed database endpoint (development only)
  app.post('/api/seed', async (req, res) => {
    if (process.env.NODE_ENV === 'production') {
      return res.status(403).json({ message: 'Not available in production' });
    }
    try {
      await seedDatabase();
      res.json({ success: true, message: 'Database seeded successfully' });
    } catch (error) {
      console.error('Error seeding database:', error);
      res.status(500).json({ message: 'Failed to seed database' });
    }
  });

  // Get all bid packages
  app.get('/api/bid-packages', async (req, res) => {
    try {
      // Add cache control headers to prevent browser caching
      res.set({
        'Cache-Control': 'no-cache, no-store, must-revalidate',
        Pragma: 'no-cache',
        Expires: '0',
      });

      const packages = await withDatabaseRetry(async () => {
        return await storage.getBidPackages();
      });

      // Opportunistic sweep: a package can get stuck in 'processing' forever
      // if the server crashes or a serverless invocation is killed mid-parse.
      // There's no cron here, so catch it lazily on the list endpoint the
      // dashboard already polls, instead of leaving pilots staring at a
      // progress bar that will never move.
      const STUCK_PROCESSING_THRESHOLD_MS = 15 * 60 * 1000;
      const now = Date.now();
      for (const pkg of packages) {
        if (
          pkg.status === 'processing' &&
          now - new Date(pkg.uploadedAt).getTime() >
            STUCK_PROCESSING_THRESHOLD_MS
        ) {
          console.warn(
            `Bid package ${pkg.id} has been stuck in 'processing' for over 15 minutes — marking failed`
          );
          await storage.updateBidPackageStatus(pkg.id, 'failed');
          await storage.deletePairingsForBidPackage(pkg.id);
          pkg.status = 'failed';
        }
      }

      // Mark the most recent package as current (for UI display)
      const packagesWithCurrent = packages.map((pkg, index) => ({
        ...pkg,
        isCurrent: index === 0, // First one is most recent (ordered by uploadedAt desc)
      }));

      res.json(packagesWithCurrent);
    } catch (error) {
      console.error('Error fetching bid packages:', error);
      res.status(500).json({ error: 'Failed to fetch bid packages' });
    }
  });

  // Get single bid package by ID (used for polling status during upload)
  app.get('/api/bid-packages/:id', async (req, res) => {
    try {
      const bidPackageId = parseInt(req.params.id);
      if (isNaN(bidPackageId)) {
        return res.status(400).json({ error: 'Invalid bid package ID' });
      }

      res.set({
        'Cache-Control': 'no-cache, no-store, must-revalidate',
        Pragma: 'no-cache',
        Expires: '0',
      });

      const bidPackage = await storage.getBidPackage(bidPackageId);
      if (!bidPackage) {
        return res.status(404).json({ error: 'Bid package not found' });
      }

      res.json(bidPackage);
    } catch (error) {
      console.error('Error fetching bid package:', error);
      res.status(500).json({ error: 'Failed to fetch bid package' });
    }
  });

  // Delete a bid package and everything hanging off it (pairings,
  // favorites, calendar events, chat history). Bid-history award rows are
  // unlinked first — the linked_pairing_id FK would block pairing deletion
  // otherwise (same order the upload-time dedupe uses); they re-link on
  // the next matching upload.
  // Re-read every stored trip with the current parser, fixing trips an older
  // version read wrongly without re-uploading (trip ids, and so saved trips
  // and calendar entries, are unchanged).
  app.post('/api/bid-packages/reread', async (_req, res) => {
    try {
      const summary = await storage.rereadStoredTrips(block =>
        pdfParser.rereadBlock(block)
      );
      try {
        const { invalidatePairingContextCache } = await import('./ai/simpleAI');
        for (const pkg of summary.packages) {
          if (pkg.updated > 0) invalidatePairingContextCache(pkg.id);
        }
      } catch {
        // The coach cache refreshes on its own; never fail the re-read over it.
      }
      console.log(
        `Re-read ${summary.checked} trips: ${summary.updated} updated, ${summary.skipped} skipped`
      );
      res.json(summary);
    } catch (error) {
      console.error('Error re-reading stored trips:', error);
      sendApiError(
        res,
        500,
        'Could not re-read the stored trips. Nothing was changed for packages that failed.',
        'REREAD_FAILED'
      );
    }
  });

  app.delete('/api/bid-packages/:id', async (req, res) => {
    try {
      const bidPackageId = parseInt(req.params.id);
      if (isNaN(bidPackageId)) {
        return res.status(400).json({ error: 'Invalid bid package ID' });
      }
      const bidPackage = await storage.getBidPackage(bidPackageId);
      if (!bidPackage) {
        return res.status(404).json({ error: 'Bid package not found' });
      }
      // Only ids are needed to unlink history rows — full getPairings() rows
      // (fullTextBlock and all) were fetched just to be mapped to p.id.
      const pkgPairingIds = await db
        .select({ id: pairings.id })
        .from(pairings)
        .where(eq(pairings.bidPackageId, bidPackageId));
      if (pkgPairingIds.length > 0) {
        await db
          .update(bidHistory)
          .set({ linkedPairingId: null })
          .where(
            inArray(
              bidHistory.linkedPairingId,
              pkgPairingIds.map(p => p.id)
            )
          );
      }
      await storage.deleteBidPackage(bidPackageId);
      res.json({
        deleted: bidPackageId,
        pairings: pkgPairingIds.length,
        label: `${bidPackage.month} ${bidPackage.year} · ${bidPackage.base} ${bidPackage.aircraft}`,
      });
    } catch (error) {
      console.error('Error deleting bid package:', error);
      res.status(500).json({ error: 'Failed to delete bid package' });
    }
  });

  // Normalize month to uppercase 3-letter abbreviation for consistent matching
  const normalizeMonth = (month: string): string => {
    const upper = month.toUpperCase();
    const monthMap: Record<string, string> = {
      JANUARY: 'JAN',
      FEBRUARY: 'FEB',
      MARCH: 'MAR',
      APRIL: 'APR',
      MAY: 'MAY',
      JUNE: 'JUN',
      JULY: 'JUL',
      AUGUST: 'AUG',
      SEPTEMBER: 'SEP',
      OCTOBER: 'OCT',
      NOVEMBER: 'NOV',
      DECEMBER: 'DEC',
    };
    return monthMap[upper] || upper.substring(0, 3);
  };

  // Get data health stats (bid package and history counts)
  app.get('/api/data-health', async (req, res) => {
    try {
      // These aggregates are independent — run them concurrently instead of
      // paying five sequential Neon round-trips.
      const [packages, historyCount, linkedCount, pairingCounts, savedRows] =
        await Promise.all([
          storage.getBidPackages(),
          db.select({ count: sql<number>`count(*)::int` }).from(bidHistory),
          db
            .select({ count: sql<number>`count(*)::int` })
            .from(bidHistory)
            .where(sql`linked_pairing_id IS NOT NULL`),
          db
            .select({
              bidPackageId: pairings.bidPackageId,
              count: sql<number>`count(*)::int`,
            })
            .from(pairings)
            .groupBy(pairings.bidPackageId),
          // Saved trips and calendar entries on each package's trips, so the
          // pilot knows what deleting an old copy would remove.
          db.execute(sql`
            SELECT p.bid_package_id AS id, count(*)::int AS saved
            FROM (
              SELECT pairing_id FROM user_favorites
              UNION ALL
              SELECT pairing_id FROM user_calendar_events
              WHERE pairing_id IS NOT NULL
            ) s
            JOIN pairings p ON p.id = s.pairing_id
            GROUP BY p.bid_package_id`),
        ]);
      const pairingCountMap = new Map(
        pairingCounts.map(row => [row.bidPackageId, row.count])
      );
      const savedCountMap = new Map(
        (savedRows.rows as Array<{ id: number; saved: number }>).map(row => [
          Number(row.id),
          Number(row.saved),
        ])
      );
      const replaced = replacedPackages(packages);

      // All-months and reasons-report groupings are independent too.
      const [historyMonths, reasonsReports] = await Promise.all([
        db
          .select({
            month: bidHistory.month,
            year: bidHistory.year,
            count: sql<number>`count(*)::int`,
          })
          .from(bidHistory)
          .groupBy(bidHistory.month, bidHistory.year)
          .orderBy(sql`${bidHistory.year} DESC, ${bidHistory.month}`),
        db
          .select({
            month: bidHistory.month,
            year: bidHistory.year,
            base: bidHistory.base,
            aircraft: bidHistory.aircraft,
            count: sql<number>`count(*)::int`,
            linkedCount: sql<number>`count(linked_pairing_id)::int`,
          })
          .from(bidHistory)
          .groupBy(
            bidHistory.month,
            bidHistory.year,
            bidHistory.base,
            bidHistory.aircraft
          ),
      ]);

      // Create lookup map for reasons reports using normalized aircraft base type
      // Key format: MONTH-YEAR-BASE-AIRCRAFT_BASE_TYPE
      // Also track per-position details
      const reasonsMap = new Map<
        string,
        {
          count: number;
          linkedCount: number;
          positions: { position: string; count: number; linkedCount: number }[];
        }
      >();

      for (const r of reasonsReports) {
        const { baseType, position } = parseAircraftCode(r.aircraft);
        const key = `${normalizeMonth(r.month)}-${r.year}-${r.base}-${baseType}`;

        const existing = reasonsMap.get(key);
        if (existing) {
          existing.count += r.count;
          existing.linkedCount += r.linkedCount;
          if (position) {
            existing.positions.push({
              position: position === 'A' ? 'Captain' : 'First Officer',
              count: r.count,
              linkedCount: r.linkedCount,
            });
          }
        } else {
          reasonsMap.set(key, {
            count: r.count,
            linkedCount: r.linkedCount,
            positions: position
              ? [
                  {
                    position: position === 'A' ? 'Captain' : 'First Officer',
                    count: r.count,
                    linkedCount: r.linkedCount,
                  },
                ]
              : [],
          });
        }
      }

      // Get current package: the most recently uploaded completed package
      // (packages are already sorted by uploadedAt desc, so find first completed one)
      const currentPackage = packages.find(p => p.status === 'completed');
      const currentPackageId = currentPackage?.id;

      // Build enriched package list with reasons report status
      const enrichedPackages = packages.map(p => {
        const { baseType } = parseAircraftCode(p.aircraft);
        const key = `${normalizeMonth(p.month)}-${p.year}-${p.base}-${baseType}`;
        const reasons = reasonsMap.get(key);
        return {
          id: p.id,
          month: p.month,
          year: p.year,
          base: p.base,
          aircraft: p.aircraft,
          status: p.status,
          uploadedAt:
            p.uploadedAt instanceof Date
              ? p.uploadedAt.toISOString()
              : p.uploadedAt,
          isCurrent: p.id === currentPackageId,
          hasReasonsReport: !!reasons,
          reasonsReportCount: reasons?.count || 0,
          linkedRecords: reasons?.linkedCount || 0,
          pairingCount: pairingCountMap.get(p.id) || 0,
          positions: reasons?.positions || [],
          /** Newer upload of the same month that replaces this one. */
          replacedBy: replaced.get(p.id) ?? null,
          savedCount: savedCountMap.get(p.id) || 0,
        };
      });

      // Find months in history that don't have a corresponding bid package
      const packageMonthYears = new Set(
        packages.map(p => `${normalizeMonth(p.month)}-${p.year}`)
      );
      const missingPackageMonths = historyMonths
        .filter(
          h => !packageMonthYears.has(`${normalizeMonth(h.month)}-${h.year}`)
        )
        .sort(byPeriodNewestFirst);

      res.json({
        bidPackages: {
          total: packages.length,
          current: currentPackage
            ? `${currentPackage.month} ${currentPackage.year}`
            : null,
          statusCounts: packages.reduce<Record<string, number>>((acc, p) => {
            acc[p.status] = (acc[p.status] || 0) + 1;
            return acc;
          }, {}),
          list: enrichedPackages,
        },
        historicalRecords: {
          total: historyCount[0]?.count || 0,
          linkedToBidPackage: linkedCount[0]?.count || 0,
          unlinked:
            (historyCount[0]?.count || 0) - (linkedCount[0]?.count || 0),
          unlinkedMonths: missingPackageMonths.map(m => ({
            month: m.month,
            year: m.year,
            count: m.count,
          })),
        },
      });
    } catch (error) {
      console.error('Error fetching data health:', error);
      res.status(500).json({ error: 'Failed to fetch data health' });
    }
  });

  // Get bid package statistics (C/B ratio ranges, etc.)
  app.get('/api/bid-packages/:id/stats', async (req, res) => {
    try {
      const bidPackageId = parseInt(req.params.id);
      const stats = await storage.getBidPackageStats(bidPackageId);
      res.json(stats);
    } catch (error) {
      console.error('Error fetching bid package stats:', error);
      res.status(500).json({ error: 'Failed to fetch bid package stats' });
    }
  });

  app.get('/api/wide-schedules/validation', async (req, res) => {
    const parsed = z
      .object({
        bidPackageId: z.coerce.number().int().positive(),
        position: z.enum(['A', 'B']),
        seniorityNumber: z.coerce.number().int().positive(),
      })
      .safeParse(req.query);
    if (!parsed.success) {
      return sendApiError(
        res,
        400,
        'A bid package, seat, and valid seniority number are required.',
        'INVALID_QUERY'
      );
    }

    try {
      const bidPackage = await storage.getBidPackage(parsed.data.bidPackageId);
      if (!bidPackage) {
        return sendApiError(res, 404, 'Bid package not found.', 'NOT_FOUND');
      }
      const month = bidPackage.month.trim().slice(0, 3).toUpperCase();
      const base = bidPackage.base.trim().toUpperCase();
      const aircraft = parseAircraftCode(bidPackage.aircraft).baseType;
      let lines = await storage.getWideScheduleLines({
        month,
        year: bidPackage.year,
        base,
        aircraft,
        position: parsed.data.position,
      });
      const periodMatchesPackage = lines.length > 0;
      if (!periodMatchesPackage) {
        lines = await storage.getLatestWideScheduleLines({
          base,
          aircraft,
          position: parsed.data.position,
        });
      }
      const validation = buildWideScheduleValidation(
        lines,
        parsed.data.seniorityNumber,
        12,
        periodMatchesPackage
      );
      if (validation) return res.json(validation);

      return res.json({
        available: false,
        month,
        year: bidPackage.year,
        category: `${base} ${aircraft}${parsed.data.position}`,
      });
    } catch (error) {
      console.error('Wide schedule validation failed:', error);
      return sendApiError(
        res,
        500,
        'Could not compare this package with the wide schedule.',
        'WIDE_SCHEDULE_VALIDATION_FAILED'
      );
    }
  });

  /**
   * One pilot's line from a stored wide schedule, as calendar items with
   * trips linked to the matching bid-package pairing (by number and
   * departure date) when that package has been uploaded.
   */
  const wideLineForCalendar = async (
    category: {
      month: string;
      year: number;
      base: string;
      aircraft: string;
      position: 'A' | 'B';
    },
    seniority: number
  ) => {
    const lines = await storage.getWideScheduleLines(category);
    const line = lines.find(
      candidate => candidate.pilotSeniority === seniority
    );
    if (!line) return null;
    const events = (
      Array.isArray(line.events) ? line.events : []
    ) as WideScheduleEvent[];
    const monthNumber = periodMonthNumber(category.month);
    if (!monthNumber) return null;

    const fleet = parseAircraftCode(category.aircraft).baseType;
    const bidPackage = (await storage.getBidPackages())
      .filter(
        pkg =>
          pkg.status === 'completed' &&
          pkg.year === category.year &&
          periodMonthNumber(pkg.month) === monthNumber &&
          pkg.base === category.base &&
          parseAircraftCode(pkg.aircraft).baseType === fleet
      )
      .sort(
        (a, b) =>
          new Date(b.uploadedAt).getTime() - new Date(a.uploadedAt).getTime()
      )[0];
    const codes = [
      ...new Set(
        events
          .filter(event => event.type === 'pairing')
          .map(event => event.code)
      ),
    ];
    const candidates =
      bidPackage && codes.length > 0
        ? await db
            .select({
              id: pairings.id,
              pairingNumber: pairings.pairingNumber,
              effectiveDates: pairings.effectiveDates,
              operatingDows: pairings.operatingDows,
              exceptDates: pairings.exceptDates,
            })
            .from(pairings)
            .where(
              and(
                eq(pairings.bidPackageId, bidPackage.id),
                inArray(pairings.pairingNumber, codes)
              )
            )
        : [];
    const resolvePairingId = (code: string, day: number) => {
      const iso = `${category.year}-${String(monthNumber).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
      const sameNumber = candidates.filter(c => c.pairingNumber === code);
      const departingThatDay = sameNumber.find(c =>
        expandOperatingDates(
          {
            effectiveDates: c.effectiveDates,
            operatingDows: c.operatingDows as number[] | null,
            exceptDates: c.exceptDates as string[] | null,
          },
          { month: monthNumber, year: category.year }
        ).includes(iso)
      );
      return (
        departingThatDay?.id ??
        (sameNumber.length === 1 ? sameNumber[0].id : null)
      );
    };
    return {
      month: category.month,
      year: category.year,
      monthNumber,
      category: `${category.base} ${category.aircraft}${category.position}`,
      seniority,
      totalCreditHours: Number(line.totalCreditHours),
      daysOff: line.daysOff,
      bidPackageFound: Boolean(bidPackage),
      items: buildLineCalendarItems(events, resolvePairingId),
    };
  };

  // A pilot's own line from an uploaded wide schedule, for the calendar.
  app.get('/api/wide-schedules/line', async (req, res) => {
    const month = String(req.query.month ?? '').toUpperCase();
    const year = Number(req.query.year);
    const base = String(req.query.base ?? '').toUpperCase();
    const aircraft = String(req.query.aircraft ?? '').toUpperCase();
    const position = String(req.query.position ?? '').toUpperCase();
    const seniority = Number(req.query.seniority);
    if (
      !/^[A-Z]{3}$/.test(month) ||
      !Number.isInteger(year) ||
      !base ||
      !aircraft ||
      (position !== 'A' && position !== 'B') ||
      !Number.isInteger(seniority)
    ) {
      return sendApiError(res, 400, 'Invalid line request.', 'INVALID_INPUT');
    }
    try {
      const line = await wideLineForCalendar(
        { month, year, base, aircraft, position },
        seniority
      );
      if (!line) {
        return sendApiError(
          res,
          404,
          `No line for seniority ${seniority} on the ${base} ${aircraft}${position} ${month} ${year} wide schedule.`,
          'NOT_FOUND'
        );
      }
      res.json(line);
    } catch (error) {
      console.error('Wide line lookup failed:', error);
      return sendApiError(
        res,
        500,
        'Failed to read the wide schedule line.',
        'CALENDAR_FAILED'
      );
    }
  });

  app.post(
    '/api/wide-schedules/upload',
    handleMulterUpload(upload.single('wideSchedule')),
    async (req, res) => {
      try {
        if (!req.file) {
          return sendApiError(
            res,
            400,
            'No wide schedule PDF was uploaded.',
            'MISSING_FILE'
          );
        }
        if (
          req.file.mimetype !== 'application/pdf' ||
          req.file.buffer.subarray(0, 5).toString('latin1') !== '%PDF-'
        ) {
          return sendApiError(
            res,
            400,
            'Wide schedules must be valid PDF files.',
            'INVALID_FILE_TYPE'
          );
        }

        const parsed = await parseWideSchedulePdf(req.file.buffer);
        const stored = await storage.replaceWideScheduleLines(
          {
            month: parsed.month,
            year: parsed.year,
            base: parsed.base,
            aircraft: parsed.aircraft,
            position: parsed.position,
          },
          parsed.lines.map(line => ({
            month: parsed.month,
            year: parsed.year,
            base: parsed.base,
            aircraft: parsed.aircraft,
            position: parsed.position,
            pilotSeniority: line.pilotSeniority,
            sourceLabel: line.sourceLabel,
            totalCreditHours: line.totalCreditHours.toFixed(2),
            daysOff: line.daysOff,
            lineType: line.lineType,
            flags: line.flags,
            events: line.events,
          }))
        );
        // The pilot's own line (by profile seniority), so the upload can
        // offer to put training, reserve and trips on the calendar.
        let yourLine = null;
        try {
          const user = await storage.getPrimaryUser();
          if (user?.seniorityNumber) {
            yourLine = await wideLineForCalendar(
              {
                month: parsed.month,
                year: parsed.year,
                base: parsed.base,
                aircraft: parsed.aircraft,
                position: parsed.position,
              },
              user.seniorityNumber
            );
          }
        } catch (error) {
          console.warn('Could not prepare the uploader line:', error);
        }
        res.json({
          category: `${parsed.base} ${parsed.aircraft}${parsed.position}`,
          base: parsed.base,
          aircraft: parsed.aircraft,
          position: parsed.position,
          month: parsed.month,
          year: parsed.year,
          yourLine,
          linesStored: stored.length,
          regularLines: stored.filter(line => line.lineType === 'regular')
            .length,
          reserveLines: stored.filter(line => line.lineType === 'reserve')
            .length,
          openLines: stored.filter(line => line.lineType === 'open').length,
          privacy:
            'Pilot names and employee numbers were discarded before storage.',
        });
      } catch (error) {
        console.error('Wide schedule upload failed:', error);
        return sendApiError(
          res,
          400,
          error instanceof Error
            ? error.message
            : 'Could not parse the wide schedule.',
          'WIDE_SCHEDULE_PARSE_FAILED'
        );
      }
    }
  );

  // Upload bid package PDF
  app.post(
    '/api/upload',
    handleMulterUpload(upload.single('bidPackage')),
    async (req, res) => {
      try {
        if (!req.file) {
          return sendApiError(
            res,
            400,
            'No bid package file was uploaded.',
            'MISSING_FILE'
          );
        }

        // multer's fileFilter only checked the client-supplied mimetype header,
        // which is trivially spoofable. Sniff the actual PDF magic bytes for
        // anything claiming to be a PDF before handing it to the parser.
        if (
          req.file.mimetype === 'application/pdf' &&
          req.file.buffer.subarray(0, 5).toString('latin1') !== '%PDF-'
        ) {
          return sendApiError(
            res,
            400,
            'File does not appear to be a valid PDF.',
            'INVALID_FILE_TYPE'
          );
        }

        const { name, month, year, base, aircraft } = req.body;

        // Metadata is provisional until parsing. Uploading never deletes an
        // existing package or the favorites, calendar, and chat attached to it.
        const bidPackageData = insertBidPackageSchema.parse({
          name,
          month,
          year: parseInt(year),
          base,
          aircraft,
        });

        const bidPackage = await storage.createBidPackage(bidPackageData);

        // Parse file synchronously so processing completes before the serverless
        // function terminates. On Vercel, the runtime is killed once the response
        // is sent — background .then() chains never execute.
        let parseReport: ParseReport | undefined;
        let savedTripsMove: SavedTripsMove | undefined;
        try {
          parseReport = await pdfParser.parseFile(
            req.file.buffer,
            bidPackage.id,
            req.file.mimetype
          );
          console.log(
            `File parsing completed for bid package ${bidPackage.id}`
          );
          // Status is set to 'completed' inside parseFile() after all batch inserts finish

          // The coach memoizes this package's pairings + rendered prompt
          // block; a re-parse must not keep serving the old rows.
          try {
            const { invalidatePairingContextCache } = await import(
              './ai/simpleAI'
            );
            invalidatePairingContextCache(bidPackage.id);
          } catch {
            // Cache invalidation is best-effort; never fail an upload over it.
          }

          // Link any existing unlinked bid_history records to the new pairings
          try {
            // IMPORTANT: Fetch fresh bid package data from DB since parsing may have updated month/year/base/aircraft
            const freshBidPackage = await storage.getBidPackage(bidPackage.id);
            if (!freshBidPackage) {
              // Throw (not `return`) so this is caught by the enclosing
              // catch below and auto-linking is skipped as best-effort —
              // a bare `return` here previously exited the whole route
              // handler before the success response was sent, hanging the
              // client's upload request until it timed out.
              throw new Error(
                `Auto-linking: Could not find bid package ${bidPackage.id}`
              );
            }

            const fetchedPairings = await storage.getPairings(
              freshBidPackage.id
            );
            console.log(
              `Auto-linking: Found ${fetchedPairings.length} pairings for bid package ${freshBidPackage.id}`
            );

            if (fetchedPairings.length > 0) {
              // Find unlinked bid_history records that match this package
              const { baseType: pkgAircraftBase } = parseAircraftCode(
                freshBidPackage.aircraft
              );
              const pkgMonthNorm = normalizeMonth(freshBidPackage.month);
              console.log(
                `Auto-linking: Package criteria - month: ${pkgMonthNorm}, year: ${freshBidPackage.year}, base: ${freshBidPackage.base}, aircraft: ${pkgAircraftBase}`
              );

              // Get all unlinked history records
              const unlinkedRecords = await db
                .select()
                .from(bidHistory)
                .where(sql`linked_pairing_id IS NULL`);
              console.log(
                `Auto-linking: Found ${unlinkedRecords.length} unlinked bid_history records`
              );

              // Build a map of pairing numbers for fast lookup
              const pairingMap = new Map(
                fetchedPairings.map(p => [p.pairingNumber, p])
              );

              let linkedCount = 0;
              let matchingRecords = 0;
              // Group history record ids by target pairing so we can issue one
              // UPDATE per pairing instead of one per matched history record —
              // this loop can otherwise be hundreds of sequential round-trips
              // inside the synchronous upload request.
              const recordIdsByPairingId = new Map<number, number[]>();
              for (const record of unlinkedRecords) {
                const { baseType: histAircraftBase } = parseAircraftCode(
                  record.aircraft
                );
                const histMonthNorm = normalizeMonth(record.month);

                // Check if this record matches the bid package
                if (
                  histMonthNorm === pkgMonthNorm &&
                  record.year === freshBidPackage.year &&
                  record.base === freshBidPackage.base &&
                  histAircraftBase === pkgAircraftBase
                ) {
                  matchingRecords++;
                  // Find matching pairing by number
                  const matchingPairing = pairingMap.get(record.pairingNumber);
                  if (matchingPairing) {
                    const ids =
                      recordIdsByPairingId.get(matchingPairing.id) || [];
                    ids.push(record.id);
                    recordIdsByPairingId.set(matchingPairing.id, ids);
                  }
                }
              }

              for (const [pairingId, recordIds] of recordIdsByPairingId) {
                await db
                  .update(bidHistory)
                  .set({ linkedPairingId: pairingId })
                  .where(inArray(bidHistory.id, recordIds));
              }

              console.log(
                `Auto-linking: ${matchingRecords} records matched criteria, ${linkedCount} successfully linked`
              );

              // Uploads create a new version. Keep earlier packages and all of
              // their saved references; only explicit package deletion removes them.
            }
          } catch (linkError) {
            console.error(
              'Error linking existing bid_history records:',
              linkError
            );
          }

          // Saved trips and calendar entries on an earlier copy of this bid
          // month follow the pilot to the new one (best-effort: the upload
          // itself has succeeded either way).
          try {
            savedTripsMove = await storage.moveSavedTripsToNewVersion(
              bidPackage.id
            );
            if (savedTripsMove.favorites || savedTripsMove.calendar) {
              console.log(
                `Moved ${savedTripsMove.favorites} saved trips and ${savedTripsMove.calendar} calendar entries from packages ${savedTripsMove.fromPackageIds.join(', ')} to ${bidPackage.id}`
              );
            }
          } catch (moveError) {
            console.error(
              'Could not move saved trips to the new upload:',
              moveError
            );
          }
        } catch (parseError) {
          console.error(
            `File parsing failed for bid package ${bidPackage.id}:`,
            parseError
          );
          await storage.updateBidPackageStatus(bidPackage.id, 'failed');
          return sendApiError(
            res,
            500,
            'Failed to parse bid package PDF. Check that the file is a Delta PBS bid package PDF or TXT export.',
            'BID_PACKAGE_PARSE_FAILED'
          );
        }

        const moved =
          (savedTripsMove?.favorites ?? 0) + (savedTripsMove?.calendar ?? 0);
        res.json({
          success: true,
          bidPackage,
          parseReport,
          savedTripsMove,
          message: moved
            ? `Bid package processed. Moved ${savedTripsMove!.favorites} saved trip${savedTripsMove!.favorites === 1 ? '' : 's'} and ${savedTripsMove!.calendar} calendar entr${savedTripsMove!.calendar === 1 ? 'y' : 'ies'} to this copy.`
            : 'Bid package processed. Earlier versions and their saved work are preserved.',
        });
      } catch (error) {
        console.error('Error uploading bid package:', error);
        if (error instanceof z.ZodError) {
          sendApiError(
            res,
            400,
            'Invalid bid package upload details.',
            'INVALID_UPLOAD_DATA',
            error.errors
          );
        } else {
          sendApiError(
            res,
            500,
            'Failed to upload bid package.',
            'UPLOAD_FAILED'
          );
        }
      }
    }
  );

  // Upload reasons report (HTML)
  app.post(
    '/api/upload-reasons-report',
    handleMulterUpload(uploadReasonsReport.single('reasonsReport')),
    async (req, res) => {
      try {
        if (!req.file) {
          return sendApiError(
            res,
            400,
            'No Reasons Report file was uploaded.',
            'MISSING_FILE'
          );
        }

        console.log('Processing reasons report:', req.file.originalname);

        let htmlContent: string;
        try {
          htmlContent = await decodeReasonsUpload(
            req.file.buffer,
            req.file.originalname
          );
        } catch (error) {
          return sendApiError(
            res,
            400,
            (error as Error).message,
            'REASONS_PROCESSING_FAILED'
          );
        }
        const awards =
          await ReasonsReportParser.parseReasonsReportFromContent(htmlContent);

        // Extract metadata from HTML
        const metadata = ReasonsReportParser.extractMetadata(htmlContent);

        if (!metadata) {
          return sendApiError(
            res,
            400,
            'Could not extract base, aircraft, or month from the Reasons Report HTML. Check that this is a NAVBLUE Reasons Report export.',
            'REASONS_METADATA_FAILED'
          );
        }

        // Find the matching bid package to look up pairing details
        // Use normalized aircraft type for matching (A220 matches 220-A and 220-B)
        const allPackages = await storage.getBidPackages();
        const { baseType: metadataAircraftBase } = parseAircraftCode(
          metadata.aircraft
        );
        const matchingPackage = allPackages.find(pkg => {
          const { baseType: pkgAircraftBase } = parseAircraftCode(pkg.aircraft);
          return (
            normalizeMonth(pkg.month) === normalizeMonth(metadata.month) &&
            pkg.year === metadata.year &&
            pkg.base === metadata.base &&
            pkgAircraftBase === metadataAircraftBase
          );
        });

        // Get all pairings from the matching package for efficient lookup
        let packagePairings: Pairing[] = [];
        if (matchingPackage) {
          packagePairings = await storage.getPairings(matchingPackage.id);
          console.log(
            `Found matching bid package (ID: ${matchingPackage.id}) with ${packagePairings.length} pairings`
          );
        } else {
          console.log(
            `WARNING: No matching bid package found for ${metadata.base} ${metadata.aircraft} ${metadata.month} ${metadata.year}`
          );
          console.log(
            `Historical records will be stored without leg/layover data from package`
          );
        }

        // Create a map for fast pairing lookup
        const pairingMap = new Map<string, Pairing>();
        for (const p of packagePairings) {
          pairingMap.set(p.pairingNumber, p);
        }

        // Helper function to compute leg signature from flight segments
        const computeLegSignature = (segments: any[]): string => {
          if (!segments || segments.length === 0) return '';
          // Build sequence: departure -> arrival -> next departure -> ... -> final arrival
          const legs: string[] = [];
          for (let i = 0; i < segments.length; i++) {
            if (i === 0) {
              legs.push(segments[i].departure);
            }
            legs.push(segments[i].arrival);
          }
          return legs.join('-');
        };

        // Helper function to get turn destination for 1-day trips
        const getTurnDestination = (
          segments: any[],
          pairingDays: number
        ): string | null => {
          if (pairingDays !== 1 || !segments || segments.length === 0)
            return null;
          // For a turn, the destination is typically the furthest point from base
          // Usually the arrival of the first leg that's not a return
          const arrivals = segments.map((s: any) => s.arrival);
          const departures = segments.map((s: any) => s.departure);
          // The base is the first departure (and last arrival)
          const base = departures[0];
          // Find destinations that aren't the base
          const destinations = arrivals.filter((a: string) => a !== base);
          // Return unique destinations joined, or the first one
          const uniqueDests = [...new Set(destinations)];
          return uniqueDests.length > 0 ? uniqueDests.join('-') : null;
        };

        // Prepare the whole report before starting its atomic database write.
        const pane = ReasonsReportParser.parseReasonsPane(htmlContent);
        if (awards.length === 0 && pane.preferences.length === 0) {
          return sendApiError(
            res,
            400,
            'No awards or preference outcomes were found in this report.',
            'REASONS_PROCESSING_FAILED'
          );
        }
        const rowsToInsert: (typeof bidHistory.$inferInsert)[] = [];
        for (const award of awards) {
          try {
            // Create trip fingerprint
            const fingerprint =
              ReasonsReportParser.createTripFingerprint(award);

            // Total credit is optional in NAVBLUE exports and is sometimes
            // rendered as #N/A even when month credit is valid.
            const { creditHours, totalCredit } = parseReasonsCredits(
              award.pairingNumber,
              award.monthCredit,
              award.totalCredit
            );

            // Look up matching pairing from bid package
            const matchingPairing = pairingMap.get(award.pairingNumber);
            let linkedPairingId: number | null = null;
            let layoverCitiesFromPackage: string | null = null;
            let turnDestination: string | null = null;
            let legSignature: string | null = null;

            if (matchingPairing) {
              linkedPairingId = matchingPairing.id;

              // Extract layovers from pairing
              const layovers =
                typeof matchingPairing.layovers === 'string'
                  ? JSON.parse(matchingPairing.layovers)
                  : matchingPairing.layovers;
              if (Array.isArray(layovers) && layovers.length > 0) {
                layoverCitiesFromPackage = layovers
                  .map((l: any) => l.city)
                  .sort()
                  .join('-');
              }

              // Extract flight segments and compute signatures
              const segments =
                typeof matchingPairing.flightSegments === 'string'
                  ? JSON.parse(matchingPairing.flightSegments)
                  : matchingPairing.flightSegments;

              if (Array.isArray(segments)) {
                legSignature = computeLegSignature(segments);
                turnDestination = getTurnDestination(
                  segments,
                  matchingPairing.pairingDays || award.pairingDays
                );
              }

              // Update fingerprint with real data from package
              if (layoverCitiesFromPackage) {
                fingerprint.layoverCities = layoverCitiesFromPackage
                  .split('-')
                  .sort();
                fingerprint.layoverPattern = layoverCitiesFromPackage;
              }
            }

            rowsToInsert.push({
              pairingNumber: award.pairingNumber,
              month: metadata.month,
              year: metadata.year,
              base: metadata.base,
              aircraft: metadata.aircraft,
              juniorHolderSeniority: award.seniorityNumber,
              juniorHolderName: award.pilotName,
              juniorHolderEmployeeNumber: award.employeeNumber,
              awardType: award.awardType,
              pairingDays: award.pairingDays,
              creditHours: creditHours.toString(),
              totalCredit: totalCredit?.toString() ?? null,
              layoverCities: award.layoverCities,
              checkInDate: award.checkInDate,
              checkOutDate: award.checkOutDate,
              linkedPairingId,
              layoverCitiesFromPackage,
              turnDestination,
              legSignature,
              tripFingerprint: fingerprint,
              awardedAt: new Date(
                `${metadata.year}-${monthToNumber(metadata.month)}-01`
              ),
            });
          } catch (error) {
            throw new Error(`Unable to prepare award ${award.pairingNumber}`, {
              cause: error,
            });
          }
        }

        const {
          storedCount,
          refreshedCount,
          skippedCount,
          linkedCount,
          unlinkedCount,
          preferencesParsed,
        } = await persistReasonsImport({
          metadata,
          awards: rowsToInsert,
          preferences: pane.preferences.map(pref => ({
            month: metadata.month,
            year: metadata.year,
            base: metadata.base,
            aircraft: metadata.aircraft,
            pilotSeniorityNumber: pref.pilotSeniorityNumber,
            pilotEmployeeNumber: pref.pilotEmployeeNumber,
            preferenceNumber: pref.preferenceNumber,
            preferenceText: pref.preferenceText,
            outcome: pref.outcome,
            outcomeDetail: pref.outcomeDetail,
            awardedPairingNumbers: pref.awardedPairingNumbers,
            reportBanners: reviewBanners(pref, pane.banners),
          })),
        });
        // Invalidation happens only after the complete transaction commits.
        try {
          const { invalidateReasonsAggregateCache } = await import(
            './ai/simpleAI'
          );
          invalidateReasonsAggregateCache();
        } catch (error) {
          console.warn('Could not invalidate coach cache after import:', error);
        }

        res.json({
          success: true,
          message: `Reasons report processed: ${storedCount} new awards stored, ${refreshedCount} credits corrected, ${skippedCount} duplicates skipped, ${linkedCount} linked to bid package`,
          stats: {
            totalParsed: awards.length,
            stored: storedCount,
            refreshed: refreshedCount,
            skipped: skippedCount,
            preferencesParsed,
            linked: linkedCount,
            unlinked: unlinkedCount,
            base: metadata.base,
            aircraft: metadata.aircraft,
            month: metadata.month,
            year: metadata.year,
          },
          warning:
            unlinkedCount > 0 && linkedCount === 0
              ? `No matching bid package found for ${metadata.month} ${metadata.year}. Upload the bid package first for accurate leg/layover data.`
              : undefined,
        });
      } catch (error) {
        console.error('Error processing reasons report:', error);
        sendApiError(
          res,
          500,
          'Failed to process Reasons Report.',
          'REASONS_PROCESSING_FAILED'
        );
      }
    }
  );

  // Get list of uploaded reasons reports (summary by month/year/base/aircraft)
  app.get('/api/reasons-reports', async (req, res) => {
    try {
      // Get distinct reports with count of awards
      const reports = await db
        .select({
          month: bidHistory.month,
          year: bidHistory.year,
          base: bidHistory.base,
          aircraft: bidHistory.aircraft,
          count: sql<number>`count(*)::int`,
          uploadedAt: sql<Date>`max(${bidHistory.uploadedAt})`,
        })
        .from(bidHistory)
        .groupBy(
          bidHistory.month,
          bidHistory.year,
          bidHistory.base,
          bidHistory.aircraft
        );
      // Months are text, so SQL ordering was alphabetical (SEP before DEC).
      res.json(reports.sort(byPeriodNewestFirst));
    } catch (error) {
      console.error('Error fetching reasons reports:', error);
      res.status(500).json({ message: 'Failed to fetch reasons reports' });
    }
  });

  // Helper function to convert month name to number
  function monthToNumber(month: string): number {
    const months: Record<string, number> = {
      JAN: 1,
      FEB: 2,
      MAR: 3,
      APR: 4,
      MAY: 5,
      JUN: 6,
      JUL: 7,
      AUG: 8,
      SEP: 9,
      OCT: 10,
      NOV: 11,
      DEC: 12,
    };
    return months[month.toUpperCase()] || 1;
  }

  // Get pairings with optional filtering
  app.get('/api/pairings', async (req, res) => {
    try {
      if (!req.query.bidPackageId)
        return res.status(400).json({ error: 'bidPackageId is required' });
      const filters: Record<string, any> = { ...req.query };
      for (const key of [
        'bidPackageId',
        'creditMin',
        'creditMax',
        'blockMin',
        'blockMax',
        'tafbMin',
        'tafbMax',
        'holdProbabilityMin',
        'pairingDays',
        'pairingDaysMin',
        'pairingDaysMax',
        'efficiency',
        'seniorityPercentile',
      ]) {
        if (filters[key] !== undefined) filters[key] = Number(filters[key]);
      }
      res.set('Cache-Control', 'no-store');
      const result = await storage.getAllPairingsForBidPackage(filters as any);
      res.json(result.pairings);
    } catch (error) {
      console.error('Error fetching pairings:', error);
      res.status(500).json({ message: 'Failed to fetch pairings' });
    }
  });

  // Simulate a structured draft bid against a bid package (static first
  // pass - see server/lib/bidSimulator.ts for what is and is not modeled)
  app.post('/api/bid/simulate', async (req, res) => {
    try {
      const { bidPackageId, bid, alv, threshold, aircraftCategory, position } =
        req.body as {
          bidPackageId: number;
          bid: DraftBid;
          alv?: number;
          threshold?: number;
          aircraftCategory?: 'narrowbody' | 'widebody';
          position?: 'A' | 'B';
        };
      if (!bidPackageId || !bid || !Array.isArray(bid.groups)) {
        return sendApiError(
          res,
          400,
          'bidPackageId and bid.groups are required.',
          'INVALID_SIMULATION_REQUEST'
        );
      }
      const bidPackage = await storage.getBidPackage(bidPackageId);
      if (!bidPackage) {
        return sendApiError(res, 404, 'Bid package not found.', 'NOT_FOUND');
      }
      const packagePairings = await storage.getPairings(bidPackageId);
      const packageAlv =
        alv ??
        findBidCategoryParameters(
          bidPackage.alvTable,
          bidPackage.base,
          bidPackage.aircraft,
          position
        )?.alvHours ??
        (bidPackage.alvHours
          ? parseFloat(String(bidPackage.alvHours))
          : undefined);
      // Real credit window/threshold from the latest imported Reasons Report
      // (explicit request values still win).
      const realWindow = await storage.getCategoryCreditWindow(
        bidPackage.base,
        bidPackage.aircraft
      );
      const categoryParameters = findBidCategoryParameters(
        bidPackage.alvTable,
        bidPackage.base,
        bidPackage.aircraft,
        position
      );
      const packageWindow =
        categoryParameters?.lineConstructionMinHours !== undefined &&
        categoryParameters?.lineConstructionMaxHours !== undefined
          ? {
              windowMin: categoryParameters.lineConstructionMinHours,
              windowMax: categoryParameters.lineConstructionMaxHours,
            }
          : undefined;
      const { monthNameToNumber } = await import('./lib/bidSimulator');
      const result = simulateBid(bid, packagePairings, {
        alv: packageAlv,
        threshold: threshold ?? realWindow?.threshold,
        aircraftCategory,
        windowMin: packageWindow?.windowMin ?? realWindow?.windowMin,
        windowMax: packageWindow?.windowMax ?? realWindow?.windowMax,
        windowSource: packageWindow
          ? `the ${bidPackage.month} ${bidPackage.year} bid package`
          : realWindow
            ? `the ${realWindow.period} Reasons Report`
            : undefined,
        creditAllocations: categoryParameters?.carryOutCreditAllocations,
        periodMonth: monthNameToNumber(bidPackage.month) ?? undefined,
        periodYear: bidPackage.year ?? undefined,
      });
      res.json(result);
    } catch (error) {
      console.error('Error simulating bid:', error);
      res.status(500).json({ message: 'Failed to simulate bid' });
    }
  });

  // ---- Per-pilot bid preference profile (optimizer objective input) ----
  // Weights are learned from THAT pilot's own Reasons history and/or set
  // manually. Never seeded from another pilot's style.
  app.get('/api/bid-profile/:userId', async (req, res) => {
    try {
      const userId = parseInt(req.params.userId);
      if (Number.isNaN(userId)) {
        return res.status(400).json({ message: 'Invalid user id' });
      }
      const profile = await storage.getBidProfile(userId);
      if (!profile) {
        const { neutralProfile } = await import('./lib/profileLearner');
        return res.json({
          userId,
          weights: neutralProfile(),
          source: 'none',
          learnedFromPeriods: 0,
        });
      }
      res.json(profile);
    } catch (error) {
      console.error('Error fetching bid profile:', error);
      res.status(500).json({ message: 'Failed to fetch bid profile' });
    }
  });

  app.get('/api/pilot-bid-outcomes', async (req, res) => {
    try {
      const input = z
        .object({
          seniorityNumber: z.coerce.number().int().positive(),
          base: z.string().trim().toUpperCase().min(1).max(10),
          aircraft: z.string().trim().toUpperCase().min(1).max(50),
        })
        .parse(req.query);
      res.json(await storage.getLatestPilotOutcomes(input));
    } catch (error) {
      if (error instanceof z.ZodError) {
        return sendApiError(
          res,
          400,
          'Valid seniority number, base, and aircraft are required.',
          'INVALID_QUERY'
        );
      }
      console.error('Error fetching pilot bid outcomes:', error);
      sendApiError(
        res,
        500,
        'Failed to load bid outcomes.',
        'BID_OUTCOMES_FAILED'
      );
    }
  });

  app.put('/api/bid-profile/:userId', async (req, res) => {
    try {
      const userId = parseInt(req.params.userId);
      if (Number.isNaN(userId)) {
        return res.status(400).json({ message: 'Invalid user id' });
      }
      const { weights, employeeNumber } = req.body ?? {};
      if (!weights || typeof weights !== 'object') {
        return res.status(400).json({ message: 'weights object is required' });
      }
      const existing = await storage.getBidProfile(userId);
      const profile = await storage.upsertBidProfile(userId, {
        employeeNumber:
          typeof employeeNumber === 'string'
            ? employeeNumber
            : existing?.employeeNumber,
        weights,
        source: existing?.source === 'learned' ? 'mixed' : 'manual',
        learnedFromPeriods: existing?.learnedFromPeriods ?? 0,
      });
      res.json(profile);
    } catch (error) {
      console.error('Error saving bid profile:', error);
      res.status(500).json({ message: 'Failed to save bid profile' });
    }
  });

  app.post('/api/bid-profile/:userId/learn', async (req, res) => {
    try {
      const userId = parseInt(req.params.userId);
      if (Number.isNaN(userId)) {
        return res.status(400).json({ message: 'Invalid user id' });
      }
      const employeeNumber = String(req.body?.employeeNumber ?? '').trim();
      if (!employeeNumber) {
        return res.status(400).json({
          message:
            "employeeNumber is required — profiles learn only from that pilot's own history.",
        });
      }
      const { rows, periods } =
        await storage.getPilotPreferenceRows(employeeNumber);
      if (rows.length === 0) {
        return res.status(404).json({
          message: `No imported Reasons history found for employee ${employeeNumber}.`,
        });
      }
      const { learnProfile } = await import('./lib/profileLearner');
      const { weights, signals } = learnProfile(rows, periods);
      const profile = await storage.upsertBidProfile(userId, {
        employeeNumber,
        weights,
        source: 'learned',
        learnedFromPeriods: periods,
      });
      res.json({ ...profile, signals });
    } catch (error) {
      console.error('Error learning bid profile:', error);
      res.status(500).json({ message: 'Failed to learn bid profile' });
    }
  });

  // Generate an optimized draft bid from the pilot's profile + this
  // package. Objective comes entirely from the per-user profile (learned
  // and/or manual) plus request overrides — no built-in style.
  app.post('/api/optimize-bid', async (req, res) => {
    try {
      const { bidPackageId, userId, overrides, depth } = req.body ?? {};
      const pkgId = parseInt(String(bidPackageId));
      if (Number.isNaN(pkgId)) {
        return res.status(400).json({ message: 'bidPackageId is required' });
      }
      const bidPackage = await storage.getBidPackage(pkgId);
      if (!bidPackage) {
        return res.status(404).json({ message: 'Bid package not found' });
      }
      const pairingsList = await storage.searchPairings({
        bidPackageId: pkgId,
      });
      if (pairingsList.length === 0) {
        return res.status(400).json({ message: 'Bid package has no pairings' });
      }

      const uid = parseInt(String(userId));
      const profileRow = Number.isNaN(uid)
        ? undefined
        : await storage.getBidProfile(uid);
      const { neutralProfile } = await import('./lib/profileLearner');
      const weights = (profileRow?.weights as any) ?? neutralProfile();

      const user = Number.isNaN(uid) ? undefined : await storage.getUser(uid);
      const seniorityPercentile = await getAnalysisSeniority(user, bidPackage);
      const userPosition = user?.aircraft
        ?.toUpperCase()
        .match(/-?([AB])$/)?.[1];
      const categoryParameters = findBidCategoryParameters(
        bidPackage.alvTable,
        bidPackage.base,
        bidPackage.aircraft,
        userPosition
      );

      const [trends, realWindow] = await Promise.all([
        storage
          .getTrendsSummary(bidPackage.base, bidPackage.aircraft)
          .catch(() => null),
        storage
          .getCategoryCreditWindow(bidPackage.base, bidPackage.aircraft)
          .catch(() => null),
      ]);
      // Latest-period boundary per trip length as the reachability signal.
      const boundaryByDays = new Map<number, number>();
      for (const b of trends?.holdBoundaries ?? []) {
        if (b.juniorMostPercentile !== null) {
          boundaryByDays.set(b.pairingDays, b.juniorMostPercentile);
        }
      }
      const holdBoundaries = [...boundaryByDays.entries()].map(
        ([pairingDays, juniorMostPercentile]) => ({
          pairingDays,
          juniorMostPercentile,
        })
      );

      const { optimizeBid } = await import('./lib/bidOptimizer');
      const { simulateBid, monthNameToNumber } = await import(
        './lib/bidSimulator'
      );
      const optimized = optimizeBid(pairingsList, weights, {
        seniorityPercentile: seniorityPercentile ?? undefined,
        holdBoundaries,
        threshold: realWindow?.threshold ?? undefined,
        overrides,
        depth: ['auto', 'compact', 'deep'].includes(depth) ? depth : undefined,
      });
      const simulation = simulateBid(optimized.bid, pairingsList, {
        alv:
          categoryParameters?.alvHours ??
          (bidPackage.alvHours
            ? parseFloat(String(bidPackage.alvHours))
            : undefined),
        threshold: realWindow?.threshold,
        windowMin:
          categoryParameters?.lineConstructionMinHours ?? realWindow?.windowMin,
        windowMax:
          categoryParameters?.lineConstructionMaxHours ?? realWindow?.windowMax,
        windowSource:
          categoryParameters?.lineConstructionMinHours !== undefined &&
          categoryParameters?.lineConstructionMaxHours !== undefined
            ? `the ${bidPackage.month} ${bidPackage.year} bid package`
            : realWindow
              ? `the ${realWindow.period} Reasons Report`
              : undefined,
        creditAllocations: categoryParameters?.carryOutCreditAllocations,
        periodMonth: monthNameToNumber(bidPackage.month) ?? undefined,
        periodYear: bidPackage.year ?? undefined,
      });
      res.json({
        bid: optimized.bid,
        rationale: optimized.rationale,
        group1Completion: optimized.group1Completion,
        // Keep Home recommendations aligned with the exact ranking used to
        // name trips in Auto-draft. Junior pilots are ranked by fit × hold
        // reachability here, while `scored` remains available internally as
        // the complete profile-fit ordering.
        topScored: optimized.recommendations.slice(0, 25),
        simulation,
        profileSource: profileRow?.source ?? 'neutral',
      });
    } catch (error) {
      console.error('Error optimizing bid:', error);
      res.status(500).json({ message: 'Failed to optimize bid' });
    }
  });

  // Longitudinal category trends mined from imported Reasons Reports:
  // per-period contention, category size, and how junior each trip length
  // went (percentile of the junior-most holder).
  app.get('/api/trends', async (req, res) => {
    try {
      // Category, not just base: NYC 220-B history must never answer for
      // NYC 330. Both are required — a default would silently serve one
      // fleet's numbers for another.
      const base = String(req.query.base || '').trim();
      const aircraft = String(req.query.aircraft || '').trim();
      if (!base || !aircraft) {
        return res
          .status(400)
          .json({ message: 'base and aircraft are required' });
      }
      // Optional single-month filter (e.g. "AUG") — lets a pilot compare a
      // specific calendar month across years instead of the whole corpus.
      const monthFilter = req.query.month
        ? String(req.query.month).trim().slice(0, 3).toUpperCase()
        : null;

      const [{ periods, holdBoundaries, window }, availableMonths] =
        await Promise.all([
          storage.getTrendsSummary(base, aircraft, monthFilter ?? undefined),
          storage.getAvailableMonths(base, aircraft),
        ]);

      res.json({
        base,
        aircraft,
        month: monthFilter,
        // No imported Reasons Report for this category: the client shows an
        // explicit empty state instead of another fleet's numbers.
        hasHistory: periods.length > 0,
        availableMonths,
        periods,
        holdBoundaries,
        window,
      });
    } catch (error) {
      console.error('Error building trends:', error);
      res.status(500).json({ message: 'Failed to build trends' });
    }
  });

  // How pilots actually bid (preference text mining), not just outcomes:
  // type mix, bid complexity over time, most requested/avoided layover
  // cities, check-in time and station preferences, days-off patterns.
  app.get('/api/bid-patterns', async (req, res) => {
    try {
      const base = String(req.query.base || '').trim();
      const aircraft = String(req.query.aircraft || '').trim();
      if (!base || !aircraft) {
        return res
          .status(400)
          .json({ message: 'base and aircraft are required' });
      }
      const monthFilter = req.query.month
        ? String(req.query.month).trim().slice(0, 3).toUpperCase()
        : null;
      const [patterns, availableMonths] = await Promise.all([
        storage.getBidPatterns(base, aircraft, monthFilter ?? undefined),
        storage.getAvailableMonths(base, aircraft),
      ]);
      res.json({ base, month: monthFilter, availableMonths, ...patterns });
    } catch (error) {
      console.error('Error building bid patterns:', error);
      res.status(500).json({ message: 'Failed to build bid patterns' });
    }
  });

  // Render a structured draft bid to review-ready NAVBLUE preference text
  app.post('/api/bid/export', async (req, res) => {
    try {
      const { bid } = req.body as { bid: DraftBid };
      if (!bid || !Array.isArray(bid.groups)) {
        return sendApiError(
          res,
          400,
          'bid.groups is required.',
          'INVALID_EXPORT_REQUEST'
        );
      }
      res.json(exportBid(bid));
    } catch (error) {
      console.error('Error exporting bid:', error);
      res.status(500).json({ message: 'Failed to export bid' });
    }
  });

  // Explicit complete-dataset contract: pagination is not used by this endpoint.
  app.get('/api/bid-packages/:id/dataset', async (req, res) => {
    try {
      const id = Number(req.params.id);
      const percentile =
        req.query.seniorityPercentile === undefined
          ? undefined
          : Number(req.query.seniorityPercentile);
      if (
        !Number.isInteger(id) ||
        id < 1 ||
        (percentile !== undefined &&
          (!Number.isFinite(percentile) || percentile < 0 || percentile > 100))
      )
        return res.status(400).json({ message: 'Invalid dataset request' });
      const pkg = await storage.getBidPackage(id);
      if (!pkg)
        return res.status(404).json({ message: 'Bid package not found' });
      if (pkg.status !== 'completed')
        return res.status(409).json({ message: 'Bid package is not complete' });
      const result = await storage.getAllPairingsForBidPackage({
        bidPackageId: id,
        seniorityPercentile: percentile,
        compact: true,
      });
      res.json({
        ...result,
        pairings: result.pairings.map(
          ({ fullTextBlock, ...pairing }) => pairing
        ),
        schema: 1,
        complete: true,
        total: result.pairings.length,
      });
    } catch (error) {
      console.error('Dataset load failed:', error);
      res.status(500).json({ message: 'Failed to load pairing dataset' });
    }
  });

  // Pairing search endpoint
  app.post('/api/pairings/search', async (req, res) => {
    try {
      // Add cache control headers to prevent browser caching
      res.set({
        'Cache-Control': 'no-cache, no-store, must-revalidate',
        Pragma: 'no-cache',
        Expires: '0',
      });

      console.log('POST /api/pairings/search', { path: req.path });

      const {
        bidPackageId,
        sortBy = 'pairingNumber',
        sortOrder = 'asc',
        layoverLocations,
        ...filters
      } = req.body;

      if (!bidPackageId) {
        console.log('No bid package ID provided in search request');
        return res.status(400).json({
          message: 'Bid package ID is required',
          pairings: [],
          statistics: {
            likelyToHold: 0,
            highCredit: 0,
            ratioBreakdown: { excellent: 0, good: 0, average: 0, poor: 0 },
          },
        });
      }

      // Log only key filter knobs for debugging (only in debug mode)
      if (process.env.LOG_LEVEL === 'debug') {
        console.log('Search params:', {
          bidPackageId,
          sortBy,
          sortOrder,
          efficiency: (filters as any)?.efficiency,
          holdProbabilityMin: (filters as any)?.holdProbabilityMin,
          pairingDays: (filters as any)?.pairingDays,
          seniorityPercentile: (filters as any)?.seniorityPercentile,
          seniorityPercentage: (filters as any)?.seniorityPercentage,
        });
      }

      const percentile =
        filters.seniorityPercentile ?? filters.seniorityPercentage;
      if (
        percentile !== undefined &&
        (typeof percentile !== 'number' ||
          !Number.isFinite(percentile) ||
          percentile < 0 ||
          percentile > 100)
      ) {
        return res
          .status(400)
          .json({ message: 'Seniority percentile must be between 0 and 100' });
      }

      const result = await storage.getAllPairingsForBidPackage({
        bidPackageId,
        sortBy,
        sortOrder,
        layoverLocations,
        ...filters,
      });

      // Only log in debug mode to reduce noise
      if (process.env.LOG_LEVEL === 'debug') {
        console.log(`Found ${result.pairings.length} pairings`);
      }
      res.json(result);
    } catch (error) {
      console.error('Error searching pairings:', error);
      res.status(500).json({
        message: 'Failed to search pairings',
        pairings: [],
        statistics: {
          likelyToHold: 0,
          highCredit: 0,
          ratioBreakdown: { excellent: 0, good: 0, average: 0, poor: 0 },
        },
      });
    }
  });

  // Get specific pairing details
  app.get('/api/pairings/:id', async (req, res) => {
    try {
      const id = parseInt(req.params.id);
      const pairing = await storage.getPairing(id);

      if (!pairing) {
        return res.status(404).json({ message: 'Pairing not found' });
      }

      res.json(pairing);
    } catch (error) {
      console.error('Error fetching pairing:', error);
      res.status(500).json({ message: 'Failed to fetch pairing' });
    }
  });

  // Verify pairing by number endpoint
  app.get('/api/verify-pairing/:pairingNumber', async (req, res) => {
    try {
      const { pairingNumber } = req.params;
      const bidPackageId = req.query.bidPackageId
        ? parseInt(req.query.bidPackageId as string)
        : undefined;

      if (!bidPackageId) {
        const bidPackages = await storage.getBidPackages();
        if (bidPackages.length === 0) {
          return res.status(404).json({ message: 'No bid packages found' });
        }
        // Use most recent bid package
        const recentBidPackage = bidPackages[0];
        const allPairings = await storage.getPairings(recentBidPackage.id);
        const pairing = allPairings.find(
          p => p.pairingNumber === pairingNumber
        );

        if (!pairing) {
          return res.status(404).json({
            message: 'Pairing not found',
            pairingNumber,
            bidPackageId: recentBidPackage.id,
            totalPairings: allPairings.length,
            samplePairings: allPairings.slice(0, 10).map(p => p.pairingNumber),
          });
        }

        res.json({
          found: true,
          pairing,
          bidPackageId: recentBidPackage.id,
          verified: true,
        });
      } else {
        const allPairings = await storage.getPairings(bidPackageId);
        const pairing = allPairings.find(
          p => p.pairingNumber === pairingNumber
        );

        if (!pairing) {
          return res.status(404).json({
            message: 'Pairing not found',
            pairingNumber,
            bidPackageId,
            totalPairings: allPairings.length,
            samplePairings: allPairings.slice(0, 10).map(p => p.pairingNumber),
          });
        }

        res.json({
          found: true,
          pairing,
          bidPackageId,
          verified: true,
        });
      }
    } catch (error) {
      console.error('Error verifying pairing:', error);
      res.status(500).json({ message: 'Failed to verify pairing' });
    }
  });

  // Get bid history for a pairing (DEPRECATED - use /api/history/similar/:pairingId instead)
  app.get('/api/history/:pairingNumber', async (req, res) => {
    try {
      const { pairingNumber } = req.params;
      const history = await storage.getBidHistoryForPairing(pairingNumber);
      res.json(history);
    } catch (error) {
      console.error('Error fetching bid history:', error);
      res.status(500).json({ message: 'Failed to fetch bid history' });
    }
  });

  // Get similar historical pairings using fingerprint matching (CORRECT approach)
  app.get('/api/history/similar/:pairingId', async (req, res) => {
    try {
      const pairingId = parseInt(req.params.pairingId);

      // Get the pairing
      const pairing = await db
        .select()
        .from(pairings)
        .where(eq(pairings.id, pairingId))
        .limit(1);

      if (pairing.length === 0) {
        return res.status(404).json({ message: 'Pairing not found' });
      }

      const currentPairing = pairing[0];

      // Get bid package info for month/year
      const bidPackageResult = await db
        .select()
        .from(bidPackages)
        .where(eq(bidPackages.id, currentPairing.bidPackageId))
        .limit(1);

      const bidPackage = bidPackageResult[0];
      // Normalize month to 3-letter uppercase format (e.g., "January" -> "JAN")
      const rawMonth = bidPackage?.month || 'JAN';
      const currentMonth = rawMonth.substring(0, 3).toUpperCase();
      const currentYear = bidPackage?.year || new Date().getFullYear();

      // Ensure JSONB fields are properly parsed (Drizzle should do this, but be explicit)
      const parsedPairing = {
        ...currentPairing,
        layovers:
          typeof currentPairing.layovers === 'string'
            ? JSON.parse(currentPairing.layovers)
            : currentPairing.layovers,
        flightSegments:
          typeof currentPairing.flightSegments === 'string'
            ? JSON.parse(currentPairing.flightSegments)
            : currentPairing.flightSegments,
      };

      // Use the canonical fingerprint creation from HoldProbabilityCalculator
      const currentFingerprint =
        HoldProbabilityCalculator.createFingerprintFromPairing(parsedPairing);
      // Add actual credit hours to fingerprint for accurate comparison
      currentFingerprint.creditHours = parseFloat(
        currentPairing.creditHours?.toString() || '0'
      );

      // Extract layover info for display
      const layoverCities = Array.isArray(parsedPairing.layovers)
        ? parsedPairing.layovers.map((l: any) => l.city).sort()
        : [];
      const creditHours = parseFloat(
        currentPairing.creditHours?.toString() || '0'
      );
      const pairingDays = currentPairing.pairingDays || 1;

      // Compute turn destination for current pairing (for 1-day trip matching)
      let currentTurnDestination: string | null = null;
      let currentLegSignature: string | null = null;
      if (pairingDays === 1 && Array.isArray(parsedPairing.flightSegments)) {
        const segments = parsedPairing.flightSegments;
        // Compute leg signature
        const legs: string[] = [];
        for (let i = 0; i < segments.length; i++) {
          if (i === 0) legs.push(segments[i].departure);
          legs.push(segments[i].arrival);
        }
        currentLegSignature = legs.join('-');

        // Get turn destination (non-base airports)
        const base = segments[0]?.departure;
        const destinations = segments
          .map((s: any) => s.arrival)
          .filter((a: string) => a !== base);
        const uniqueDests = [...new Set(destinations)];
        currentTurnDestination =
          uniqueDests.length > 0 ? uniqueDests.join('-') : null;
      }

      // Compute layover pattern for current pairing (for multi-day trip matching)
      const currentLayoverPattern =
        layoverCities.length > 0 ? layoverCities.join('-') : 'none';

      // Fingerprint matching decides which trips are comparable, but only
      // WITHIN a fleet: a 330 pairing must never be explained by 220-B
      // awards, whose seniority numbers come from a different category
      // entirely. The pairing's own package supplies the category.
      // pairingDays is also pushed into SQL (the loop below discards
      // everything else, and pairing_days is NOT NULL) so a pairing-detail
      // view doesn't transfer the whole ~11k-row history table.
      const pairingPackage = await storage.getBidPackage(
        currentPairing.bidPackageId
      );
      const fleetBase = pairingPackage
        ? parseAircraftCode(pairingPackage.aircraft).baseType
        : null;
      // Base is a hard category boundary just like fleet (ATL awards say
      // nothing about NYC seniority), so push it into SQL too — it's also
      // the leading column of bid_history_base_aircraft_idx. Aircraft stays
      // a JS filter because it needs parseAircraftCode normalization
      // ("A220" vs "220-B").
      const historicalData = (
        await db
          .select()
          .from(bidHistory)
          .where(
            and(
              eq(bidHistory.pairingDays, pairingDays),
              ...(pairingPackage
                ? [eq(bidHistory.base, pairingPackage.base)]
                : [])
            )
          )
      ).filter(h =>
        fleetBase ? parseAircraftCode(h.aircraft).baseType === fleetBase : true
      );

      // Find similar matches using fingerprint comparison
      const matches: Array<{
        pairingNumber: string;
        month: string;
        year: number;
        juniorHolderSeniority: number;
        checkInDate?: string;
        similarity: number;
        confidence: string;
        breakdown: {
          layoverMatch: number;
          daysMatch: number;
          timeMatch: number;
          creditMatch: number;
          efficiencyMatch: number;
          seasonMatch: number;
        };
        historicalLayovers: string;
        historicalDays: number;
        historicalCredit: string;
      }> = [];

      for (const history of historicalData) {
        if (history.tripFingerprint) {
          // Parse historical fingerprint if it's a string (Drizzle may not auto-parse JSONB)
          let histFingerprint = history.tripFingerprint as any;
          if (typeof histFingerprint === 'string') {
            try {
              histFingerprint = JSON.parse(histFingerprint);
            } catch {
              continue; // Skip invalid fingerprints
            }
          }

          // CRITICAL: Override fingerprint values with authoritative record data
          // The stored fingerprint may have stale/incorrect values

          // 1. Override pairingDays with the authoritative record value (for days hard filter)
          // If authoritative value is null/undefined/0, skip this record entirely
          if (
            history.pairingDays !== undefined &&
            history.pairingDays !== null &&
            history.pairingDays > 0
          ) {
            histFingerprint.pairingDays = history.pairingDays;
          } else {
            // Skip records with unknown/invalid days - can't reliably match them
            continue;
          }

          // HARD FILTER: Skip records where days don't match
          // Days must be identical - a 3-day trip should only match other 3-day trips
          if (histFingerprint.pairingDays !== pairingDays) {
            continue; // Skip this historical record - days don't match
          }

          // 2. Override layoverCities/layoverPattern with authoritative record data
          // Always prefer database values over stale fingerprint values
          if (
            history.layoverCities !== undefined &&
            history.layoverCities !== null
          ) {
            // Parse layover cities from format like "IAD-15 SNA-18" to ["IAD", "SNA"]
            let parsedCities: string[] = [];
            if (
              typeof history.layoverCities === 'string' &&
              history.layoverCities.length > 0
            ) {
              parsedCities = history.layoverCities
                .split(/\s+/)
                .map(city => city.replace(/-\d+(\.\d+)?$/, '')) // Remove duration suffix
                .filter(city => city.length > 0);
            } else if (Array.isArray(history.layoverCities)) {
              parsedCities = history.layoverCities as string[];
            }

            // Always override - even with empty array to replace stale data
            histFingerprint.layoverCities = parsedCities.sort();
            histFingerprint.layoverPattern =
              parsedCities.length > 0 ? parsedCities.sort().join('-') : 'none';
          }

          // Ensure layoverCities is an array
          if (!Array.isArray(histFingerprint.layoverCities)) {
            histFingerprint.layoverCities = [];
          }

          // 3. Add actual credit hours for more accurate matching
          if (
            history.creditHours !== null &&
            history.creditHours !== undefined
          ) {
            histFingerprint.creditHours = parseFloat(
              history.creditHours.toString()
            );
          }

          // Check if this is the EXACT same pairing number from the same month/year
          const isSamePairing =
            history.pairingNumber === currentPairing.pairingNumber &&
            history.month === currentMonth &&
            history.year === currentYear;

          // For ONE-DAY TRIPS: Match by turn destination (the airports visited)
          // This allows matching turns to the same city across different months
          // e.g., a BOS turn in January should match a BOS turn in December
          if (pairingDays === 1) {
            // Get historical turn destination from the new field
            const histTurnDest = history.turnDestination;
            const histLegSig = history.legSignature;

            // If historical record has leg signature, match by that (most accurate)
            // Otherwise, if it has turn destination, match by that
            // If neither exists (old data without bid package), skip unless same pairing number in same month
            if (histLegSig && currentLegSignature) {
              // Exact leg sequence match
              if (histLegSig !== currentLegSignature) {
                continue; // Different leg sequence - not a match
              }
            } else if (histTurnDest && currentTurnDestination) {
              // Turn destination match
              if (histTurnDest !== currentTurnDestination) {
                continue; // Different destinations - not a match
              }
            } else if (!isSamePairing) {
              // No leg data available - only match if it's the exact same pairing from same month
              // This handles legacy data that wasn't linked to a bid package
              continue;
            }
          }

          // For MULTI-DAY TRIPS: Use layover cities from package if available
          if (pairingDays > 1 && history.layoverCitiesFromPackage) {
            // Override fingerprint with accurate layover data from bid package
            const packageLayovers = history.layoverCitiesFromPackage
              .split('-')
              .sort();
            histFingerprint.layoverCities = packageLayovers;
            histFingerprint.layoverPattern = packageLayovers.join('-');
          }

          let similarity: { score: number; confidence: string; breakdown: any };

          if (isSamePairing) {
            // SAME pairing number from same bid package = 100% exact match always
            // This is the actual historical version of this exact pairing
            similarity = {
              score: 100,
              confidence: 'exact',
              breakdown: {
                layoverMatch: 100,
                daysMatch: 100,
                timeMatch: 100,
                creditMatch: 100,
                efficiencyMatch: 100,
                seasonMatch: 100,
              },
            };
          } else {
            similarity = TripMatcher.calculateSimilarity(
              currentFingerprint,
              histFingerprint
            );
          }

          // Only include matches with >= 60% similarity
          if (similarity.score >= 60) {
            // Normalize layover cities for display (handle both string and array formats)
            // IMPORTANT: Sort alphabetically to match fingerprint comparison order
            let displayLayovers = '';
            if (history.layoverCities) {
              if (typeof history.layoverCities === 'string') {
                // Parse string format like "BOS-14 RDU-14" to just cities, then sort
                displayLayovers = history.layoverCities
                  .split(/\s+/)
                  .map(city => city.replace(/-\d+$/, ''))
                  .filter(city => city.length > 0)
                  .sort()
                  .join('-');
              } else if (Array.isArray(history.layoverCities)) {
                displayLayovers = (history.layoverCities as string[])
                  .sort()
                  .join('-');
              }
            }

            matches.push({
              pairingNumber: history.pairingNumber,
              month: history.month,
              year: history.year,
              juniorHolderSeniority: history.juniorHolderSeniority,
              checkInDate: history.checkInDate ?? undefined, // Include check-in date for grouping
              similarity: similarity.score,
              confidence: similarity.confidence,
              breakdown: similarity.breakdown,
              historicalLayovers: displayLayovers || 'None',
              historicalDays: history.pairingDays,
              historicalCredit: history.creditHours?.toString() || '0',
            });
          }
        }
      }

      // Group matches by pairing number + month + year
      // This consolidates multiple awards of the same pairing (different pilots/dates)
      const groupedMatches = new Map<
        string,
        {
          pairingNumber: string;
          month: string;
          year: number;
          similarity: number;
          confidence: string;
          breakdown: (typeof matches)[0]['breakdown'];
          historicalLayovers: string;
          historicalDays: number;
          historicalCredit: string;
          awards: Array<{ seniority: number; checkInDate?: string }>;
          isExactPairing: boolean; // True if same pairing number as current
        }
      >();

      for (const match of matches) {
        const key = `${match.pairingNumber}-${match.month}-${match.year}`;
        const existing = groupedMatches.get(key);

        if (existing) {
          // Add this award to the existing group
          existing.awards.push({
            seniority: match.juniorHolderSeniority,
            checkInDate: match.checkInDate,
          });
          // Keep the highest similarity score
          if (match.similarity > existing.similarity) {
            existing.similarity = match.similarity;
            existing.confidence = match.confidence;
            existing.breakdown = match.breakdown;
          }
        } else {
          // Create new group
          groupedMatches.set(key, {
            pairingNumber: match.pairingNumber,
            month: match.month,
            year: match.year,
            similarity: match.similarity,
            confidence: match.confidence,
            breakdown: match.breakdown,
            historicalLayovers: match.historicalLayovers,
            historicalDays: match.historicalDays,
            historicalCredit: match.historicalCredit,
            awards: [
              {
                seniority: match.juniorHolderSeniority,
                checkInDate: match.checkInDate,
              },
            ],
            isExactPairing:
              match.pairingNumber === currentPairing.pairingNumber,
          });
        }
      }

      // Convert to array and sort:
      // 1. Exact pairing number matches first (historical versions of THIS pairing)
      // 2. Then by similarity (highest first)
      // 3. Then by most recent (year/month)
      const sortedMatches = Array.from(groupedMatches.values()).sort((a, b) => {
        // Exact pairing matches come first
        if (a.isExactPairing && !b.isExactPairing) return -1;
        if (!a.isExactPairing && b.isExactPairing) return 1;

        // Then by similarity
        if (b.similarity !== a.similarity) return b.similarity - a.similarity;

        // Then by most recent
        if (b.year !== a.year) return b.year - a.year;
        const monthOrder = [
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
        return monthOrder.indexOf(b.month) - monthOrder.indexOf(a.month);
      });

      // Format for response - include individual awards with date+seniority pairs
      const formattedMatches = sortedMatches.slice(0, 10).map(m => {
        // Format individual awards with date and seniority paired together
        const formattedAwards = m.awards
          .map(a => {
            // Parse format like "12/20 Sat 07:25" to extract date and day of week
            const dateMatch = a.checkInDate?.match(
              /^(\d{2}\/\d{2})\s*(\w{3})?/
            );
            const date = dateMatch?.[1] || '';
            const dayOfWeek = dateMatch?.[2] || '';
            return {
              date,
              dayOfWeek,
              seniority: a.seniority,
              fullDate: a.checkInDate || '',
            };
          })
          .sort((a, b) => a.date.localeCompare(b.date)); // Sort by date

        // Still compute date range for summary badge
        const dates = formattedAwards.map(a => a.date).filter(Boolean);
        const dateRange =
          dates.length > 1
            ? `${dates[0]} - ${dates[dates.length - 1]}`
            : dates[0] || '';

        return {
          pairingNumber: m.pairingNumber,
          month: m.month,
          year: m.year,
          similarity: m.similarity,
          confidence: m.confidence,
          breakdown: m.breakdown,
          historicalLayovers: m.historicalLayovers,
          historicalDays: m.historicalDays,
          historicalCredit: m.historicalCredit,
          isExactPairing: m.isExactPairing,
          awardCount: m.awards.length,
          juniorHolderSeniority: Math.max(...m.awards.map(a => a.seniority)), // Most junior
          seniorHolderSeniority: Math.min(...m.awards.map(a => a.seniority)), // Most senior
          awards: formattedAwards, // Individual awards with date+seniority pairs
          dateRange, // e.g., "12/20 - 12/28" for multiple awards (for summary)
        };
      });

      res.json({
        currentPairing: {
          pairingNumber: currentPairing.pairingNumber,
          layovers: layoverCities.join('-') || 'None',
          days: pairingDays,
          credit: creditHours.toFixed(2),
        },
        similarMatches: formattedMatches,
      });
    } catch (error) {
      console.error('Error fetching similar bid history:', error);
      res.status(500).json({ message: 'Failed to fetch similar bid history' });
    }
  });

  app.get('/api/category-seniority/comparisons', async (req, res) => {
    const parsed = categorySeniorityInput.shape.seniorityNumber.safeParse(
      req.query.seniorityNumber
    );
    if (!parsed.success)
      return res.status(400).json({ error: 'Enter a valid seniority number.' });
    try {
      res.json({ categories: await getCategoryComparisons(parsed.data) });
    } catch (error) {
      console.error('Error comparing category seniority:', error);
      res
        .status(503)
        .json({ error: 'Category comparisons are temporarily unavailable.' });
    }
  });

  // Preview uses the same category calculation as saving the profile.
  app.get('/api/category-seniority', async (req, res) => {
    const parsed = categorySeniorityInput.safeParse(req.query);
    if (!parsed.success)
      return res.status(400).json({
        error: 'Enter a valid seniority number, base, aircraft and position.',
      });
    try {
      res.json({ categorySeniority: await getCategorySeniority(parsed.data) });
    } catch (error) {
      console.error('Error calculating category seniority:', error);
      res.status(503).json({
        error: 'Category seniority is temporarily unavailable. Please retry.',
      });
    }
  });

  // Calculate on the server rather than trusting a client-supplied percentage.
  app.post('/api/user', async (req, res) => {
    const parsed = categorySeniorityInput.safeParse(req.body);
    if (!parsed.success)
      return res.status(400).json({
        error: 'Enter a valid seniority number, base, aircraft and position.',
      });
    try {
      const input = parsed.data;
      const categorySeniority = await getCategorySeniority(input);
      const user = await storage.createOrUpdateUser({
        name: typeof req.body.name === 'string' ? req.body.name : undefined,
        seniorityNumber: input.seniorityNumber,
        // The current database stores whole percentages. Unknown categories use
        // the existing neutral fallback, explicitly disclosed in the profile.
        seniorityPercentile: categorySeniority
          ? Math.round(categorySeniority.percentile)
          : 50,
        base: input.base,
        // Persist seat in the existing category code (e.g. A220-B).
        aircraft: `${input.aircraft.replace(/-?[AB]$/, '')}-${input.position}`,
      });
      res.json({ ...publicUser(user), categorySeniority });
    } catch (error) {
      console.error('Error creating/updating user:', error);
      res.status(500).json({
        error: 'Could not calculate and save your profile. Please retry.',
      });
    }
  });

  // PIN linking is a convenience behind the deployment's access gate.
  app.post('/api/user/link-device', async (req, res) => {
    try {
      const { pin } = req.body;

      if (typeof pin !== 'string' || !/^\d{4,12}$/.test(pin)) {
        return res.status(400).json({ error: 'Missing pin' });
      }

      const user = await storage.getUserByPin(pin);

      if (!user) {
        return res.status(404).json({ error: 'Invalid PIN' });
      }

      res.json(publicUser(user));
    } catch (error) {
      console.error('Error linking device:', error);
      res.status(500).json({ error: 'Internal server error' });
    }
  });

  // Set or change the sync PIN used to link additional devices.
  app.patch('/api/user/pin', async (req, res) => {
    try {
      const { pin } = req.body;
      if (typeof pin !== 'string' || !/^\d{4,12}$/.test(pin))
        return res
          .status(400)
          .json({ error: 'PIN must contain 4 to 12 digits' });
      const primary = await storage.getPrimaryUser();
      if (!primary)
        return res.status(404).json({ error: 'Create a profile first' });
      const user = await storage.setSyncPin(primary.id, pin);
      res.json(publicUser(user));
    } catch (error) {
      console.error('Error setting sync pin:', error);
      res.status(500).json({ error: 'Internal server error' });
    }
  });

  // Recalculate hold probabilities with historical data
  app.post('/api/recalculate-probabilities', async (req, res) => {
    try {
      const { bidPackageId, seniorityPercentile, seniorityNumber } = req.body;

      const parsedPercentile = Number(seniorityPercentile);
      if (
        !bidPackageId ||
        seniorityPercentile === undefined ||
        Number.isNaN(parsedPercentile)
      ) {
        return res
          .status(400)
          .json({ error: 'Missing or invalid required fields' });
      }
      const parsedSeniorityNumber =
        seniorityNumber === undefined ? undefined : Number(seniorityNumber);
      if (
        parsedSeniorityNumber !== undefined &&
        Number.isNaN(parsedSeniorityNumber)
      ) {
        return res.status(400).json({ error: 'Invalid seniorityNumber' });
      }

      // Awaited (not fire-and-forget): on serverless platforms the function
      // is killed once the response is sent, so a detached background task
      // never finishes. Serialized per bid package to avoid concurrent runs
      // racing each other's batch UPDATEs.
      await recalculateHoldProbabilitiesSerialized(
        bidPackageId,
        parsedPercentile,
        parsedSeniorityNumber
      );

      res.json({ success: true, message: 'Recalculation completed' });
    } catch (error) {
      console.error('Error recalculating hold probabilities:', error);
      res.status(500).json({ error: 'Internal server error' });
    }
  });

  // Add pairing to favorites
  app.post('/api/favorites', async (req, res) => {
    try {
      const { userId, pairingId } = req.body;
      console.log('Adding favorite - userId:', userId, 'pairingId:', pairingId);

      if (!userId || !pairingId) {
        console.error('Missing required fields:', { userId, pairingId });
        return res.status(400).json({ message: 'Missing userId or pairingId' });
      }

      const favorite = await storage.addUserFavorite({ userId, pairingId });
      console.log('Favorite added successfully:', favorite);
      res.json(favorite);
    } catch (error) {
      console.error('Error adding favorite:', error);
      console.error('Error details:', {
        message: error instanceof Error ? error.message : 'Unknown error',
        stack: error instanceof Error ? error.stack : 'No stack trace',
        userId: req.body?.userId,
        pairingId: req.body?.pairingId,
      });
      res.status(500).json({
        message: 'Failed to add favorite',
        error:
          process.env.NODE_ENV === 'development'
            ? (error as Error).message
            : undefined,
      });
    }
  });

  // Remove pairing from favorites
  app.delete('/api/favorites', async (req, res) => {
    try {
      const { userId, pairingId } = req.body;
      await storage.removeUserFavorite(userId, pairingId);
      res.json({ success: true });
    } catch (error) {
      console.error('Error removing favorite:', error);
      res.status(500).json({ message: 'Failed to remove favorite' });
    }
  });

  // Get user favorites
  app.get('/api/favorites/:userId', async (req, res) => {
    try {
      const userId = parseInt(req.params.userId);
      const favorites = await storage.getUserFavorites(userId);
      res.json(favorites);
    } catch (error) {
      console.error('Error fetching favorites:', error);
      res.status(500).json({ message: 'Failed to fetch favorites' });
    }
  });

  // Calendar event endpoints
  app.post('/api/calendar', async (req, res) => {
    try {
      const { userId, pairingId, startDate, endDate, notes } = req.body;

      console.log('Calendar POST request:', {
        userId,
        pairingId,
        startDate,
        endDate,
        notes,
      });
      console.log(
        'Database connection status:',
        db ? 'Connected' : 'Not connected'
      );

      if (!userId || !pairingId || !startDate || !endDate) {
        console.error('Missing required fields:', {
          userId,
          pairingId,
          startDate,
          endDate,
        });
        return res.status(400).json({
          message:
            'Missing required fields: userId, pairingId, startDate, endDate',
        });
      }

      const event = await storage.addUserCalendarEvent({
        userId: parseInt(userId),
        pairingId: parseInt(pairingId),
        startDate: new Date(startDate),
        endDate: new Date(endDate),
        notes,
      });

      console.log('Calendar event created successfully:', event);
      res.json(event);
    } catch (error) {
      console.error('Error adding calendar event:', error);
      console.error('Error details:', {
        message: error instanceof Error ? error.message : 'Unknown error',
        stack: error instanceof Error ? error.stack : 'No stack trace',
        userId: req.body?.userId,
        pairingId: req.body?.pairingId,
        startDate: req.body?.startDate,
        endDate: req.body?.endDate,
      });
      res.status(500).json({
        message:
          error instanceof Error
            ? error.message
            : 'Failed to add calendar event',
        error:
          process.env.NODE_ENV === 'development'
            ? (error as Error).message
            : undefined,
      });
    }
  });

  // Remove pairing from calendar
  // Calendar entries that are not bid-package trips (training, reserve,
  // vacation, manual events). Trips keep using POST /api/calendar.
  const calendarEntrySchema = z.object({
    userId: z.coerce.number().int().positive(),
    kind: z.enum(CALENDAR_ENTRY_KINDS),
    title: z.string().trim().min(1).max(80),
    startDate: z.coerce.date(),
    endDate: z.coerce.date(),
    creditHours: z.coerce.number().min(0).max(999).nullable().optional(),
    notes: z.string().max(500).nullable().optional(),
  });
  app.post('/api/calendar/entries', async (req, res) => {
    const parsed = calendarEntrySchema.safeParse(req.body);
    if (!parsed.success) {
      return sendApiError(res, 400, 'Invalid calendar entry.', 'INVALID_INPUT');
    }
    if (parsed.data.endDate < parsed.data.startDate) {
      return sendApiError(
        res,
        400,
        'The end must be after the start.',
        'INVALID_INPUT'
      );
    }
    try {
      res.json(await storage.addCalendarActivity(parsed.data));
    } catch (error) {
      console.error('Error adding calendar entry:', error);
      return sendApiError(
        res,
        500,
        'Failed to add calendar entry.',
        'CALENDAR_FAILED'
      );
    }
  });

  app.delete('/api/calendar/entries/:eventId', async (req, res) => {
    const eventId = Number(req.params.eventId);
    const userId = Number(req.query.userId);
    if (!Number.isInteger(eventId) || !Number.isInteger(userId)) {
      return sendApiError(res, 400, 'Invalid calendar entry.', 'INVALID_INPUT');
    }
    try {
      const removed = await storage.removeCalendarEntry(userId, eventId);
      if (!removed) {
        return sendApiError(res, 404, 'Calendar entry not found.', 'NOT_FOUND');
      }
      res.json({ success: true });
    } catch (error) {
      console.error('Error removing calendar entry:', error);
      return sendApiError(
        res,
        500,
        'Failed to remove calendar entry.',
        'CALENDAR_FAILED'
      );
    }
  });

  app.delete('/api/calendar', async (req, res) => {
    try {
      const { userId, pairingId, eventId } = req.body;
      await storage.removeUserCalendarEvent(
        userId,
        pairingId,
        eventId === undefined ? undefined : Number(eventId)
      );
      res.json({ success: true });
    } catch (error) {
      console.error('Error removing calendar event:', error);
      res.status(500).json({ message: 'Failed to remove calendar event' });
    }
  });

  // Get user calendar events
  app.get('/api/calendar/:userId', async (req, res) => {
    try {
      const userId = parseInt(req.params.userId);
      const { startDate, endDate } = req.query;

      console.log(
        'Fetching calendar events for userId:',
        userId,
        'dateRange:',
        { startDate, endDate }
      );
      console.log(
        'Database connection status:',
        db ? 'Connected' : 'Not connected'
      );

      if (isNaN(userId)) {
        console.error('Invalid userId:', req.params.userId);
        return res.status(400).json({ message: 'Invalid userId' });
      }

      if (startDate && endDate) {
        // Use date range query
        const events = await storage.getUserCalendarEventsInRange(
          userId,
          new Date(startDate as string),
          new Date(endDate as string)
        );
        console.log('Calendar events found (date range):', events.length);
        res.json(events);
      } else {
        // Default query for all events
        const events = await storage.getUserCalendarEvents(userId);
        console.log('Calendar events found (all):', events.length);
        res.json(events);
      }
    } catch (error) {
      console.error('Error fetching calendar events:', error);
      console.error('Error details:', {
        message: error instanceof Error ? error.message : 'Unknown error',
        stack: error instanceof Error ? error.stack : 'No stack trace',
        userId: req.params.userId,
        startDate: req.query.startDate,
        endDate: req.query.endDate,
      });
      res.status(500).json({
        message: 'Failed to fetch calendar events',
        error:
          process.env.NODE_ENV === 'development'
            ? (error as Error).message
            : undefined,
      });
    }
  });

  // Get user calendar events for specific month/year
  app.get('/api/calendar/:userId/:month/:year', async (req, res) => {
    try {
      const userId = parseInt(req.params.userId);
      const month = parseInt(req.params.month);
      const year = parseInt(req.params.year);
      const events = await storage.getUserCalendarEventsForMonth(
        userId,
        month,
        year
      );
      res.json(events);
    } catch (error) {
      console.error('Error fetching calendar events for month:', error);
      res
        .status(500)
        .json({ message: 'Failed to fetch calendar events for month' });
    }
  });

  // Chat history endpoints
  app.get('/api/chat-history/:sessionId', async (req, res) => {
    try {
      const { sessionId } = req.params;
      const history = await storage.getChatHistory(sessionId);
      res.json(history);
    } catch (error) {
      console.error('Error fetching chat history:', error);
      res.status(500).json({ message: 'Failed to fetch chat history' });
    }
  });

  app.post('/api/chat-history', async (req, res) => {
    try {
      const {
        sessionId,
        userId,
        bidPackageId,
        messageType,
        content,
        messageData,
      } = req.body;
      const savedMessage = await storage.saveChatMessage({
        sessionId,
        userId: typeof userId === 'number' ? userId : undefined,
        bidPackageId,
        messageType,
        content,
        messageData,
      });
      res.json(savedMessage);
    } catch (error) {
      console.error('Error saving chat message:', error);
      res.status(500).json({ message: 'Failed to save chat message' });
    }
  });

  app.delete('/api/chat-history/:sessionId', async (req, res) => {
    try {
      const { sessionId } = req.params;
      await storage.clearChatHistory(sessionId);
      res.json({ success: true });
    } catch (error) {
      console.error('Error clearing chat history:', error);
      res.status(500).json({ message: 'Failed to clear chat history' });
    }
  });

  // List a pilot's past AI-coach conversation sessions, so a newly linked
  // device can see and reopen conversations started elsewhere.
  app.get('/api/chat-history/user/:userId/sessions', async (req, res) => {
    try {
      const userId = parseInt(req.params.userId);
      const sessions = await storage.getChatSessionsForUser(userId);
      res.json(sessions);
    } catch (error) {
      console.error('Error fetching chat sessions for user:', error);
      res.status(500).json({ message: 'Failed to fetch chat sessions' });
    }
  });

  // OpenAI Assistant API endpoint with hybrid token optimization
  app.post('/api/askAssistant', async (req, res) => {
    try {
      const { question, bidPackageId, sessionId } = req.body;

      if (!question || typeof question !== 'string') {
        return res.status(400).json({ message: 'Question is required' });
      }
      if (question.length > 4000) {
        return res.status(400).json({
          message: 'Question is too long — please ask something shorter.',
        });
      }

      // Extract bidPackageId from question if it contains "bid package #25" pattern
      const bidPackageMatch = question.match(/bid package #(\d+)/);
      let finalBidPackageId =
        bidPackageId ||
        (bidPackageMatch ? parseInt(bidPackageMatch[1]) : undefined);

      // If no bid package ID found, try to get the most recent one
      if (!finalBidPackageId) {
        const bidPackages = await storage.getBidPackages();
        if (bidPackages.length > 0) {
          finalBidPackageId = bidPackages[0].id;
          console.log(`Using most recent bid package ID: ${finalBidPackageId}`);
        }
      }

      // Use unified AI pipeline (replaces dual system)
      if (finalBidPackageId) {
        try {
          const { SimpleAI } = await import('./ai/simpleAI');
          const simpleAI = new SimpleAI(storage);

          // Get conversation history if sessionId provided. Capped to the
          // most recent messages — sending an ever-growing full transcript
          // on every message balloons token usage and cost as a session goes on.
          let conversationHistory: any[] = [];
          const MAX_HISTORY_MESSAGES = 8;
          if (sessionId) {
            const history = await storage.getChatHistory(sessionId);
            conversationHistory = history
              .slice(-MAX_HISTORY_MESSAGES)
              .map(msg => ({
                role: msg.messageType === 'user' ? 'user' : 'assistant',
                content: msg.content,
              }));
          }

          // The authenticated deployment owns one profile. Resolve it here so
          // every client gets the same learned weights and current seniority.
          const profile = await storage.getPrimaryUser();
          const result = await simpleAI.query({
            message: question,
            bidPackageId: finalBidPackageId,
            userId: profile?.id,
            seniorityPercentile: await getAnalysisSeniority(
              profile,
              finalBidPackageId
                ? await storage.getBidPackage(finalBidPackageId)
                : undefined
            ),
            conversationHistory,
          });

          res.json({
            reply: result.response,
            pairingNumbers: result.pairingNumbers,
          });
          return;
        } catch (unifiedError) {
          console.error('Unified AI failed:', unifiedError);

          // Graceful error handling
          if (
            unifiedError &&
            typeof unifiedError === 'object' &&
            'message' in unifiedError &&
            typeof (unifiedError as any).message === 'string'
          ) {
            const msg = (unifiedError as any).message as string;
            if (msg.includes('rate_limit_exceeded')) {
              res.json({
                reply:
                  "I'm experiencing high demand right now. Please try again in a moment.",
              });
              return;
            }
            if (msg.includes('context_length_exceeded')) {
              res.json({
                reply:
                  "This request is very large. Try narrowing your question (e.g., by day count or destination) and I'll go deeper.",
              });
              return;
            }
          }

          // Fall through to basic assistant
        }
      }

      // Final fallback to basic assistant
      const reply = await openaiAssistant.askPBSAssistant(question);
      res.json({ reply });
    } catch (error) {
      console.error('Error asking PBS Assistant:', error);
      res
        .status(500)
        .json({ message: 'Failed to get response from PBS Assistant' });
    }
  });

  // Database verification endpoint
  app.get('/api/verify-data', async (req, res) => {
    try {
      const verification = {} as Record<number, any>;
      const bidPackages = await storage.getBidPackages();

      for (const bidPackage of bidPackages) {
        const pairings = await storage.getPairings(bidPackage.id);
        const stats = await storage.getPairingStatsSummary(bidPackage.id);

        verification[bidPackage.id] = {
          bidPackage: {
            id: bidPackage.id,
            name: bidPackage.name,
            month: bidPackage.month,
            year: bidPackage.year,
            status: bidPackage.status,
          },
          pairings: {
            total: pairings.length,
            sample: pairings.slice(0, 5).map(p => ({
              pairingNumber: p.pairingNumber,
              creditHours: p.creditHours,
              blockHours: p.blockHours,
              pairingDays: p.pairingDays,
              holdProbability: p.holdProbability,
            })),
          },
          stats: {
            totalPairings: stats.totalPairings,
            avgCreditHours: stats.avgCreditHours.toFixed(2),
            avgBlockHours: stats.avgBlockHours.toFixed(2),
            avgPairingDays: stats.avgPairingDays.toFixed(1),
            dayDistribution: stats.dayDistribution,
          },
          dataIntegrity: {
            hasPairings: pairings.length > 0,
            hasValidCreditHours: pairings.filter(
              p => parseFloat(String(p.creditHours)) > 0
            ).length,
            hasValidBlockHours: pairings.filter(
              p => parseFloat(String(p.blockHours)) > 0
            ).length,
            hasValidPairingNumbers: pairings.filter(
              p => p.pairingNumber && p.pairingNumber.length > 0
            ).length,
            hasHoldProbabilities: pairings.filter(
              p => p.holdProbability !== null && p.holdProbability !== undefined
            ).length,
          },
        };
      }

      res.json({
        success: true,
        totalBidPackages: bidPackages.length,
        verification,
      });
    } catch (error) {
      console.error('Error verifying data:', error);
      res.status(500).json({ message: 'Failed to verify data' });
    }
  });

  // Get unique layover locations for a bid package
  app.get('/api/layover-locations', async (req, res) => {
    try {
      const bidPackageId = parseInt(req.query.bidPackageId as string);

      if (!bidPackageId) {
        return res.status(400).json({ error: 'bidPackageId is required' });
      }

      const pairingsList = await db
        .select({ layovers: pairings.layovers })
        .from(pairings)
        .where(eq(pairings.bidPackageId, bidPackageId));

      const uniqueLocations = new Set<string>();

      for (const p of pairingsList) {
        if (p.layovers && Array.isArray(p.layovers)) {
          for (const layover of p.layovers) {
            if (layover.city) {
              uniqueLocations.add(layover.city);
            }
          }
        }
      }

      res.json(Array.from(uniqueLocations).sort());
    } catch (error) {
      console.error('Error fetching layover locations:', error);
      res.status(500).json({ error: 'Failed to fetch layover locations' });
    }
  });

  // User calendar events
  app.get('/api/users/:userId/calendar', async (req, res) => {
    try {
      const userId = parseInt(req.params.userId);
      const { startDate, endDate } = req.query;

      const events = await db
        .select({
          id: userCalendarEvents.id,
          userId: userCalendarEvents.userId,
          pairingId: userCalendarEvents.pairingId,
          kind: userCalendarEvents.kind,
          title: userCalendarEvents.title,
          creditHours: userCalendarEvents.creditHours,
          startDate: userCalendarEvents.startDate,
          endDate: userCalendarEvents.endDate,
          notes: userCalendarEvents.notes,
          pairing: {
            id: pairings.id,
            pairingNumber: pairings.pairingNumber,
            route: pairings.route,
            creditHours: pairings.creditHours,
            blockHours: pairings.blockHours,
            tafb: pairings.tafb,
            checkInTime: pairings.checkInTime,
            pairingDays: pairings.pairingDays,
            layovers: pairings.layovers,
            flightSegments: pairings.flightSegments,
          },
        })
        .from(userCalendarEvents)
        .leftJoin(pairings, eq(userCalendarEvents.pairingId, pairings.id))
        .where(
          and(
            eq(userCalendarEvents.userId, userId),
            startDate
              ? gte(userCalendarEvents.endDate, new Date(startDate as string))
              : undefined,
            endDate
              ? lte(userCalendarEvents.startDate, new Date(endDate as string))
              : undefined
          )
        );

      res.json(events);
    } catch (error) {
      console.error('Error fetching calendar events:', error);
      res.status(500).json({ error: 'Failed to fetch calendar events' });
    }
  });

  app.delete('/api/users/:userId/calendar/:pairingId', async (req, res) => {
    try {
      const userId = parseInt(req.params.userId);
      const pairingId = parseInt(req.params.pairingId);
      // ?eventId= removes just that departure; without it, every entry for
      // the pairing (older clients).
      const eventId =
        req.query.eventId === undefined ? undefined : Number(req.query.eventId);
      if (eventId !== undefined && !Number.isInteger(eventId)) {
        return res.status(400).json({ error: 'Invalid eventId' });
      }

      await storage.removeUserCalendarEvent(userId, pairingId, eventId);

      res.json({ success: true });
    } catch (error) {
      console.error('Error removing from calendar:', error);
      res.status(500).json({ error: 'Failed to remove from calendar' });
    }
  });

  // User favorites
  app.get('/api/users/:userId/favorites', async (req, res) => {
    try {
      const userId = parseInt(req.params.userId);
      const favorites = await storage.getUserFavorites(userId);
      res.json(favorites);
    } catch (error) {
      console.error('Error fetching favorites:', error);
      res.status(500).json({ error: 'Failed to fetch favorites' });
    }
  });

  const httpServer = createServer(app);
  return httpServer;
}
