import type { SavedReasonsReport } from '../shared/bid-review';
import { getAnalysisSeniority } from './lib/category-seniority';
import { printedDurationMinutesSql } from './lib/duration-sql';
import { hashPin, verifyPin } from './lib/access-control';
import {
  users,
  bidPackages,
  pairings,
  bidHistory,
  reasonsReportPreferences,
  wideScheduleLines,
  userFavorites,
  chatHistory,
  userCalendarEvents,
  type User,
  type InsertUser,
  type BidPackage,
  type InsertBidPackage,
  type Pairing,
  type InsertPairing,
  type BidHistory,
  type InsertBidHistory,
  type ReasonsReportPreference,
  type InsertReasonsReportPreference,
  type WideScheduleLine,
  type InsertWideScheduleLine,
  type UserFavorite,
  type InsertUserFavorite,
  type ChatMessage,
  type InsertChatHistory,
  type ChatHistory,
  type UserCalendarEvent,
  type InsertUserCalendarEvent,
  userBidProfiles,
  type UserBidProfile,
  type CalendarEntryKind,
} from '../shared/schema';
import { db } from './db';
import {
  personalizeHoldProbabilities,
  pairingStatistics,
  type HoldPairing,
} from './lib/hold-probabilities';
import { percentileWithin } from './lib/empiricalHold';
import { pilotRosterCtes } from './lib/pilot-roster';
import { markActiveBidGroups } from './lib/bid-groups';
import type { OutcomeMetrics } from '../shared/report-selection-impact';
import { parseOutcomeMetrics } from './lib/outcome-metrics';
import { parseCategoryStanding } from './lib/category-standing';
import { parseAircraftCode, normalizedAircraftSqlExpr } from './lib/aircraft';
import { countOperatingInstances, monthNameToNumber } from './lib/bidSimulator';
import { ensureWideScheduleStorage } from './lib/wide-schedule-storage';
import { findSameDeparture } from './lib/calendar-events';
import {
  earlierVersionsOf,
  matchTripsAcrossVersions,
} from './lib/package-versions';
import { decideReread, type RereadTrip } from './lib/reread-trips';
import {
  eq,
  and,
  desc,
  asc,
  like,
  gte,
  lte,
  or,
  sql,
  isNull,
  inArray,
} from 'drizzle-orm';
// Helper functions for decimal field parsing
const parseDecimal = (value: any): number => parseFloat(String(value)) || 0;
const parseNullable = (value: any): number =>
  value !== null && value !== undefined ? parseFloat(String(value)) || 0 : 0;

/**
 * A pairing row minus the two columns the AI coach never reads:
 * `fullTextBlock` (raw PDF text) and `holdProbabilityReasoning`. Together
 * those are ~48% of the bytes of a full pairing row, and the coach path
 * (prompt context, simulator, optimizer, exporter) references neither —
 * only `flightSegments` is needed, for check-in station and redeye
 * derivation in bidOptimizer/bidSimulator.
 */
export type CoachPairing = Omit<
  Pairing,
  'fullTextBlock' | 'holdProbabilityReasoning'
>;

/** Per-package result of rereadStoredTrips. */
export interface RereadSummary {
  packages: Array<{
    id: number;
    month: string;
    year: number;
    base: string;
    aircraft: string;
    checked: number;
    updated: number;
    skipped: number;
  }>;
  checked: number;
  updated: number;
  skipped: number;
}

/** What moveSavedTripsToNewVersion moved, for the upload response. */
export interface SavedTripsMove {
  /** Earlier uploads of the same bid month that trips were moved from. */
  fromPackageIds: number[];
  favorites: number;
  calendar: number;
  /** Saved trips or calendar entries with no matching trip in the new copy. */
  unmatched: number;
}

export interface IStorage {
  // User operations
  getUser(id: number): Promise<User | undefined>;
  createUser(user: InsertUser): Promise<User>;
  createOrUpdateUser(userData: {
    name?: string;
    seniorityNumber: number;
    seniorityPercentile?: number;
    base: string;
    aircraft: string;
  }): Promise<User>;
  getUserBySeniority(seniorityNumber: number): Promise<User | undefined>;
  getPrimaryUser(): Promise<User | undefined>;
  getUserByPin(pin: string): Promise<User | undefined>;
  setSyncPin(userId: number, pin: string): Promise<User>;

  // Bid Package operations
  createBidPackage(bidPackage: InsertBidPackage): Promise<BidPackage>;
  getBidPackages(): Promise<BidPackage[]>;
  getBidPackage(id: number): Promise<BidPackage | undefined>;
  updateBidPackageStatus(id: number, status: string): Promise<void>;
  updateBidPackageInfo(
    id: number,
    data: {
      name?: string;
      month?: string;
      year?: number;
      base?: string;
      aircraft?: string;
      alvHours?: number;
      alvTable?: any;
      bidPeriodStart?: string;
      bidPeriodEnd?: string;
    }
  ): Promise<void>;
  deleteBidPackage(id: number): Promise<void>;
  moveSavedTripsToNewVersion(newPackageId: number): Promise<SavedTripsMove>;
  rereadStoredTrips(
    reread: (block: string) => RereadTrip | null
  ): Promise<RereadSummary>;
  deletePairingsForBidPackage(bidPackageId: number): Promise<void>;
  clearAllData(): Promise<void>;
  replaceWideScheduleLines(
    category: {
      month: string;
      year: number;
      base: string;
      aircraft: string;
      position: string;
    },
    lines: InsertWideScheduleLine[]
  ): Promise<WideScheduleLine[]>;
  getWideScheduleLines(category: {
    month: string;
    year: number;
    base: string;
    aircraft: string;
    position: string;
  }): Promise<WideScheduleLine[]>;
  getLatestWideScheduleLines(category: {
    base: string;
    aircraft: string;
    position: string;
  }): Promise<WideScheduleLine[]>;

  // Pairing operations
  createPairing(pairing: InsertPairing): Promise<Pairing>;
  createPairingsBatch(pairingsData: InsertPairing[]): Promise<Pairing[]>;
  countPairings(bidPackageId: number): Promise<number>;
  getPairings(bidPackageId?: number): Promise<Pairing[]>;
  getPairingsForCoach(bidPackageId: number): Promise<CoachPairing[]>;
  getPairing(id: number): Promise<Pairing | undefined>;
  getPairingByNumber(
    pairingNumber: string,
    bidPackageId?: number
  ): Promise<Pairing | undefined>;
  searchPairings(filters: {
    bidPackageId?: number;
    search?: string;
    rotationNumber?: string;
    creditMin?: number;
    creditMax?: number;
    blockMin?: number;
    blockMax?: number;
    tafb?: string;
    tafbMin?: number;
    tafbMax?: number;
    holdProbabilityMin?: number;
    pairingDays?: number;
    pairingDaysMin?: number;
    pairingDaysMax?: number;
    efficiency?: number; // Added for efficiency filter
  }): Promise<Pairing[]>;

  // Bid History operations
  createBidHistory(bidHistory: InsertBidHistory): Promise<BidHistory>;
  getBidHistoryForPairing(pairingNumber: string): Promise<BidHistory[]>;

  getBidReviewReports(): Promise<SavedReasonsReport[]>;
  getStoredBidReviewReport(report: SavedReasonsReport): Promise<{
    preferences: ReasonsReportPreference[];
    awards: BidHistory[];
  }>;

  // Reasons Report per-preference outcomes
  createReasonsReportPreferences(
    records: InsertReasonsReportPreference[]
  ): Promise<number>;
  getReasonsReportPreferences(filter?: {
    base?: string;
    aircraft?: string;
    limit?: number;
  }): Promise<ReasonsReportPreference[]>;
  getCategoryRosters(
    base: string,
    aircraft: string
  ): Promise<Map<string, number[]>>;
  getAvailableMonths(base: string, aircraft: string): Promise<string[]>;
  getTrendsSummary(
    base: string,
    aircraft: string,
    month?: string
  ): Promise<{
    periods: Array<{
      period: string;
      pilots: number;
      totalPrefs: number;
      honored: number;
      lostToSenior: number;
      categoryPilots: number | null;
      regularPilots: number | null;
      reservePilots: number | null;
    }>;
    holdBoundaries: Array<{
      period: string;
      pairingDays: number;
      juniorMostPercentile: number | null;
      awards: number;
    }>;
    window: {
      windowMin: number;
      windowMax: number;
      threshold: number;
      period: string;
    } | null;
  }>;
  getCategoryCreditWindow(
    base: string,
    aircraft: string
  ): Promise<{
    windowMin: number;
    windowMax: number;
    threshold: number;
    period: string;
  } | null>;
  getStrategyStats(
    base: string,
    aircraft: string,
    userPercentile: number
  ): Promise<{
    bandLow: number;
    bandHigh: number;
    periods: number;
    denialModePeriods: number;
    categories: Array<{
      category: string;
      total: number;
      honored: number;
      denied: number;
      producedAward: number;
      avgAwardDepth: number | null;
    }>;
  }>;
  getBidPatterns(
    base: string,
    aircraft: string,
    month?: string
  ): Promise<{
    typeMixByPeriod: Array<{
      period: string;
      award: number;
      avoid: number;
      preferOff: number;
      setCondition: number;
      other: number;
      totalPrefs: number;
      pilots: number;
      avgPrefsPerPilot: number;
      preferOffDays: number;
    }>;
    topRequestedLayovers: Array<{ city: string; count: number }>;
    topAvoidedLayovers: Array<{ city: string; count: number }>;
    earlyCheckInAvoidance: Array<{ hour: number; count: number }>;
    checkInStations: Array<{
      station: string;
      awarded: number;
      avoided: number;
    }>;
    daysOffPatterns: Array<{ days: number; count: number }>;
  }>;

  // User favorites
  addUserFavorite(favorite: InsertUserFavorite): Promise<UserFavorite>;
  removeUserFavorite(userId: number, pairingId: number): Promise<void>;
  getUserFavorites(userId: number): Promise<Pairing[]>;

  // Chat history
  saveChatMessage(message: InsertChatHistory): Promise<ChatMessage>;
  getChatHistory(sessionId: string): Promise<ChatMessage[]>;
  clearChatHistory(sessionId: string): Promise<void>;
  getChatSessionsForUser(
    userId: number
  ): Promise<{ sessionId: string; lastMessageAt: Date; preview: string }[]>;

  // Calendar events
  addUserCalendarEvent(
    event: InsertUserCalendarEvent
  ): Promise<UserCalendarEvent>;
  removeUserCalendarEvent(
    userId: number,
    pairingId: number,
    eventId?: number
  ): Promise<void>;
  addCalendarActivity(entry: {
    userId: number;
    kind: CalendarEntryKind;
    title: string;
    startDate: Date;
    endDate: Date;
    creditHours?: number | null;
    notes?: string | null;
  }): Promise<UserCalendarEvent>;
  removeCalendarEntry(userId: number, eventId: number): Promise<boolean>;
  getUserCalendarEvents(
    userId: number
  ): Promise<(UserCalendarEvent & { pairing: Pairing | null })[]>;
  getUserCalendarEventsForMonth(
    userId: number,
    month: number,
    year: number
  ): Promise<(UserCalendarEvent & { pairing: Pairing | null })[]>;
  getUserCalendarEventsInRange(
    userId: number,
    startDate: Date,
    endDate: Date
  ): Promise<(UserCalendarEvent & { pairing: Pairing | null })[]>;

  // Per-pilot bid preference profile (optimizer objective input)
  getBidProfile(userId: number): Promise<UserBidProfile | undefined>;
  upsertBidProfile(
    userId: number,
    profile: {
      employeeNumber?: string | null;
      weights: unknown;
      source: string;
      learnedFromPeriods?: number;
    }
  ): Promise<UserBidProfile>;
  /** A pilot's own preference rows across all imported periods, plus the
   * distinct period count — the learner's input. */
  getPilotPreferenceRows(employeeNumber: string): Promise<{
    rows: {
      preferenceText: string;
      outcome: string;
      month: string;
      year: number;
      groupActive?: boolean;
    }[];
    periods: number;
  }>;
  getLatestPilotOutcomes(input: {
    seniorityNumber: number;
    base: string;
    aircraft: string;
  }): Promise<{
    period: string | null;
    creditWindow: string | null;
    preAwards: string[];
    preferences: Array<
      {
        preferenceNumber: number;
        preferenceText: string;
        outcome: string;
        outcomeDetail: string | null;
        awardedPairingNumbers: string[];
        bidGroup?: string;
        groupActive?: boolean;
      } & OutcomeMetrics
    >;
  }>;
}

export class DatabaseStorage implements IStorage {
  async getUser(id: number): Promise<User | undefined> {
    const [user] = await db.select().from(users).where(eq(users.id, id));
    return user || undefined;
  }

  async createUser(insertUser: InsertUser): Promise<User> {
    const [user] = await db.insert(users).values(insertUser).returning();
    return user;
  }

  async createOrUpdateUser(userData: {
    name?: string;
    seniorityNumber: number;
    seniorityPercentile?: number;
    base: string;
    aircraft: string;
  }): Promise<User> {
    // This app is single-user: identity is the one canonical row (by id),
    // never a lookup by seniorityNumber, which changes every bid month.
    const existingUser = await this.getPrimaryUser();

    if (existingUser) {
      // Update existing user - only update fields that are provided
      const updateData: any = {
        seniorityNumber: userData.seniorityNumber,
        base: userData.base,
        aircraft: userData.aircraft,
        updatedAt: new Date(),
      };

      if (userData.name !== undefined) {
        updateData.name = userData.name;
      }

      if (userData.seniorityPercentile !== undefined) {
        updateData.seniorityPercentile = userData.seniorityPercentile;
      }

      const [updatedUser] = await db
        .update(users)
        .set(updateData)
        .where(eq(users.id, existingUser.id))
        .returning();
      return updatedUser;
    } else {
      // Create the one canonical user
      const newUserData: InsertUser = {
        seniorityNumber: userData.seniorityNumber,
        base: userData.base,
        aircraft: userData.aircraft,
        seniorityPercentile: userData.seniorityPercentile ?? 50, // Default to 50 if not provided
      };

      // Only add name if it's provided
      if (userData.name) {
        newUserData.name = userData.name;
      }

      return await this.createUser(newUserData);
    }
  }

  async getPrimaryUser(): Promise<User | undefined> {
    const [user] = await db.select().from(users).orderBy(users.id).limit(1);
    return user || undefined;
  }

  async getUserByPin(pin: string): Promise<User | undefined> {
    const user = await this.getPrimaryUser();
    if (!user?.syncPin || !(await verifyPin(pin, user.syncPin)))
      return undefined;
    // Upgrade legacy plaintext only after a successful authenticated link.
    if (!user.syncPin.startsWith('scrypt:'))
      return this.setSyncPin(user.id, pin);
    return user;
  }

  async setSyncPin(userId: number, pin: string): Promise<User> {
    const [updatedUser] = await db
      .update(users)
      .set({ syncPin: await hashPin(pin), updatedAt: new Date() })
      .where(eq(users.id, userId))
      .returning();
    return updatedUser;
  }

  async getUserBySeniority(seniorityNumber: number): Promise<User | undefined> {
    const [user] = await db
      .select()
      .from(users)
      .where(eq(users.seniorityNumber, seniorityNumber));
    return user || undefined;
  }

  async createBidPackage(bidPackage: InsertBidPackage): Promise<BidPackage> {
    const [newBidPackage] = await db
      .insert(bidPackages)
      .values(bidPackage)
      .returning();
    return newBidPackage;
  }

  async getBidPackages(): Promise<BidPackage[]> {
    return await db
      .select()
      .from(bidPackages)
      .orderBy(desc(bidPackages.uploadedAt));
  }

  async getBidPackage(id: number): Promise<BidPackage | undefined> {
    const [bidPackage] = await db
      .select()
      .from(bidPackages)
      .where(eq(bidPackages.id, id));
    return bidPackage || undefined;
  }

  async updateBidPackageStatus(id: number, status: string): Promise<void> {
    await db.update(bidPackages).set({ status }).where(eq(bidPackages.id, id));
  }

  async updateBidPackageInfo(
    id: number,
    data: {
      name?: string;
      month?: string;
      year?: number;
      base?: string;
      aircraft?: string;
      alvHours?: number;
      alvTable?: any;
      bidPeriodStart?: string;
      bidPeriodEnd?: string;
    }
  ): Promise<void> {
    const updateData: any = {};
    if (data.name !== undefined) {
      updateData.name = data.name;
    }
    if (data.month !== undefined) {
      updateData.month = data.month;
    }
    if (data.year !== undefined) {
      updateData.year = data.year;
    }
    if (data.base !== undefined) {
      updateData.base = data.base;
    }
    if (data.aircraft !== undefined) {
      updateData.aircraft = data.aircraft;
    }
    if (data.alvHours !== undefined) {
      updateData.alvHours = data.alvHours.toString();
    }
    if (data.bidPeriodStart !== undefined) {
      updateData.bidPeriodStart = data.bidPeriodStart;
    }
    if (data.bidPeriodEnd !== undefined) {
      updateData.bidPeriodEnd = data.bidPeriodEnd;
    }
    if (data.alvTable !== undefined) {
      updateData.alvTable = data.alvTable;
    }
    if (Object.keys(updateData).length === 0) {
      return;
    }
    await db.update(bidPackages).set(updateData).where(eq(bidPackages.id, id));
  }

  async replaceWideScheduleLines(
    category: {
      month: string;
      year: number;
      base: string;
      aircraft: string;
      position: string;
    },
    lines: InsertWideScheduleLine[]
  ): Promise<WideScheduleLine[]> {
    await ensureWideScheduleStorage();
    return db.transaction(async tx => {
      await tx
        .delete(wideScheduleLines)
        .where(
          and(
            eq(wideScheduleLines.month, category.month),
            eq(wideScheduleLines.year, category.year),
            eq(wideScheduleLines.base, category.base),
            eq(wideScheduleLines.aircraft, category.aircraft),
            eq(wideScheduleLines.position, category.position)
          )
        );
      if (lines.length === 0) return [];
      return tx.insert(wideScheduleLines).values(lines).returning();
    });
  }

  async getWideScheduleLines(category: {
    month: string;
    year: number;
    base: string;
    aircraft: string;
    position: string;
  }): Promise<WideScheduleLine[]> {
    await ensureWideScheduleStorage();
    return db
      .select()
      .from(wideScheduleLines)
      .where(
        and(
          eq(wideScheduleLines.month, category.month),
          eq(wideScheduleLines.year, category.year),
          eq(wideScheduleLines.base, category.base),
          eq(wideScheduleLines.aircraft, category.aircraft),
          eq(wideScheduleLines.position, category.position)
        )
      );
  }

  async getLatestWideScheduleLines(category: {
    base: string;
    aircraft: string;
    position: string;
  }): Promise<WideScheduleLine[]> {
    await ensureWideScheduleStorage();
    const matching = await db
      .select()
      .from(wideScheduleLines)
      .where(
        and(
          eq(wideScheduleLines.base, category.base),
          eq(wideScheduleLines.aircraft, category.aircraft),
          eq(wideScheduleLines.position, category.position)
        )
      )
      .orderBy(desc(wideScheduleLines.uploadedAt));
    const latest = matching[0];
    return latest
      ? matching.filter(
          line => line.month === latest.month && line.year === latest.year
        )
      : [];
  }

  // Removes any pairings already inserted for a bid package whose parse
  // failed partway through, without deleting the bid package row itself
  // (it stays visible in the UI with status 'failed').
  async deletePairingsForBidPackage(bidPackageId: number): Promise<void> {
    const pairingIds = await db
      .select({ id: pairings.id })
      .from(pairings)
      .where(eq(pairings.bidPackageId, bidPackageId));
    const pairingIdArray = pairingIds.map(p => p.id);

    if (pairingIdArray.length > 0) {
      await db
        .delete(userFavorites)
        .where(inArray(userFavorites.pairingId, pairingIdArray));
      await db
        .delete(userCalendarEvents)
        .where(inArray(userCalendarEvents.pairingId, pairingIdArray));
    }

    await db.delete(pairings).where(eq(pairings.bidPackageId, bidPackageId));
    console.log(
      `Deleted ${pairingIdArray.length} partial pairing(s) for failed bid package ${bidPackageId}`
    );
  }

  async deleteBidPackage(id: number): Promise<void> {
    // Delete associated data in the correct order (foreign key constraints)
    await db.delete(chatHistory).where(eq(chatHistory.bidPackageId, id));

    // Get all pairing IDs for this bid package
    const pairingIds = await db
      .select({ id: pairings.id })
      .from(pairings)
      .where(eq(pairings.bidPackageId, id));
    const pairingIdArray = pairingIds.map(p => p.id);

    // Delete user favorites that reference any of these pairings
    if (pairingIdArray.length > 0) {
      await db
        .delete(userFavorites)
        .where(inArray(userFavorites.pairingId, pairingIdArray));
      // Delete user calendar events that reference any of these pairings
      await db
        .delete(userCalendarEvents)
        .where(inArray(userCalendarEvents.pairingId, pairingIdArray));
    }

    await db.delete(pairings).where(eq(pairings.bidPackageId, id));
    await db.delete(bidPackages).where(eq(bidPackages.id, id));
    console.log(`Deleted bid package ${id} and all associated data`);
  }

  /**
   * After a bid package is uploaded again, point the pilot's saved trips and
   * calendar entries from earlier copies of the same month at the matching
   * trips in the new copy, so they show the corrected details. A trip already
   * saved (or the same departure already on the calendar) in the new copy is
   * merged rather than doubled. Trips with no match stay where they are, and
   * the earlier copies themselves are kept.
   */
  async moveSavedTripsToNewVersion(
    newPackageId: number
  ): Promise<SavedTripsMove> {
    const none: SavedTripsMove = {
      fromPackageIds: [],
      favorites: 0,
      calendar: 0,
      unmatched: 0,
    };
    const current = await this.getBidPackage(newPackageId);
    if (!current || current.status !== 'completed') return none;
    const earlier = earlierVersionsOf(current, await this.getBidPackages());
    if (earlier.length === 0) return none;
    const fromPackageIds = earlier.map(pkg => pkg.id);

    const tripKey = {
      id: pairings.id,
      pairingNumber: pairings.pairingNumber,
      effectiveDates: pairings.effectiveDates,
    };
    const [oldTrips, newTrips] = await Promise.all([
      db
        .select(tripKey)
        .from(pairings)
        .where(inArray(pairings.bidPackageId, fromPackageIds)),
      db
        .select(tripKey)
        .from(pairings)
        .where(eq(pairings.bidPackageId, newPackageId)),
    ]);
    const oldIds = oldTrips.map(trip => trip.id);
    if (oldIds.length === 0) return { ...none, fromPackageIds };
    const moves = matchTripsAcrossVersions(oldTrips, newTrips);
    const targets = Array.from(new Set(moves.values()));

    return db.transaction(async tx => {
      let favorites = 0;
      let calendar = 0;
      let unmatched = 0;

      const savedOld = await tx
        .select()
        .from(userFavorites)
        .where(inArray(userFavorites.pairingId, oldIds));
      const savedNew = targets.length
        ? await tx
            .select({
              userId: userFavorites.userId,
              pairingId: userFavorites.pairingId,
            })
            .from(userFavorites)
            .where(inArray(userFavorites.pairingId, targets))
        : [];
      const saved = new Set(savedNew.map(f => `${f.userId}:${f.pairingId}`));
      for (const favorite of savedOld) {
        const target = moves.get(favorite.pairingId);
        if (target === undefined) {
          unmatched++;
          continue;
        }
        const key = `${favorite.userId}:${target}`;
        if (saved.has(key)) {
          await tx
            .delete(userFavorites)
            .where(eq(userFavorites.id, favorite.id));
        } else {
          await tx
            .update(userFavorites)
            .set({ pairingId: target })
            .where(eq(userFavorites.id, favorite.id));
          saved.add(key);
        }
        favorites++;
      }

      const entriesOld = await tx
        .select()
        .from(userCalendarEvents)
        .where(inArray(userCalendarEvents.pairingId, oldIds));
      const entriesNew = targets.length
        ? await tx
            .select()
            .from(userCalendarEvents)
            .where(inArray(userCalendarEvents.pairingId, targets))
        : [];
      for (const entry of entriesOld) {
        const target = moves.get(entry.pairingId!);
        if (target === undefined) {
          unmatched++;
          continue;
        }
        const onCalendar = entriesNew.filter(
          other => other.userId === entry.userId && other.pairingId === target
        );
        if (findSameDeparture(onCalendar, entry.startDate)) {
          await tx
            .delete(userCalendarEvents)
            .where(eq(userCalendarEvents.id, entry.id));
        } else {
          await tx
            .update(userCalendarEvents)
            .set({ pairingId: target })
            .where(eq(userCalendarEvents.id, entry.id));
          entriesNew.push({ ...entry, pairingId: target });
        }
        calendar++;
      }

      return { fromPackageIds, favorites, calendar, unmatched };
    });
  }

  /**
   * Read every stored trip's report text again with the current parser and
   * update, in place, the legs, layovers, deadhead count and route of trips
   * an older parser got wrong. Trip ids don't change, so saved trips and
   * calendar entries stay attached. See lib/reread-trips for what is never
   * overwritten. The parser is passed in (storage can't import it).
   */
  async rereadStoredTrips(
    reread: (block: string) => RereadTrip | null
  ): Promise<RereadSummary> {
    const summary: RereadSummary = {
      packages: [],
      checked: 0,
      updated: 0,
      skipped: 0,
    };
    const packages = (await this.getBidPackages()).filter(
      pkg => pkg.status === 'completed'
    );
    for (const pkg of packages) {
      const trips = await db
        .select({
          id: pairings.id,
          pairingNumber: pairings.pairingNumber,
          flightSegments: pairings.flightSegments,
          layovers: pairings.layovers,
          deadheads: pairings.deadheads,
          route: pairings.route,
          fullTextBlock: pairings.fullTextBlock,
        })
        .from(pairings)
        .where(eq(pairings.bidPackageId, pkg.id));
      const updates: Array<{
        id: number;
        flightSegments: unknown[];
        layovers: unknown[];
        deadheads: number;
        route: string;
      }> = [];
      let skipped = 0;
      for (const trip of trips) {
        let parsed: RereadTrip | null = null;
        try {
          parsed = trip.fullTextBlock ? reread(trip.fullTextBlock) : null;
        } catch {
          parsed = null;
        }
        const decision = decideReread(trip, parsed);
        if (decision.kind === 'update')
          updates.push({ id: trip.id, ...decision });
        else if (decision.kind === 'skipped') skipped++;
      }
      if (updates.length > 0) {
        await db.transaction(async tx => {
          for (let i = 0; i < updates.length; i += 100) {
            const rows = updates
              .slice(i, i + 100)
              .map(
                u =>
                  sql`(${u.id}::int, ${JSON.stringify(u.flightSegments)}::jsonb, ${JSON.stringify(u.layovers)}::jsonb, ${u.deadheads}::int, ${u.route}::text)`
              );
            await tx.execute(sql`
              UPDATE pairings AS p
              SET flight_segments = v.flight_segments,
                  layovers = v.layovers,
                  deadheads = v.deadheads,
                  route = v.route
              FROM (VALUES ${sql.join(rows, sql`, `)})
                AS v(id, flight_segments, layovers, deadheads, route)
              WHERE p.id = v.id AND p.bid_package_id = ${pkg.id}`);
          }
        });
      }
      summary.packages.push({
        id: pkg.id,
        month: pkg.month,
        year: pkg.year,
        base: pkg.base,
        aircraft: pkg.aircraft,
        checked: trips.length,
        updated: updates.length,
        skipped,
      });
      summary.checked += trips.length;
      summary.updated += updates.length;
      summary.skipped += skipped;
    }
    return summary;
  }

  async clearAllData(): Promise<void> {
    await db.delete(chatHistory);
    await db.delete(userFavorites);
    await db.delete(wideScheduleLines);
    await db.delete(userCalendarEvents);
    await db.delete(bidHistory);
    await db.delete(pairings);
    await db.delete(bidPackages);
    console.log('All data cleared from database');
  }

  async createPairing(pairing: InsertPairing): Promise<Pairing> {
    const [newPairing] = await db.insert(pairings).values(pairing).returning();
    return newPairing;
  }

  async createPairingsBatch(pairingsData: InsertPairing[]): Promise<Pairing[]> {
    if (pairingsData.length === 0) {
      return [];
    }
    return await db.insert(pairings).values(pairingsData).returning();
  }

  /**
   * How many pairings are actually persisted for a package. Used to confirm
   * the inserts landed before a package is marked completed — parsing N
   * pairings and storing N are different claims, and only the second one is
   * what the pilot sees.
   */
  async countPairings(bidPackageId: number): Promise<number> {
    const [row] = await db
      .select({ n: sql<number>`count(*)::int` })
      .from(pairings)
      .where(eq(pairings.bidPackageId, bidPackageId));
    return Number(row?.n ?? 0);
  }

  async personalizePairings<T extends HoldPairing>(
    rows: T[],
    percentile?: number
  ): Promise<T[]> {
    if (rows.length === 0) return rows;
    const user = await this.getPrimaryUser();
    const results: T[] = [];
    for (const id of new Set(rows.map(p => p.bidPackageId))) {
      const bidPackage = await this.getBidPackage(id);
      if (!bidPackage) throw new Error('Bid package not found');
      const [history, rosters, numbers] = await Promise.all([
        user
          ? db
              .select()
              .from(bidHistory)
              .where(
                and(
                  eq(bidHistory.base, bidPackage.base),
                  sql`${sql.raw(normalizedAircraftSqlExpr('aircraft'))} = ${parseAircraftCode(bidPackage.aircraft).baseType}`
                )
              )
          : Promise.resolve([]),
        user
          ? this.getCategoryRosters(bidPackage.base, bidPackage.aircraft)
          : Promise.resolve(new Map<string, number[]>()),
        db
          .select({ pairingNumber: pairings.pairingNumber })
          .from(pairings)
          .where(eq(pairings.bidPackageId, id)),
      ]);
      const frequencies = new Map<string, number>();
      for (const p of numbers)
        frequencies.set(
          p.pairingNumber,
          (frequencies.get(p.pairingNumber) ?? 0) + 1
        );
      results.push(
        ...personalizeHoldProbabilities(
          rows.filter(p => p.bidPackageId === id),
          {
            user,
            percentile:
              percentile ?? (await getAnalysisSeniority(user, bidPackage)),
            bidPackage,
            history,
            rosters,
            frequencies,
          }
        )
      );
    }
    const byId = new Map(results.map(p => [p.id, p]));
    return rows.map(p => byId.get(p.id)!);
  }

  async getPairings(bidPackageId?: number): Promise<Pairing[]> {
    const rows = await db
      .select()
      .from(pairings)
      .where(bidPackageId ? eq(pairings.bidPackageId, bidPackageId) : undefined)
      .orderBy(asc(pairings.pairingNumber));
    return this.personalizePairings(rows);
  }

  /**
   * Pairings for the AI coach: every column except `fullTextBlock` and
   * `holdProbabilityReasoning`, which the coach path never reads but which
   * are ~48% of the transferred bytes (measured: 1,011 KB -> 526 KB for a
   * 322-pairing package). Runs on every chat message, so the saving is
   * per-message.
   */
  async getPairingsForCoach(bidPackageId: number): Promise<CoachPairing[]> {
    const rows = await db
      .select({
        id: pairings.id,
        bidPackageId: pairings.bidPackageId,
        pairingNumber: pairings.pairingNumber,
        effectiveDates: pairings.effectiveDates,
        route: pairings.route,
        creditHours: pairings.creditHours,
        blockHours: pairings.blockHours,
        tafb: pairings.tafb,
        fdp: pairings.fdp,
        payHours: pairings.payHours,
        sitEdpPay: pairings.sitEdpPay,
        carveouts: pairings.carveouts,
        checkInTime: pairings.checkInTime,
        operatingDows: pairings.operatingDows,
        exceptDates: pairings.exceptDates,
        deadheads: pairings.deadheads,
        layovers: pairings.layovers,
        flightSegments: pairings.flightSegments,
        holdProbability: pairings.holdProbability,
        pairingDays: pairings.pairingDays,
      })
      .from(pairings)
      .where(eq(pairings.bidPackageId, bidPackageId))
      .orderBy(asc(pairings.pairingNumber));
    return this.personalizePairings(rows);
  }

  async getPairing(id: number): Promise<Pairing | undefined> {
    const [pairing] = await db
      .select()
      .from(pairings)
      .where(eq(pairings.id, id));
    return pairing ? (await this.personalizePairings([pairing]))[0] : undefined;
  }

  async getPairingByNumber(
    pairingNumber: string,
    bidPackageId?: number
  ): Promise<Pairing | undefined> {
    const whereConditions = [eq(pairings.pairingNumber, pairingNumber)];

    if (bidPackageId) {
      whereConditions.push(eq(pairings.bidPackageId, bidPackageId));
    }

    const [pairing] = await db
      .select()
      .from(pairings)
      .where(and(...whereConditions));
    return pairing ? (await this.personalizePairings([pairing]))[0] : undefined;
  }

  async searchPairings(filters: {
    bidPackageId?: number;
    search?: string;
    rotationNumber?: string;
    creditMin?: number;
    creditMax?: number;
    blockMin?: number;
    blockMax?: number;
    tafb?: string;
    tafbMin?: number;
    tafbMax?: number;
    holdProbabilityMin?: number;
    pairingDays?: number;
    pairingDaysMin?: number;
    pairingDaysMax?: number;
    efficiency?: number; // Added for efficiency filter
  }): Promise<Pairing[]> {
    try {
      const conditions = [];

      // Always require bidPackageId for safety
      if (!filters.bidPackageId) {
        console.error('Bid package ID is required for pairing search');
        return [];
      }

      conditions.push(eq(pairings.bidPackageId, filters.bidPackageId));

      if (filters.search) {
        conditions.push(
          or(
            like(pairings.route, `%${filters.search}%`),
            like(pairings.pairingNumber, `%${filters.search}%`),
            like(pairings.effectiveDates, `%${filters.search}%`),
            like(pairings.fullTextBlock, `%${filters.search}%`)
          )
        );
      }

      if (filters.rotationNumber) {
        conditions.push(
          sql`${pairings.pairingNumber} ILIKE ${`%${filters.rotationNumber}%`}`
        );
      }

      if (filters.creditMin !== undefined) {
        conditions.push(
          sql`CAST(${pairings.creditHours} AS DECIMAL) >= ${filters.creditMin}`
        );
      }

      if (filters.creditMax !== undefined) {
        conditions.push(
          sql`CAST(${pairings.creditHours} AS DECIMAL) <= ${filters.creditMax}`
        );
      }

      if (filters.blockMin !== undefined) {
        conditions.push(
          sql`CAST(${pairings.blockHours} AS DECIMAL) >= ${filters.blockMin}`
        );
      }
      if (filters.blockMax !== undefined) {
        conditions.push(
          sql`CAST(${pairings.blockHours} AS DECIMAL) <= ${filters.blockMax}`
        );
      }

      if (filters.pairingDays !== undefined) {
        conditions.push(eq(pairings.pairingDays, filters.pairingDays));
      }

      // Note: preferredDaysOff filtering would need to be implemented
      // based on pairing start/end dates vs preferred days off
      // This would require additional logic to check if pairings
      // conflict with requested days off

      if (filters.pairingDaysMin !== undefined) {
        conditions.push(gte(pairings.pairingDays, filters.pairingDaysMin));
      }

      if (filters.pairingDaysMax !== undefined) {
        conditions.push(lte(pairings.pairingDays, filters.pairingDaysMax));
      }

      // TAFB filter: compare as minutes (handles 'HH:MM' format)
      // TAFB filter: compare as minutes, supports 'HH:MM' and decimal 'HH.MM'
      if (filters.tafbMin !== undefined) {
        conditions.push(
          sql`${printedDurationMinutesSql(sql`${pairings.tafb}`)} >= ${Math.round(filters.tafbMin * 60)}`
        );
      }
      if (filters.tafbMax !== undefined) {
        conditions.push(
          sql`${printedDurationMinutesSql(sql`${pairings.tafb}`)} <= ${Math.round(filters.tafbMax * 60)}`
        );
      }

      if (conditions.length > 0) {
        let results = await db
          .select()
          .from(pairings)
          .where(and(...conditions))
          .orderBy(asc(pairings.pairingNumber));

        // Apply efficiency filter (credit/block ratio) after database query
        if (filters.efficiency !== undefined) {
          results = results.filter(pairing => {
            const creditHours = parseFloat(pairing.creditHours.toString());
            const blockHours = parseFloat(pairing.blockHours.toString());
            const efficiency = blockHours > 0 ? creditHours / blockHours : 0;
            return efficiency >= filters.efficiency!;
          });
        }

        results = await this.personalizePairings(results);
        return results.filter(
          p =>
            filters.holdProbabilityMin === undefined ||
            (p.holdProbability ?? 0) >= filters.holdProbabilityMin
        );
      }

      return await db
        .select()
        .from(pairings)
        .orderBy(asc(pairings.pairingNumber));
    } catch (error) {
      console.error('Error in searchPairings:', error);
      // Rethrow instead of returning [] — a DB error should surface as a
      // failure, not be indistinguishable from "no pairings match."
      throw error;
    }
  }

  async getAllPairingsForBidPackage(filters: {
    bidPackageId: number;
    compact?: boolean;
    seniorityPercentile?: number;
    seniorityPercentage?: number;
    search?: string;
    rotationNumber?: string;
    creditMin?: number;
    creditMax?: number;
    blockMin?: number;
    blockMax?: number;
    tafbMin?: number;
    tafbMax?: number;
    holdProbabilityMin?: number;
    pairingDays?: number;
    pairingDaysMin?: number;
    pairingDaysMax?: number;
    efficiency?: number;
    layoverLocations?: string[];
    // PBS-native filters (NAVBLUE terms; see shared/pbsFilterLabels.ts)
    excludeLayoverCities?: string[];
    deadheadsMin?: number;
    deadheadsMax?: number;
    layoverCountMin?: number;
    layoverCountMax?: number;
    totalLayoverHoursMin?: number;
    totalLayoverHoursMax?: number;
    averageDailyCreditMin?: number;
    averageDailyCreditMax?: number;
    averageDailyBlockMin?: number;
    averageDailyBlockMax?: number;
    checkInHourMin?: number;
    checkInHourMax?: number;
    checkInStations?: string[];
    excludeCheckInStations?: string[];
    hasRedeye?: boolean;
    sortBy?: string;
    sortOrder?: 'asc' | 'desc';
  }): Promise<{
    pairings: Pairing[];
    statistics: {
      likelyToHold: number;
      highCredit: number;
      ratioBreakdown: {
        excellent: number;
        good: number;
        average: number;
        poor: number;
      };
    };
  }> {
    try {
      const conditions = [];

      if (!filters.bidPackageId) {
        console.error('Bid package ID is required for pairing search');
        return {
          pairings: [],
          statistics: {
            likelyToHold: 0,
            highCredit: 0,
            ratioBreakdown: { excellent: 0, good: 0, average: 0, poor: 0 },
          },
        };
      }

      conditions.push(eq(pairings.bidPackageId, filters.bidPackageId));

      // Apply all filter conditions
      if (filters.search) {
        conditions.push(
          or(
            like(pairings.route, `%${filters.search}%`),
            like(pairings.pairingNumber, `%${filters.search}%`),
            like(pairings.effectiveDates, `%${filters.search}%`),
            like(pairings.fullTextBlock, `%${filters.search}%`)
          )
        );
      }

      if (filters.rotationNumber) {
        conditions.push(
          sql`${pairings.pairingNumber} ILIKE ${`%${filters.rotationNumber}%`}`
        );
      }

      if (filters.creditMin !== undefined) {
        conditions.push(
          sql`CAST(${pairings.creditHours} AS DECIMAL) >= ${filters.creditMin}`
        );
      }

      if (filters.creditMax !== undefined) {
        conditions.push(
          sql`CAST(${pairings.creditHours} AS DECIMAL) <= ${filters.creditMax}`
        );
      }

      if (filters.blockMin !== undefined) {
        conditions.push(
          sql`CAST(${pairings.blockHours} AS DECIMAL) >= ${filters.blockMin}`
        );
      }

      if (filters.blockMax !== undefined) {
        conditions.push(
          sql`CAST(${pairings.blockHours} AS DECIMAL) <= ${filters.blockMax}`
        );
      }

      if (filters.pairingDays !== undefined) {
        conditions.push(eq(pairings.pairingDays, filters.pairingDays));
      }

      if (filters.pairingDaysMin !== undefined) {
        conditions.push(gte(pairings.pairingDays, filters.pairingDaysMin));
      }

      if (filters.pairingDaysMax !== undefined) {
        conditions.push(lte(pairings.pairingDays, filters.pairingDaysMax));
      }

      if (filters.tafbMin !== undefined) {
        conditions.push(
          sql`${printedDurationMinutesSql(sql`${pairings.tafb}`)} >= ${Math.round(filters.tafbMin * 60)}`
        );
      }
      if (filters.tafbMax !== undefined) {
        conditions.push(
          sql`${printedDurationMinutesSql(sql`${pairings.tafb}`)} <= ${Math.round(filters.tafbMax * 60)}`
        );
      }

      // Computed SQL expressions
      const efficiencyExpr = sql`(CAST(${pairings.creditHours} AS numeric) / NULLIF(CAST(${pairings.blockHours} AS numeric), 0))`;

      if (filters.efficiency !== undefined) {
        conditions.push(sql`${efficiencyExpr} >= ${filters.efficiency}`);
      }

      // Filter by layover locations if provided
      if (filters.layoverLocations && filters.layoverLocations.length > 0) {
        // Build the array literal for PostgreSQL
        const citiesArray = `{${filters.layoverLocations.map(c => `"${c}"`).join(',')}}`;
        conditions.push(
          sql`EXISTS (
            SELECT 1 FROM jsonb_array_elements(${pairings.layovers}) AS layover
            WHERE layover->>'city' = ANY(${citiesArray}::text[])
          )`
        );
      }

      // ---- PBS-native filters (NAVBLUE grammar; JS reference semantics in
      // server/lib/bidSimulator.ts toSimPairing/parseCheckInHour) ----------

      // Deadhead Legs — direct integer column
      if (filters.deadheadsMin !== undefined) {
        conditions.push(gte(pairings.deadheads, filters.deadheadsMin));
      }
      if (filters.deadheadsMax !== undefined) {
        conditions.push(lte(pairings.deadheads, filters.deadheadsMax));
      }

      // Number Of Layovers — guard non-array jsonb like maxLayoverMinutesExpr
      const layoverCountExpr = sql`
        jsonb_array_length(
          CASE WHEN jsonb_typeof(${pairings.layovers}) = 'array'
            THEN ${pairings.layovers}
            ELSE '[]'::jsonb
          END
        )`;
      if (filters.layoverCountMin !== undefined) {
        conditions.push(sql`${layoverCountExpr} >= ${filters.layoverCountMin}`);
      }
      if (filters.layoverCountMax !== undefined) {
        conditions.push(sql`${layoverCountExpr} <= ${filters.layoverCountMax}`);
      }

      // Total Layover Time — sum of "HH.MM" durations, in minutes (same
      // duration parsing as maxLayoverMinutesExpr below)
      const totalLayoverMinutesExpr = sql`
        COALESCE((
          SELECT SUM(
            CASE
              WHEN elem->>'duration' ~ '^[0-9]+\\.[0-9]{1,2}$' THEN
                (split_part(elem->>'duration', '.', 1)::int * 60 + split_part(elem->>'duration', '.', 2)::int)
              ELSE 0
            END
          )
          FROM jsonb_array_elements(
            CASE WHEN jsonb_typeof(${pairings.layovers}) = 'array'
              THEN ${pairings.layovers}
              ELSE '[]'::jsonb
            END
          ) AS elem
        ), 0)`;
      if (filters.totalLayoverHoursMin !== undefined) {
        conditions.push(
          sql`${totalLayoverMinutesExpr} >= ${Math.round(filters.totalLayoverHoursMin * 60)}`
        );
      }
      if (filters.totalLayoverHoursMax !== undefined) {
        conditions.push(
          sql`${totalLayoverMinutesExpr} <= ${Math.round(filters.totalLayoverHoursMax * 60)}`
        );
      }

      // Average Daily Credit / Block — hours ÷ pairing length
      const avgDailyCreditExpr = sql`(CAST(${pairings.creditHours} AS numeric) / NULLIF(${pairings.pairingDays}, 0))`;
      const avgDailyBlockExpr = sql`(CAST(${pairings.blockHours} AS numeric) / NULLIF(${pairings.pairingDays}, 0))`;
      if (filters.averageDailyCreditMin !== undefined) {
        conditions.push(
          sql`${avgDailyCreditExpr} >= ${filters.averageDailyCreditMin}`
        );
      }
      if (filters.averageDailyCreditMax !== undefined) {
        conditions.push(
          sql`${avgDailyCreditExpr} <= ${filters.averageDailyCreditMax}`
        );
      }
      if (filters.averageDailyBlockMin !== undefined) {
        conditions.push(
          sql`${avgDailyBlockExpr} >= ${filters.averageDailyBlockMin}`
        );
      }
      if (filters.averageDailyBlockMax !== undefined) {
        conditions.push(
          sql`${avgDailyBlockExpr} <= ${filters.averageDailyBlockMax}`
        );
      }

      // Layovers Not In — inverse of the layoverLocations EXISTS above
      if (
        filters.excludeLayoverCities &&
        filters.excludeLayoverCities.length > 0
      ) {
        const citiesArray = `{${filters.excludeLayoverCities.map(c => `"${c.toUpperCase()}"`).join(',')}}`;
        conditions.push(
          sql`NOT EXISTS (
            SELECT 1 FROM jsonb_array_elements(
              CASE WHEN jsonb_typeof(${pairings.layovers}) = 'array'
                THEN ${pairings.layovers}
                ELSE '[]'::jsonb
              END
            ) AS layover
            WHERE UPPER(layover->>'city') = ANY(${citiesArray}::text[])
          )`
        );
      }

      // Check-In Time (hour of day) — checkInTime formats: "10.35" (HH.MM),
      // "05:00", "0500", or a bare hour (mirrors parseCheckInHour)
      const checkInHourExpr = sql`
        (CASE
          WHEN ${pairings.checkInTime} ~ '^[0-9]{1,2}[.:][0-9]{2}$' THEN
            (regexp_replace(${pairings.checkInTime}, '[.:].*$', ''))::int
          WHEN ${pairings.checkInTime} ~ '^[0-9]{4}$' THEN
            LEFT(${pairings.checkInTime}, 2)::int
          WHEN ${pairings.checkInTime} ~ '^[0-9]+$' THEN
            LEAST(23, ${pairings.checkInTime}::int)
          ELSE NULL
        END)`;
      if (filters.checkInHourMin !== undefined) {
        conditions.push(sql`${checkInHourExpr} >= ${filters.checkInHourMin}`);
      }
      if (filters.checkInHourMax !== undefined) {
        conditions.push(sql`${checkInHourExpr} <= ${filters.checkInHourMax}`);
      }

      // Pairing Check-In Station — first flight segment's departure airport
      if (filters.checkInStations && filters.checkInStations.length > 0) {
        const stationsArray = `{${filters.checkInStations.map(s => `"${s.toUpperCase()}"`).join(',')}}`;
        conditions.push(
          sql`UPPER(${pairings.flightSegments}->0->>'departure') = ANY(${stationsArray}::text[])`
        );
      }

      // Check-In Station Not — inverse of checkInStations. A pairing with no
      // parseable first segment has no station to match, so it is kept (it
      // cannot be shown to check in at an excluded airport).
      if (
        filters.excludeCheckInStations &&
        filters.excludeCheckInStations.length > 0
      ) {
        const excludedArray = `{${filters.excludeCheckInStations.map(s => `"${s.toUpperCase()}"`).join(',')}}`;
        conditions.push(
          sql`(
            UPPER(${pairings.flightSegments}->0->>'departure') IS NULL
            OR UPPER(${pairings.flightSegments}->0->>'departure') <> ALL(${excludedArray}::text[])
          )`
        );
      }

      // Duty Is Redeye — any leg departing 22:00-04:59 (mirrors the
      // two-leading-digit hour parse in bidSimulator's hasRedeye)
      if (filters.hasRedeye !== undefined) {
        const redeyeExists = sql`EXISTS (
          SELECT 1 FROM jsonb_array_elements(
            CASE WHEN jsonb_typeof(${pairings.flightSegments}) = 'array'
              THEN ${pairings.flightSegments}
              ELSE '[]'::jsonb
            END
          ) AS seg
          WHERE seg->>'departureTime' ~ '^[0-9]{2}'
            AND (LEFT(seg->>'departureTime', 2)::int >= 22
              OR LEFT(seg->>'departureTime', 2)::int < 5)
        )`;
        conditions.push(
          filters.hasRedeye ? redeyeExists : sql`NOT ${redeyeExists}`
        );
      }

      // Build sort configuration
      const sortColumn = filters.sortBy || 'pairingNumber';
      const sortDirection = filters.sortOrder === 'desc' ? desc : asc;

      const sortColumnMap: Record<string, any> = {
        pairingNumber: pairings.pairingNumber,
        creditHours: pairings.creditHours,
        blockHours: pairings.blockHours,
        holdProbability: pairings.holdProbability,
        pairingDays: pairings.pairingDays,
        route: pairings.route,
      };

      const tafbMinutesExpr = printedDurationMinutesSql(sql`${pairings.tafb}`);

      // Longest single layover in the pairing, in minutes. Layover durations
      // are "HH.MM" strings inside the jsonb layovers array; guard against
      // rows where layovers isn't an array so jsonb_array_elements can't throw.
      const maxLayoverMinutesExpr = sql`
        COALESCE((
          SELECT MAX(
            CASE
              WHEN elem->>'duration' ~ '^[0-9]+\\.[0-9]{1,2}$' THEN
                (split_part(elem->>'duration', '.', 1)::int * 60 + split_part(elem->>'duration', '.', 2)::int)
              ELSE 0
            END
          )
          FROM jsonb_array_elements(
            CASE WHEN jsonb_typeof(${pairings.layovers}) = 'array'
              THEN ${pairings.layovers}
              ELSE '[]'::jsonb
            END
          ) AS elem
        ), 0)`;

      const creditPerDayExpr = sql`(CAST(${pairings.creditHours} AS numeric) / GREATEST(COALESCE(${pairings.pairingDays}, 1), 1))`;

      const sortColumnField =
        sortColumn === 'creditBlockRatio'
          ? efficiencyExpr
          : sortColumn === 'creditPerDay'
            ? creditPerDayExpr
            : sortColumn === 'tafb'
              ? tafbMinutesExpr
              : sortColumn === 'maxLayover'
                ? maxLayoverMinutesExpr
                : sortColumnMap[sortColumn] || pairings.pairingNumber;

      // Query all pairings (no LIMIT/OFFSET)
      const pairingsResult = await db
        .select({
          id: pairings.id,
          bidPackageId: pairings.bidPackageId,
          pairingNumber: pairings.pairingNumber,
          effectiveDates: pairings.effectiveDates,
          route: pairings.route,
          creditHours: pairings.creditHours,
          blockHours: pairings.blockHours,
          tafb: pairings.tafb,
          fdp: pairings.fdp,
          payHours: pairings.payHours,
          sitEdpPay: pairings.sitEdpPay,
          carveouts: pairings.carveouts,
          checkInTime: pairings.checkInTime,
          // The client's conflict detection and Add-to-Calendar need the real
          // operating days, not just the date range.
          operatingDows: pairings.operatingDows,
          exceptDates: pairings.exceptDates,
          deadheads: pairings.deadheads,
          layovers: pairings.layovers,
          flightSegments: pairings.flightSegments,
          holdProbability: pairings.holdProbability,
          holdProbabilityReasoning: pairings.holdProbabilityReasoning,
          pairingDays: pairings.pairingDays,
          fullTextBlock: filters.compact
            ? sql<string>`''`
            : pairings.fullTextBlock,
        })
        .from(pairings)
        .where(and(...conditions))
        .orderBy(sortDirection(sortColumnField))
        .execute();

      let personalized = await this.personalizePairings(
        pairingsResult as Pairing[],
        filters.seniorityPercentile ?? filters.seniorityPercentage
      );
      if (filters.holdProbabilityMin !== undefined) {
        personalized = personalized.filter(
          p => (p.holdProbability ?? 0) >= filters.holdProbabilityMin!
        );
      }
      if (sortColumn === 'holdProbability') {
        const direction = filters.sortOrder === 'desc' ? -1 : 1;
        personalized.sort(
          (a, b) =>
            direction * ((a.holdProbability ?? 0) - (b.holdProbability ?? 0)) ||
            a.pairingNumber.localeCompare(b.pairingNumber)
        );
      }
      return {
        pairings: personalized,
        statistics: pairingStatistics(personalized),
      };
    } catch (error) {
      console.error('Error in getAllPairingsForBidPackage:', error);
      // Rethrow instead of returning an empty result — this is the primary
      // data path for the whole app, and swallowing DB errors here made a
      // genuine outage indistinguishable from "this bid package has no
      // pairings," which the client rendered as a normal empty state.
      throw error;
    }
  }

  async createBidHistory(
    bidHistoryData: InsertBidHistory
  ): Promise<BidHistory> {
    const [newBidHistory] = await db
      .insert(bidHistory)
      .values(bidHistoryData)
      .returning();
    return newBidHistory;
  }

  async getBidHistoryForPairing(pairingNumber: string): Promise<BidHistory[]> {
    return await db
      .select()
      .from(bidHistory)
      .where(eq(bidHistory.pairingNumber, pairingNumber))
      .orderBy(desc(bidHistory.awardedAt));
  }

  async createReasonsReportPreferences(
    records: InsertReasonsReportPreference[]
  ): Promise<number> {
    if (records.length === 0) return 0;
    // A composite report yields thousands of rows (14 columns each); one
    // giant INSERT overflows the Neon bind-parameter limit, so batch it.
    const batchSize = 200;
    let insertedCount = 0;
    for (let i = 0; i < records.length; i += batchSize) {
      const inserted = await db
        .insert(reasonsReportPreferences)
        .values(records.slice(i, i + batchSize))
        .returning({ id: reasonsReportPreferences.id });
      insertedCount += inserted.length;
    }
    return insertedCount;
  }

  /**
   * The full roster of category bidders per bid period, from Reasons Report
   * data: every pilot who appears in a period's report, sorted ascending by
   * seniority number. Keyed "JUL-2026". This is what makes seniority numbers
   * comparable across years — percentile-within-period instead of raw number.
   */
  /**
   * Fleet predicate for category-scoped analytics. A bid package says
   * "A220" while a Reasons Report says "220-B"; both must match the 220
   * category and neither may match the 330. Uses the SQL mirror of
   * parseAircraftCode so the comparison is on normalized base types.
   */
  private fleetMatches(column: string, aircraft: string) {
    const target = parseAircraftCode(aircraft).baseType;
    // Column expression is ours (raw); the compared value is parameterized.
    return sql`AND ${sql.raw(normalizedAircraftSqlExpr(column))} = ${target}`;
  }

  async getCategoryRosters(
    base: string,
    aircraft: string
  ): Promise<Map<string, number[]>> {
    const fleet = this.fleetMatches('aircraft', aircraft);
    const rows = await db.execute(sql`
      SELECT year, month,
             array_agg(DISTINCT pilot_seniority_number ORDER BY pilot_seniority_number) AS seniorities
      FROM reasons_report_preferences
      WHERE base = ${base} AND pilot_seniority_number IS NOT NULL ${fleet}
      GROUP BY year, month
    `);
    const rosters = new Map<string, number[]>();
    for (const row of rows.rows as any[]) {
      const month = String(row.month).trim().slice(0, 3).toUpperCase();
      rosters.set(`${month}-${row.year}`, row.seniorities as number[]);
    }
    return rosters;
  }

  /**
   * Contention-by-period and hold-boundary-by-trip-length, optionally
   * narrowed to one calendar month. Shared by GET /api/trends and the
   * coach's query_historic_trends tool so both read the same numbers.
   */
  async getTrendsSummary(
    base: string,
    aircraft: string,
    month?: string
  ): Promise<{
    periods: Array<{
      period: string;
      pilots: number;
      totalPrefs: number;
      honored: number;
      lostToSenior: number;
      categoryPilots: number | null;
      regularPilots: number | null;
      reservePilots: number | null;
    }>;
    holdBoundaries: Array<{
      period: string;
      pairingDays: number;
      juniorMostPercentile: number | null;
      awards: number;
    }>;
    window: {
      windowMin: number;
      windowMax: number;
      threshold: number;
      period: string;
    } | null;
  }> {
    const fleet = this.fleetMatches('aircraft', aircraft);
    const monthCode = month ? month.trim().slice(0, 3).toUpperCase() : null;
    const monthCond = monthCode
      ? sql`AND upper(left(trim(month), 3)) = ${monthCode}`
      : sql``;

    const monthCondR = monthCode
      ? sql`AND upper(left(trim(r.month), 3)) = ${monthCode}`
      : sql``;
    const fleetR = this.fleetMatches('r.aircraft', aircraft);
    const [contention, boundaries, composition, rosters, window] =
      await Promise.all([
        db.execute(sql`
      SELECT year, month,
        count(*) AS total_prefs,
        count(DISTINCT pilot_seniority_number) AS pilots,
        sum(CASE WHEN outcome = 'Honored' THEN 1 ELSE 0 END) AS honored,
        sum(CASE WHEN outcome IN ('Awarded to senior bidder', 'Awarded to senior shadow bidder') THEN 1 ELSE 0 END) AS lost_to_senior
      FROM reasons_report_preferences
      WHERE base = ${base} ${monthCond} ${fleet}
      GROUP BY year, month
    `),
        db.execute(sql`
      SELECT year, month, pairing_days,
        max(junior_holder_seniority) AS junior_most,
        count(*) AS awards
      FROM bid_history
      WHERE base = ${base} ${fleet}
        AND (award_type IS NULL OR award_type NOT ILIKE '%coverage%')
        ${monthCond}
      GROUP BY year, month, pairing_days
    `),
        db.execute(sql`
        SELECT DISTINCT r.year, r.month, banner
        FROM reasons_report_preferences r,
          LATERAL jsonb_array_elements_text(coalesce(r.report_banners, '[]'::jsonb)) AS banner
        WHERE r.base = ${base} AND banner LIKE 'Standing Category %'
          ${monthCondR} ${fleetR}
      `),
        this.getCategoryRosters(base, aircraft),
        this.getCategoryCreditWindow(base, aircraft),
      ]);

    const monthNum = (m: string) => {
      const idx = [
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
      ].indexOf(String(m).trim().slice(0, 3).toUpperCase());
      return idx === -1 ? 0 : idx + 1;
    };
    const sortKey = (r: any) => Number(r.year) * 100 + monthNum(r.month);

    const compositionByPeriod = new Map<
      string,
      ReturnType<typeof parseCategoryStanding>
    >();
    for (const row of composition.rows as any[]) {
      const key = `${String(row.month).trim().slice(0, 3).toUpperCase()} ${row.year}`;
      const standing = parseCategoryStanding(String(row.banner));
      if (standing) compositionByPeriod.set(key, standing);
    }
    const periods = (contention.rows as any[])
      .sort((a, b) => sortKey(a) - sortKey(b))
      .map(r => {
        const period = `${String(r.month).trim().slice(0, 3).toUpperCase()} ${r.year}`;
        const standing = compositionByPeriod.get(period);
        return {
          period,
          pilots: Number(r.pilots),
          totalPrefs: Number(r.total_prefs),
          honored: Number(r.honored),
          lostToSenior: Number(r.lost_to_senior),
          categoryPilots: standing?.categoryTotal ?? null,
          regularPilots: standing?.regularTotal ?? null,
          reservePilots: standing?.reserveTotal ?? null,
        };
      });

    const holdBoundaries = (boundaries.rows as any[])
      // Tie-break on trip length: sortKey only encodes year+month, so rows
      // within a period previously fell back to DB row order, which shifts
      // whenever the query plan changes. The chart normalizes order away,
      // but the API response should not wobble between identical requests.
      .sort(
        (a, b) =>
          sortKey(a) - sortKey(b) ||
          Number(a.pairing_days) - Number(b.pairing_days)
      )
      .map(r => {
        const key = `${String(r.month).trim().slice(0, 3).toUpperCase()}-${r.year}`;
        const roster = rosters.get(key);
        const pct = roster
          ? percentileWithin(roster, Number(r.junior_most))
          : null;
        return {
          period: `${String(r.month).trim().slice(0, 3).toUpperCase()} ${r.year}`,
          pairingDays: Number(r.pairing_days),
          juniorMostPercentile: pct,
          awards: Number(r.awards),
        };
      })
      .filter(r => r.juniorMostPercentile !== null);

    return { periods, holdBoundaries, window };
  }

  /**
   * Distinct calendar months (3-letter, e.g. "JUL") with imported Reasons
   * Report data for this base — drives the Trends page's month dropdown so
   * it only offers months that actually have something to show.
   */
  async getAvailableMonths(base: string, aircraft: string): Promise<string[]> {
    const fleet = this.fleetMatches('aircraft', aircraft);
    const monthOrder = sql`CASE upper(left(trim(month), 3))
      WHEN 'JAN' THEN 1 WHEN 'FEB' THEN 2 WHEN 'MAR' THEN 3 WHEN 'APR' THEN 4
      WHEN 'MAY' THEN 5 WHEN 'JUN' THEN 6 WHEN 'JUL' THEN 7 WHEN 'AUG' THEN 8
      WHEN 'SEP' THEN 9 WHEN 'OCT' THEN 10 WHEN 'NOV' THEN 11 WHEN 'DEC' THEN 12
      ELSE 0 END`;
    const rows = await db.execute(sql`
      SELECT month FROM (
        SELECT DISTINCT upper(left(trim(month), 3)) AS month
        FROM reasons_report_preferences
        WHERE base = ${base} ${fleet}
      ) t
      ORDER BY ${monthOrder}
    `);
    return (rows.rows as any[]).map(r => r.month);
  }

  /**
   * The category's most common credit window and threshold from the most
   * recent imported Reasons Report period (each pilot's rows carry a
   * "Window 062:00-082:00, Threshold 082:00" banner). Real admin values —
   * the simulator otherwise has to guess ALV±10.
   */
  async getCategoryCreditWindow(
    base: string,
    aircraft: string
  ): Promise<{
    windowMin: number;
    windowMax: number;
    threshold: number;
    period: string;
  } | null> {
    const fleet = this.fleetMatches('aircraft', aircraft);
    const fleetR = this.fleetMatches('r.aircraft', aircraft);
    const rows = await db.execute(sql`
      WITH latest AS (
        SELECT year, month FROM reasons_report_preferences
        WHERE base = ${base} ${fleet}
        ORDER BY year DESC,
          array_position(
            ARRAY['JAN','FEB','MAR','APR','MAY','JUN','JUL','AUG','SEP','OCT','NOV','DEC'],
            upper(left(trim(month), 3))
          ) DESC
        LIMIT 1
      )
      SELECT banner, count(*) AS n, r.month, r.year
      FROM reasons_report_preferences r
      JOIN latest l ON r.year = l.year AND r.month = l.month,
      LATERAL jsonb_array_elements_text(r.report_banners) AS banner
      WHERE r.base = ${base} AND banner LIKE 'Window %' ${fleetR}
      GROUP BY banner, r.month, r.year
      ORDER BY n DESC LIMIT 1
    `);
    const row = rows.rows[0] as any;
    if (!row) return null;
    const m = String(row.banner).match(
      /Window\s+(\d{1,3}):(\d{2})-(\d{1,3}):(\d{2}),\s*Threshold\s+(\d{1,3}):(\d{2})/
    );
    if (!m) return null;
    const toHours = (h: string, min: string) =>
      parseInt(h, 10) + parseInt(min, 10) / 60;
    return {
      windowMin: toHours(m[1], m[2]),
      windowMax: toHours(m[3], m[4]),
      threshold: toHours(m[5], m[6]),
      period: `${String(row.month).trim()} ${row.year}`,
    };
  }

  /**
   * Outcome statistics for pilots near a given seniority percentile,
   * aggregated across every imported Reasons Report period. This is what the
   * coach personalizes with: not the whole category, but pilots whose
   * seniority position matches the user's (±10 percentile points).
   */
  async getStrategyStats(
    base: string,
    aircraft: string,
    userPercentile: number
  ): Promise<{
    bandLow: number;
    bandHigh: number;
    periods: number;
    denialModePeriods: number;
    categories: Array<{
      category: string;
      total: number;
      honored: number;
      denied: number;
      producedAward: number;
      avgAwardDepth: number | null;
    }>;
  }> {
    const fleet = this.fleetMatches('aircraft', aircraft);
    const fleetR = this.fleetMatches('r.aircraft', aircraft);
    const lo = Math.max(0, (userPercentile - 10) / 100);
    const hi = Math.min(1, (userPercentile + 10) / 100);
    const rows = await db.execute(sql`
      WITH ${pilotRosterCtes(sql`reasons_report_preferences`, sql`AND base = ${base} ${fleet}`)},
      banded AS (
        SELECT r.*
        FROM reasons_report_preferences r
        JOIN pilot_ranks p
          ON p.year = r.year AND p.month = r.month
          AND p.pilot_seniority_number = r.pilot_seniority_number
        WHERE r.base = ${base} AND p.pct BETWEEN ${lo} AND ${hi} ${fleetR}
      )
      SELECT
        CASE
          WHEN preference_text ILIKE 'prefer off%' THEN 'Prefer Off'
          WHEN preference_text ILIKE 'avoid%' THEN 'Avoid Pairings'
          WHEN preference_text ILIKE 'award%' THEN 'Award Pairings'
          WHEN preference_text ILIKE 'set condition%' THEN 'Set Condition'
          ELSE 'Other'
        END AS category,
        count(*) AS total,
        sum(CASE WHEN outcome = 'Honored' THEN 1 ELSE 0 END) AS honored,
        sum(CASE WHEN outcome IN (
          'Awarded to senior bidder', 'Awarded to senior shadow bidder',
          'Not honored', 'Not considered', 'Bid denied',
          'Below Reduced Lower Limit Cutoff', 'Not used'
        ) THEN 1 ELSE 0 END) AS denied,
        sum(CASE WHEN jsonb_array_length(coalesce(awarded_pairing_numbers, '[]'::jsonb)) > 0
          THEN 1 ELSE 0 END) AS produced_award,
        avg(CASE WHEN jsonb_array_length(coalesce(awarded_pairing_numbers, '[]'::jsonb)) > 0
          THEN preference_number END) AS avg_award_depth,
        count(DISTINCT (year, month)) AS periods
      FROM banded
      GROUP BY 1 ORDER BY total DESC
    `);
    const flags = await db.execute(sql`
      SELECT count(DISTINCT (year, month)) AS n
      FROM reasons_report_preferences
      WHERE base = ${base} ${fleet}
        AND report_banners::text LIKE '%Affected By Denial Mode%'
    `);
    const periodsTotal = await db.execute(sql`
      SELECT count(DISTINCT (year, month)) AS n
      FROM reasons_report_preferences WHERE base = ${base} ${fleet}
    `);
    return {
      bandLow: Math.round(lo * 100),
      bandHigh: Math.round(hi * 100),
      periods: Number((periodsTotal.rows[0] as any)?.n ?? 0),
      denialModePeriods: Number((flags.rows[0] as any)?.n ?? 0),
      categories: (rows.rows as any[]).map(r => ({
        category: r.category,
        total: Number(r.total),
        honored: Number(r.honored),
        denied: Number(r.denied),
        producedAward: Number(r.produced_award),
        avgAwardDepth:
          r.avg_award_depth === null ? null : Number(r.avg_award_depth),
      })),
    };
  }

  /**
   * How pilots actually bid, mined from preference text across every
   * imported period — not just outcomes. Answers "what do people ask for"
   * rather than "what did they get."
   */
  async getBidPatterns(
    base: string,
    aircraft: string,
    month?: string
  ): Promise<{
    typeMixByPeriod: Array<{
      period: string;
      award: number;
      avoid: number;
      preferOff: number;
      setCondition: number;
      other: number;
      totalPrefs: number;
      pilots: number;
      avgPrefsPerPilot: number;
      preferOffDays: number;
    }>;
    topRequestedLayovers: Array<{ city: string; count: number }>;
    topAvoidedLayovers: Array<{ city: string; count: number }>;
    earlyCheckInAvoidance: Array<{ hour: number; count: number }>;
    checkInStations: Array<{
      station: string;
      awarded: number;
      avoided: number;
    }>;
    /**
     * Supply side: share of pairings actually starting at each station, by
     * bid-package period. Sourced from parsed pairings, not Reasons Reports,
     * so it answers "what does the base offer" alongside checkInStations'
     * "what did pilots ask for".
     */
    checkInStationSupply: Array<{
      period: string;
      total: number;
      stations: Array<{ station: string; count: number }>;
    }>;
    daysOffPatterns: Array<{ days: number; count: number }>;
  }> {
    const fleet = this.fleetMatches('aircraft', aircraft);
    const fleetPkg = this.fleetMatches('bp.aircraft', aircraft);
    const monthNum = sql`CASE upper(left(trim(month), 3))
      WHEN 'JAN' THEN 1 WHEN 'FEB' THEN 2 WHEN 'MAR' THEN 3 WHEN 'APR' THEN 4
      WHEN 'MAY' THEN 5 WHEN 'JUN' THEN 6 WHEN 'JUL' THEN 7 WHEN 'AUG' THEN 8
      WHEN 'SEP' THEN 9 WHEN 'OCT' THEN 10 WHEN 'NOV' THEN 11 WHEN 'DEC' THEN 12
      ELSE 0 END`;
    // Optional single-month filter, applied identically everywhere `base` is
    // filtered below — compare on the normalized 3-letter month so trailing
    // spaces/casing in the stored value never break the match.
    const monthCode = month ? month.trim().slice(0, 3).toUpperCase() : null;
    const monthCond = monthCode
      ? sql`AND upper(left(trim(month), 3)) = ${monthCode}`
      : sql``;

    const typeMixQuery = db.execute(sql`
      SELECT year, month,
        count(DISTINCT pilot_seniority_number) AS pilots,
        count(*) AS total_prefs,
        sum(CASE WHEN preference_text ILIKE 'award%' THEN 1 ELSE 0 END) AS award,
        sum(CASE WHEN preference_text ILIKE 'avoid%' THEN 1 ELSE 0 END) AS avoid,
        sum(CASE WHEN preference_text ILIKE 'prefer off%' THEN 1 ELSE 0 END) AS prefer_off,
        sum(CASE WHEN preference_text ILIKE 'set condition%' THEN 1 ELSE 0 END) AS set_condition,
        sum(CASE WHEN preference_text NOT ILIKE 'award%'
          AND preference_text NOT ILIKE 'avoid%'
          AND preference_text NOT ILIKE 'prefer off%'
          AND preference_text NOT ILIKE 'set condition%' THEN 1 ELSE 0 END) AS other,
        -- Each comma-separated date in a Prefer Off line is one requested day off.
        sum(CASE WHEN preference_text ILIKE 'prefer off%'
          THEN array_length(regexp_split_to_array(preference_text, ','), 1)
          ELSE 0 END) AS prefer_off_days
      FROM reasons_report_preferences
      WHERE base = ${base} ${monthCond} ${fleet}
      GROUP BY year, month
      ORDER BY year, ${monthNum}
    `);

    // Requested vs avoided is NOT simply Award vs Avoid: a negated condition
    // flips the meaning. "Award Pairings If Not Any Layover In BOS" is a
    // pilot steering AWAY from BOS, and "Avoid Pairings If Not Any Layover
    // In BOS" is a pilot steering TOWARD it. Classifying on the leading verb
    // alone (as this did) filed every negated preference in the wrong
    // column. XOR of (is-award, is-negated) gives the true intent.
    const layoverIntentQuery = db.execute(sql`
      SELECT kind, city, count(*) AS n FROM (
        SELECT
          CASE
            WHEN (preference_text ILIKE 'award%')
                 <> (preference_text ~* 'Not (Any|Every) Layover In')
              THEN 'requested'
            ELSE 'avoided'
          END AS kind,
          unnest(string_to_array(
            (regexp_matches(preference_text, 'Layover In ((?:[A-Z]{3}(?:, )?)+)'))[1],
            ', '
          )) AS city
        FROM reasons_report_preferences
        WHERE base = ${base} ${monthCond} ${fleet}
          AND (preference_text ILIKE 'award%layover in%'
            OR preference_text ILIKE 'avoid%layover in%')
      ) t
      GROUP BY kind, city ORDER BY n DESC
    `);

    // Two phrasings of the same wish (later report time): Award...Check-In
    // Time > HH:MM and Avoid...Check-In Time < HH:MM — same threshold hour.
    const earlyCheckInQuery = db.execute(sql`
      SELECT hour, sum(n) AS n FROM (
        SELECT (regexp_match(preference_text, 'Check-In Time > (\\d{2}):'))[1]::int AS hour, count(*) AS n
        FROM reasons_report_preferences
        WHERE base = ${base} ${monthCond} AND preference_text ILIKE 'award%check-in time >%' ${fleet}
        GROUP BY 1
        UNION ALL
        SELECT (regexp_match(preference_text, 'Check-In Time < (\\d{2}):'))[1]::int AS hour, count(*) AS n
        FROM reasons_report_preferences
        WHERE base = ${base} ${monthCond} AND preference_text ILIKE 'avoid%check-in time <%' ${fleet}
        GROUP BY 1
      ) t
      GROUP BY hour ORDER BY hour
    `);

    const checkInStationsQuery = db.execute(sql`
      SELECT station,
        sum(CASE WHEN kind = 'award' THEN n ELSE 0 END) AS awarded,
        sum(CASE WHEN kind = 'avoid' THEN n ELSE 0 END) AS avoided
      FROM (
        SELECT (regexp_match(preference_text, 'Check-In Station ([A-Z]{3})'))[1] AS station,
          'award' AS kind, count(*) AS n
        FROM reasons_report_preferences
        WHERE base = ${base} ${monthCond} AND preference_text ILIKE 'award%check-in station%' ${fleet}
        GROUP BY 1
        UNION ALL
        SELECT (regexp_match(preference_text, 'Check-In Station ([A-Z]{3})'))[1] AS station,
          'avoid' AS kind, count(*) AS n
        FROM reasons_report_preferences
        WHERE base = ${base} ${monthCond} AND preference_text ILIKE 'avoid%check-in station%' ${fleet}
        GROUP BY 1
      ) t
      WHERE station IS NOT NULL
      GROUP BY station
      ORDER BY sum(n) DESC LIMIT 10
    `);

    const daysOffQuery = db.execute(sql`
      SELECT (regexp_match(preference_text, '(\\d+) Consecutive Days Off'))[1]::int AS days, count(*) AS n
      FROM reasons_report_preferences
      WHERE base = ${base} ${monthCond} AND preference_text ILIKE '%consecutive days off%' ${fleet}
      GROUP BY 1 ORDER BY 1
    `);

    // Supply mix per bid-package period, from parsed pairings. Uses the
    // bid_packages month/year (not the Reasons Report months) since this is
    // package supply, so it can cover periods with no report imported.
    const supplyMonthCond = month
      ? sql`AND upper(left(trim(bp.month), 3)) = ${month.toUpperCase()}`
      : sql``;
    const stationSupplyQuery = db.execute(sql`
      SELECT upper(left(trim(bp.month), 3)) AS mon, bp.year AS yr,
        CASE upper(left(trim(bp.month), 3))
          WHEN 'JAN' THEN 1 WHEN 'FEB' THEN 2 WHEN 'MAR' THEN 3 WHEN 'APR' THEN 4
          WHEN 'MAY' THEN 5 WHEN 'JUN' THEN 6 WHEN 'JUL' THEN 7 WHEN 'AUG' THEN 8
          WHEN 'SEP' THEN 9 WHEN 'OCT' THEN 10 WHEN 'NOV' THEN 11 WHEN 'DEC' THEN 12
          ELSE 0 END AS mon_num,
        UPPER(p.flight_segments->0->>'departure') AS station,
        COUNT(*)::int AS n
      FROM pairings p
      JOIN bid_packages bp ON bp.id = p.bid_package_id
      WHERE bp.base = ${base} ${supplyMonthCond} ${fleetPkg}
        AND p.flight_segments->0->>'departure' IS NOT NULL
      GROUP BY 1, 2, 3, 4
      ORDER BY bp.year DESC, mon_num DESC, n DESC
    `);
    // The six queries are independent full scans of ~100k preference rows
    // (plus one over pairings); run them concurrently instead of paying six
    // sequential round-trips on every Trends load.
    const [
      typeMix,
      layoverIntent,
      earlyCheckIn,
      checkInStations,
      daysOff,
      stationSupply,
    ] = await Promise.all([
      typeMixQuery,
      layoverIntentQuery,
      earlyCheckInQuery,
      checkInStationsQuery,
      daysOffQuery,
      stationSupplyQuery,
    ]);
    const intentRows = layoverIntent.rows as any[];
    const topBy = (kind: string) =>
      intentRows
        .filter(r => r.kind === kind)
        .map(r => ({ city: String(r.city), count: Number(r.n) }))
        .sort((a, b) => b.count - a.count || a.city.localeCompare(b.city))
        .slice(0, 12);
    const supplyByPeriod = new Map<
      string,
      {
        period: string;
        total: number;
        stations: Array<{ station: string; count: number }>;
      }
    >();
    for (const r of stationSupply.rows as any[]) {
      if (!r.station) {
        continue;
      }
      const period = `${String(r.mon).toUpperCase()} ${r.yr}`;
      let entry = supplyByPeriod.get(period);
      if (!entry) {
        entry = { period, total: 0, stations: [] };
        supplyByPeriod.set(period, entry);
      }
      const count = Number(r.n);
      entry.total += count;
      entry.stations.push({ station: String(r.station), count });
    }
    const checkInStationSupply = [...supplyByPeriod.values()];

    return {
      typeMixByPeriod: (typeMix.rows as any[]).map(r => ({
        period: `${String(r.month).trim().slice(0, 3).toUpperCase()} ${r.year}`,
        award: Number(r.award),
        avoid: Number(r.avoid),
        preferOff: Number(r.prefer_off),
        setCondition: Number(r.set_condition),
        other: Number(r.other),
        totalPrefs: Number(r.total_prefs),
        pilots: Number(r.pilots),
        avgPrefsPerPilot: Number(r.total_prefs) / Math.max(1, Number(r.pilots)),
        preferOffDays: Number(r.prefer_off_days),
      })),
      topRequestedLayovers: topBy('requested'),
      topAvoidedLayovers: topBy('avoided'),
      earlyCheckInAvoidance: (earlyCheckIn.rows as any[]).map(r => ({
        hour: Number(r.hour),
        count: Number(r.n),
      })),
      checkInStations: (checkInStations.rows as any[]).map(r => ({
        station: r.station,
        awarded: Number(r.awarded),
        avoided: Number(r.avoided),
      })),
      checkInStationSupply,
      daysOffPatterns: (daysOff.rows as any[]).map(r => ({
        days: Number(r.days),
        count: Number(r.n),
      })),
    };
  }

  async getBidReviewReports(
    database: Pick<typeof db, 'execute'> = db
  ): Promise<SavedReasonsReport[]> {
    // Include preference-only (e.g. reserve) and awards-only legacy reports.
    const result = await database.execute(sql`
      SELECT month, year, base, aircraft,
        sum(awards)::int AS awards, sum(preferences)::int AS preferences
      FROM (
        SELECT month, year, base, aircraft, count(*) AS awards, 0 AS preferences
        FROM bid_history GROUP BY month, year, base, aircraft
        UNION ALL
        SELECT month, year, base, aircraft, 0 AS awards, count(*) AS preferences
        FROM reasons_report_preferences GROUP BY month, year, base, aircraft
      ) reports GROUP BY month, year, base, aircraft
    `);
    const months = [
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
    return (result.rows as any[])
      .map(row => ({
        id: JSON.stringify([
          Number(row.year),
          row.month,
          row.base,
          row.aircraft,
        ]),
        month: String(row.month),
        year: Number(row.year),
        base: String(row.base),
        aircraft: String(row.aircraft),
        awardCount: Number(row.awards),
        preferenceCount: Number(row.preferences),
      }))
      .sort(
        (a, b) =>
          b.year - a.year ||
          months.indexOf(b.month.toUpperCase().slice(0, 3)) -
            months.indexOf(a.month.toUpperCase().slice(0, 3)) ||
          a.base.localeCompare(b.base) ||
          a.aircraft.localeCompare(b.aircraft)
      );
  }

  async getStoredBidReviewReport(
    report: SavedReasonsReport,
    database: Pick<typeof db, 'select'> = db
  ) {
    const [preferences, awards] = await Promise.all([
      database
        .select()
        .from(reasonsReportPreferences)
        .where(
          and(
            eq(reasonsReportPreferences.month, report.month),
            eq(reasonsReportPreferences.year, report.year),
            eq(reasonsReportPreferences.base, report.base),
            eq(reasonsReportPreferences.aircraft, report.aircraft)
          )
        )
        .orderBy(asc(reasonsReportPreferences.preferenceNumber)),
      database
        .select()
        .from(bidHistory)
        .where(
          and(
            eq(bidHistory.month, report.month),
            eq(bidHistory.year, report.year),
            eq(bidHistory.base, report.base),
            eq(bidHistory.aircraft, report.aircraft)
          )
        ),
    ]);
    return { preferences, awards };
  }

  async getReasonsReportPreferences(filter?: {
    base?: string;
    aircraft?: string;
    limit?: number;
  }): Promise<ReasonsReportPreference[]> {
    const conditions = [];
    if (filter?.base) {
      conditions.push(eq(reasonsReportPreferences.base, filter.base));
    }
    if (filter?.aircraft) {
      conditions.push(eq(reasonsReportPreferences.aircraft, filter.aircraft));
    }
    const base = db.select().from(reasonsReportPreferences);
    const filtered =
      conditions.length > 0 ? base.where(and(...conditions)) : base;
    return await filtered
      .orderBy(
        desc(reasonsReportPreferences.year),
        desc(reasonsReportPreferences.uploadedAt)
      )
      .limit(filter?.limit ?? 500);
  }

  async addUserFavorite(favorite: InsertUserFavorite): Promise<UserFavorite> {
    // Check if favorite already exists
    const existing = await db
      .select()
      .from(userFavorites)
      .where(
        and(
          eq(userFavorites.userId, favorite.userId),
          eq(userFavorites.pairingId, favorite.pairingId)
        )
      )
      .limit(1);

    if (existing.length > 0) {
      // Return existing favorite instead of creating duplicate
      return existing[0];
    }

    const [newFavorite] = await db
      .insert(userFavorites)
      .values(favorite)
      .returning();
    return newFavorite;
  }

  async removeUserFavorite(userId: number, pairingId: number): Promise<void> {
    await db
      .delete(userFavorites)
      .where(
        and(
          eq(userFavorites.userId, userId),
          eq(userFavorites.pairingId, pairingId)
        )
      );
  }

  async getUserFavorites(userId: number): Promise<Pairing[]> {
    const result = await db
      .select({
        pairing: pairings,
      })
      .from(userFavorites)
      .innerJoin(pairings, eq(userFavorites.pairingId, pairings.id))
      .where(eq(userFavorites.userId, userId));

    return this.personalizePairings(result.map(r => r.pairing));
  }

  // Chat history methods
  async saveChatMessage(message: InsertChatHistory): Promise<ChatMessage> {
    const [savedMessage] = await db
      .insert(chatHistory)
      .values(message)
      .returning();
    return savedMessage;
  }

  async getChatHistory(sessionId: string): Promise<ChatMessage[]> {
    return await db
      .select()
      .from(chatHistory)
      .where(eq(chatHistory.sessionId, sessionId))
      .orderBy(asc(chatHistory.createdAt));
  }

  async clearChatHistory(sessionId: string): Promise<void> {
    await db.delete(chatHistory).where(eq(chatHistory.sessionId, sessionId));
  }

  async getChatSessionsForUser(
    userId: number
  ): Promise<{ sessionId: string; lastMessageAt: Date; preview: string }[]> {
    const rows = await db
      .select()
      .from(chatHistory)
      .where(eq(chatHistory.userId, userId))
      .orderBy(asc(chatHistory.createdAt));

    const bySession = new Map<
      string,
      { sessionId: string; lastMessageAt: Date; preview: string }
    >();
    for (const row of rows) {
      const existing = bySession.get(row.sessionId);
      if (!existing) {
        bySession.set(row.sessionId, {
          sessionId: row.sessionId,
          lastMessageAt: row.createdAt,
          preview: row.content.slice(0, 120),
        });
      } else {
        existing.lastMessageAt = row.createdAt;
      }
    }

    return Array.from(bySession.values()).sort(
      (a, b) => b.lastMessageAt.getTime() - a.lastMessageAt.getTime()
    );
  }

  // Enhanced analytics operations for OpenAI token optimization
  async getTopEfficientPairings(
    bidPackageId: number,
    limit: number = 20
  ): Promise<{ pairings: Pairing[]; stats: any }> {
    const allPairings = await db
      .select()
      .from(pairings)
      .where(eq(pairings.bidPackageId, bidPackageId));

    // Helper function to parse Delta PBS hours format (handles both string and number)
    const parseHours = (hours: any): number => {
      if (typeof hours === 'number') {
        return hours;
      }
      if (typeof hours === 'string') {
        // Handle Delta PBS format like "5.28" or "21.49"
        return parseFloat(hours) || 0;
      }
      return 0;
    };

    // Calculate efficiency (credit hours / block hours ratio)
    // Calculate efficiency (credit hours / block hours ratio)
    const pairingsWithEfficiency = allPairings.map(p => {
      const creditHours = parseHours(p.creditHours);
      const blockHours = parseHours(p.blockHours);
      return {
        ...p,
        efficiency: blockHours > 0 ? creditHours / blockHours : 0,
      };
    });

    // Sort by efficiency descending
    const topPairings = pairingsWithEfficiency
      .sort((a, b) => (b.efficiency || 0) - (a.efficiency || 0))
      .slice(0, limit);

    const stats = {
      totalPairings: allPairings.length,
      avgEfficiency: Number(
        (
          pairingsWithEfficiency.reduce((sum, p) => sum + p.efficiency, 0) /
          pairingsWithEfficiency.length
        ).toFixed(2)
      ),
      topEfficiency: Number((topPairings[0]?.efficiency || 0).toFixed(2)),
      avgCredit: Number(
        (
          pairingsWithEfficiency.reduce(
            (sum, p) => sum + parseDecimal(p.creditHours),
            0
          ) / pairingsWithEfficiency.length
        ).toFixed(2)
      ),
      avgBlock: Number(
        (
          pairingsWithEfficiency.reduce(
            (sum, p) => sum + parseDecimal(p.blockHours),
            0
          ) / pairingsWithEfficiency.length
        ).toFixed(2)
      ),
    };

    return { pairings: topPairings, stats };
  }

  async getTopCreditPairings(
    bidPackageId: number,
    limit: number = 20
  ): Promise<{ pairings: Pairing[]; stats: any }> {
    const topPairings = await db
      .select()
      .from(pairings)
      .where(eq(pairings.bidPackageId, bidPackageId))
      .orderBy(desc(pairings.creditHours))
      .limit(limit);

    const allPairings = await db
      .select()
      .from(pairings)
      .where(eq(pairings.bidPackageId, bidPackageId));

    const stats = {
      totalPairings: allPairings.length,
      maxCredit: topPairings[0]?.creditHours || 0,
      avgCreditHours:
        allPairings.length === 0
          ? 0
          : allPairings.reduce(
              (sum, p) => sum + parseDecimal(p.creditHours),
              0
            ) / allPairings.length,
      minCredit:
        allPairings.length === 0
          ? 0
          : Math.min(...allPairings.map(p => parseDecimal(p.creditHours))),
    };

    return { pairings: topPairings, stats };
  }

  async getBidPackageStats(bidPackageId: number): Promise<{
    totalPairings: number;
    creditBlockRatios: {
      min: number;
      max: number;
      average: number;
    };
    creditHours: {
      min: number;
      max: number;
      average: number;
    };
    blockHours: {
      min: number;
      max: number;
      average: number;
    };
    avgByDays: { [key: number]: { credit: number; block: number } };
    pairingTypeBreakdown: { [key: number]: number };
    ratioBreakdown: {
      excellent: number;
      good: number;
      average: number;
      poor: number;
    };
    /**
     * Per layover city, most common first:
     * - count: pairings that include a layover there (one per trip).
     * - nights: total overnights across the month = layovers per operation
     *   x real operating instances (weekday clause and EXCEPT dates
     *   honored). Null when the package's period anchor is unknown.
     */
    layoverCities: Array<{
      city: string;
      count: number;
      nights: number | null;
    }>;
    /**
     * Supply mix: how many pairings begin at each check-in station (the
     * first flight segment's departure airport), most common first. This is
     * what the base actually offers — distinct from the Reasons Report
     * check-in station data on Trends, which is what pilots asked for.
     */
    checkInStations: Array<{ station: string; count: number }>;
  }> {
    // Only the columns the stats below actually read. Previously a
    // `select()` of full rows — including flightSegments and the raw PDF
    // fullTextBlock, ~89% of the bytes — pulled over the wire and parsed
    // just to compute averages and counts. This runs on the dashboard's
    // hot path.
    const allPairings = await db
      .select({
        creditHours: pairings.creditHours,
        blockHours: pairings.blockHours,
        pairingDays: pairings.pairingDays,
        layovers: pairings.layovers,
        deadheads: pairings.deadheads,
        effectiveDates: pairings.effectiveDates,
        operatingDows: pairings.operatingDows,
        exceptDates: pairings.exceptDates,
      })
      .from(pairings)
      .where(eq(pairings.bidPackageId, bidPackageId));

    // Period anchor for counting real operating instances (nights mode).
    const [pkg] = await db
      .select({ month: bidPackages.month, year: bidPackages.year })
      .from(bidPackages)
      .where(eq(bidPackages.id, bidPackageId));
    const periodMonth = monthNameToNumber(pkg?.month) ?? null;
    const periodYear = pkg?.year ?? null;

    if (allPairings.length === 0) {
      return {
        totalPairings: 0,
        creditBlockRatios: { min: 1.0, max: 1.0, average: 1.0 },
        creditHours: { min: 0, max: 0, average: 0 },
        blockHours: { min: 0, max: 0, average: 0 },
        avgByDays: {},
        pairingTypeBreakdown: {},
        ratioBreakdown: { excellent: 0, good: 0, average: 0, poor: 0 },
        layoverCities: [],
        checkInStations: [],
      };
    }

    // Check-in station mix. Deliberately a separate SQL aggregate rather
    // than adding flightSegments to the select above: that column is a large
    // jsonb blob and pulling it for every row purely to read segment[0]
    // would undo the payload narrowing this method was optimized for.
    const stationRows = await db.execute(sql`
      SELECT UPPER(flight_segments->0->>'departure') AS station, COUNT(*)::int AS n
      FROM pairings
      WHERE bid_package_id = ${bidPackageId}
        AND flight_segments->0->>'departure' IS NOT NULL
      GROUP BY 1
      ORDER BY n DESC, station ASC
    `);
    const checkInStations = (stationRows.rows as any[])
      .filter(r => r.station)
      .map(r => ({ station: String(r.station), count: Number(r.n) }));

    // Two views of the same jsonb, distinct on purpose:
    // - count: pairings with a layover in the city (same-city repeats within
    //   one trip still count once) — "how many trips can take me there".
    // - nights: overnights across the month — layovers per operation x the
    //   trip's real operating instances (weekday clause and EXCEPT dates
    //   honored). A once-a-month trip and a five-Fridays trip differ 5x
    //   here while contributing 1 each to count.
    const layoverCityCounts = new Map<string, number>();
    const layoverCityNights = new Map<string, number>();
    const nightsKnown = periodMonth !== null && periodYear !== null;
    for (const p of allPairings) {
      const layovers = Array.isArray(p.layovers) ? p.layovers : [];
      const instances = nightsKnown
        ? countOperatingInstances(p, periodMonth!, periodYear!)
        : 0;
      const cities = new Set<string>();
      for (const l of layovers as Array<{ city?: string }>) {
        const city = String(l?.city || '')
          .trim()
          .toUpperCase();
        if (!city) continue;
        cities.add(city);
        if (nightsKnown) {
          layoverCityNights.set(
            city,
            (layoverCityNights.get(city) || 0) + instances
          );
        }
      }
      for (const city of cities) {
        layoverCityCounts.set(city, (layoverCityCounts.get(city) || 0) + 1);
      }
    }
    const layoverCities = [...layoverCityCounts.entries()]
      .map(([city, count]) => ({
        city,
        count,
        nights: nightsKnown ? (layoverCityNights.get(city) ?? 0) : null,
      }))
      .sort((a, b) => b.count - a.count || a.city.localeCompare(b.city));

    // Calculate C/B ratios for all pairings
    const ratios = allPairings
      .filter(p => parseDecimal(p.blockHours) > 0) // Avoid division by zero
      .map(p => parseDecimal(p.creditHours) / parseDecimal(p.blockHours));

    const creditHours = allPairings.map(p => parseDecimal(p.creditHours));
    const blockHours = allPairings.map(p => parseDecimal(p.blockHours));

    // Averages and counts per trip length, up to the longest trip actually
    // in the package. Narrowbody packages top out at 5 days, but widebody
    // trips run 6-7+; capping at 5 both hid those rows and misfiled them.
    const maxDays = allPairings.reduce(
      (m, p: any) => Math.max(m, Number(p.pairingDays) || 1),
      1
    );
    const avgByDays: { [key: number]: { credit: number; block: number } } = {};
    const pairingTypeBreakdown: { [key: number]: number } = {};
    for (let days = 1; days <= maxDays; days++) {
      const dayPairings = allPairings.filter(
        (p: any) => p.pairingDays === days
      );
      if (dayPairings.length > 0) {
        const dayCredit = dayPairings.reduce(
          (sum, p) => sum + parseDecimal(p.creditHours),
          0
        );
        const dayBlock = dayPairings.reduce(
          (sum, p) => sum + parseDecimal(p.blockHours),
          0
        );
        avgByDays[days] = {
          credit: dayCredit / dayPairings.length,
          block: dayBlock / dayPairings.length,
        };
        pairingTypeBreakdown[days] = dayPairings.length;
      }
    }

    // Calculate credit/block ratio breakdown using percentile-based categorization.
    // `ratios` can be empty if every pairing has 0 block hours — guard against
    // Math.min/max on an empty array (Infinity/-Infinity).
    const minRatio = ratios.length > 0 ? Math.min(...ratios) : 1.0;
    const maxRatio = ratios.length > 0 ? Math.max(...ratios) : 1.0;
    const range = maxRatio - minRatio;

    const ratioBreakdown = allPairings.reduce(
      (acc, pairing) => {
        const credit = parseDecimal(pairing.creditHours);
        const block = parseDecimal(pairing.blockHours);
        if (block === 0) return acc; // Skip to avoid division by zero

        const ratio = credit / block;
        const percentile = range > 0 ? (ratio - minRatio) / range : 0;

        if (percentile >= 0.75) {
          acc.excellent++;
        } else if (percentile >= 0.5) {
          acc.good++;
        } else if (percentile >= 0.25) {
          acc.average++;
        } else {
          acc.poor++;
        }
        return acc;
      },
      { excellent: 0, good: 0, average: 0, poor: 0 }
    );

    return {
      totalPairings: allPairings.length,
      creditBlockRatios: {
        min: Math.min(...ratios),
        max: Math.max(...ratios),
        average: ratios.reduce((sum, ratio) => sum + ratio, 0) / ratios.length,
      },
      creditHours: {
        min: Math.min(...creditHours),
        max: Math.max(...creditHours),
        average:
          creditHours.reduce((sum, hours) => sum + hours, 0) /
          creditHours.length,
      },
      blockHours: {
        min: Math.min(...blockHours),
        max: Math.max(...blockHours),
        average:
          blockHours.reduce((sum, hours) => sum + hours, 0) / blockHours.length,
      },
      avgByDays,
      pairingTypeBreakdown,
      ratioBreakdown,
      layoverCities,
      checkInStations,
    };
  }

  async getPairingStatsSummary(bidPackageId: number): Promise<any> {
    const allPairings = await db
      .select()
      .from(pairings)
      .where(eq(pairings.bidPackageId, bidPackageId));

    const turnCount = allPairings.filter(
      p => parseNullable(p.pairingDays) === 1
    ).length;
    const multiDayCount = allPairings.filter(
      p => parseNullable(p.pairingDays) > 1
    ).length;
    const deadheadCount = allPairings.filter(
      p =>
        p.fullTextBlock?.includes('DH') ||
        (p.flightSegments &&
          Array.isArray(p.flightSegments) &&
          p.flightSegments.some((seg: any) => seg.isDeadhead === true))
    ).length;

    return {
      totalPairings: allPairings.length,
      avgCreditHours:
        allPairings.reduce((sum, p) => sum + parseDecimal(p.creditHours), 0) /
        allPairings.length,
      avgBlockHours:
        allPairings.reduce((sum, p) => sum + parseDecimal(p.blockHours), 0) /
        allPairings.length,
      avgPairingDays:
        allPairings.reduce((sum, p) => sum + parseNullable(p.pairingDays), 0) /
        allPairings.length,
      avgHoldProbability:
        allPairings.reduce((sum, p) => sum + (p.holdProbability || 0), 0) /
        allPairings.length,
      maxCreditHours: Math.max(
        ...allPairings.map(p => parseDecimal(p.creditHours))
      ),
      minCreditHours: Math.min(
        ...allPairings.map(p => parseDecimal(p.creditHours))
      ),
      maxBlockHours: Math.max(
        ...allPairings.map(p => parseDecimal(p.blockHours))
      ),
      turnCount,
      multiDayCount,
      deadheadCount,
      dayDistribution: {
        '1day': allPairings.filter(p => parseNullable(p.pairingDays) === 1)
          .length,
        '2day': allPairings.filter(p => parseNullable(p.pairingDays) === 2)
          .length,
        '3day': allPairings.filter(p => parseNullable(p.pairingDays) === 3)
          .length,
        '4day': allPairings.filter(p => parseNullable(p.pairingDays) === 4)
          .length,
        '5day+': allPairings.filter(p => parseNullable(p.pairingDays) >= 5)
          .length,
      },
    };
  }

  async analyzePairingsByLayoverSummary(
    bidPackageId: number,
    city?: string
  ): Promise<any> {
    const allPairings = await db
      .select()
      .from(pairings)
      .where(eq(pairings.bidPackageId, bidPackageId));

    const layoverAnalysis = allPairings.reduce((acc, p) => {
      if (p.layovers && Array.isArray(p.layovers)) {
        p.layovers.forEach((layover: any) => {
          if (!city || layover.city === city) {
            if (!acc[layover.city]) {
              acc[layover.city] = { count: 0, totalDuration: 0, pairings: [] };
            }
            acc[layover.city].count++;
            acc[layover.city].totalDuration += layover.duration || 0;
            acc[layover.city].pairings.push(p.pairingNumber);
          }
        });
      }
      return acc;
    }, {} as any);

    // Convert to summary format
    const summary = Object.entries(layoverAnalysis)
      .map(([city, data]: [string, any]) => ({
        city,
        count: data.count,
        avgDuration: data.totalDuration / data.count,
        pairings: data.pairings.slice(0, 10), // Limit to first 10 pairings
      }))
      .sort((a, b) => b.count - a.count);

    return {
      totalLayovers: Object.values(layoverAnalysis).reduce(
        (sum: number, data: any) => sum + data.count,
        0
      ),
      uniqueCities: Object.keys(layoverAnalysis).length,
      topCities: summary.slice(0, 10),
      requestedCity: city ? layoverAnalysis[city] : null,
    };
  }

  async getDeadheadAnalysis(bidPackageId: number): Promise<any> {
    const allPairings = await db
      .select()
      .from(pairings)
      .where(eq(pairings.bidPackageId, bidPackageId));

    const deadheadPairings = allPairings.filter(
      p =>
        p.fullTextBlock?.includes('DH') ||
        (p.flightSegments &&
          Array.isArray(p.flightSegments) &&
          p.flightSegments.some((seg: any) => seg.isDeadhead === true))
    );
    const nonDeadheadPairings = allPairings.filter(
      p =>
        !(
          p.fullTextBlock?.includes('DH') ||
          (p.flightSegments &&
            Array.isArray(p.flightSegments) &&
            p.flightSegments.some((seg: any) => seg.isDeadhead === true))
        )
    );

    return {
      totalPairings: allPairings.length,
      deadheadCount: deadheadPairings.length,
      deadheadPercentage:
        allPairings.length === 0
          ? 0
          : (deadheadPairings.length / allPairings.length) * 100,
      avgCreditWithDeadhead:
        deadheadPairings.length === 0
          ? 0
          : deadheadPairings.reduce(
              (sum, p) => sum + parseDecimal(p.creditHours),
              0
            ) / deadheadPairings.length,
      avgCreditWithoutDeadhead:
        nonDeadheadPairings.length === 0
          ? 0
          : nonDeadheadPairings.reduce(
              (sum, p) => sum + parseDecimal(p.creditHours),
              0
            ) / nonDeadheadPairings.length,
      topDeadheadPairings: deadheadPairings
        .sort(
          (a: any, b: any) =>
            parseDecimal(b.creditHours) - parseDecimal(a.creditHours)
        )
        .slice(0, 10)
        .map(p => ({
          pairingNumber: p.pairingNumber,
          creditHours: p.creditHours,
          blockHours: p.blockHours,
        })),
    };
  }

  async getPairingDurationAnalysis(bidPackageId: number): Promise<any> {
    const allPairings = await db
      .select()
      .from(pairings)
      .where(eq(pairings.bidPackageId, bidPackageId));

    const durationGroups = allPairings.reduce((acc, p) => {
      const key = `${p.pairingDays}day`;
      if (!acc[key]) {
        acc[key] = { count: 0, totalCredit: 0, totalBlock: 0, pairings: [] };
      }
      acc[key].count++;
      // creditHours/blockHours are decimal columns returned as strings by
      // Drizzle — `+=` on a string does concatenation, not addition, and
      // silently produces NaN once divided below. Parse before accumulating.
      acc[key].totalCredit += parseDecimal(p.creditHours);
      acc[key].totalBlock += parseDecimal(p.blockHours);
      acc[key].pairings.push({
        pairingNumber: p.pairingNumber,
        creditHours: p.creditHours,
        blockHours: p.blockHours,
        holdProbability: p.holdProbability,
      });
      return acc;
    }, {} as any);

    // Calculate averages and sort pairings
    Object.values(durationGroups).forEach((group: any) => {
      group.avgCredit = group.totalCredit / group.count;
      group.avgBlock = group.totalBlock / group.count;
      group.pairings = group.pairings
        .sort((a: any, b: any) => b.creditHours - a.creditHours)
        .slice(0, 10);
    });

    return {
      totalPairings: allPairings.length,
      durationBreakdown: durationGroups,
      mostCommonDuration: Object.entries(durationGroups).sort(
        ([, a]: [string, any], [, b]: [string, any]) => b.count - a.count
      )[0]?.[0],
      avgDuration:
        allPairings.length === 0
          ? 0
          : allPairings.reduce(
              (sum, p) => sum + parseNullable(p.pairingDays),
              0
            ) / allPairings.length,
    };
  }

  // Calendar event methods
  async addUserCalendarEvent(data: {
    userId: number;
    pairingId: number;
    startDate: Date;
    endDate: Date;
    notes?: string;
  }): Promise<UserCalendarEvent> {
    // One entry per departure: matching on pairing alone made a second
    // chosen date of a multi-departure trip overwrite the first.
    const sameDeparture = findSameDeparture(
      await db
        .select()
        .from(userCalendarEvents)
        .where(
          and(
            eq(userCalendarEvents.userId, data.userId),
            eq(userCalendarEvents.pairingId, data.pairingId)
          )
        ),
      data.startDate
    );

    if (sameDeparture) {
      // Update existing event with new times (duty time calculation may have changed)
      const [updated] = await db
        .update(userCalendarEvents)
        .set({
          startDate: data.startDate,
          endDate: data.endDate,
          notes: data.notes?.startsWith('[pbs:') ? sameDeparture.notes : data.notes,
        })
        .where(eq(userCalendarEvents.id, sameDeparture.id))
        .returning();

      console.log('Updated existing calendar event with new times:', updated);
      return updated;
    }

    const [result] = await db
      .insert(userCalendarEvents)
      .values(data)
      .returning();

    console.log('Added new calendar event:', result);
    return result;
  }

  /**
   * Removes one calendar entry when `eventId` is given (a trip can be on the
   * calendar once per departure), otherwise every entry for the pairing.
   */
  async removeUserCalendarEvent(
    userId: number,
    pairingId: number,
    eventId?: number
  ): Promise<void> {
    await db
      .delete(userCalendarEvents)
      .where(
        and(
          eq(userCalendarEvents.userId, userId),
          eq(userCalendarEvents.pairingId, pairingId),
          ...(eventId !== undefined ? [eq(userCalendarEvents.id, eventId)] : [])
        )
      );
  }

  /**
   * A calendar entry that is not a bid-package trip (training, reserve,
   * vacation, manual events, or a trip whose package was never uploaded).
   * Re-adding the same entry (same kind and title, starting within 12h)
   * updates it, so importing a wide schedule twice does not duplicate it.
   */
  async addCalendarActivity(entry: {
    userId: number;
    kind: CalendarEntryKind;
    title: string;
    startDate: Date;
    endDate: Date;
    creditHours?: number | null;
    notes?: string | null;
  }): Promise<UserCalendarEvent> {
    const values = {
      userId: entry.userId,
      kind: entry.kind,
      title: entry.title,
      startDate: entry.startDate,
      endDate: entry.endDate,
      creditHours:
        entry.creditHours === null || entry.creditHours === undefined
          ? null
          : entry.creditHours.toFixed(2),
      notes: entry.notes ?? '[pbs:manual]',
    };
    const sameEntry = findSameDeparture(
      await db
        .select()
        .from(userCalendarEvents)
        .where(
          and(
            eq(userCalendarEvents.userId, entry.userId),
            isNull(userCalendarEvents.pairingId),
            eq(userCalendarEvents.kind, entry.kind),
            eq(userCalendarEvents.title, entry.title)
          )
        ),
      entry.startDate
    );
    if (sameEntry) {
      const [updated] = await db
        .update(userCalendarEvents)
        .set({ ...values, notes: values.notes.startsWith('[pbs:') ? sameEntry.notes : values.notes })
        .where(eq(userCalendarEvents.id, sameEntry.id))
        .returning();
      return updated;
    }
    const [created] = await db
      .insert(userCalendarEvents)
      .values(values)
      .returning();
    return created;
  }

  /** Removes one calendar entry of this user; false if it was not theirs. */
  async removeCalendarEntry(userId: number, eventId: number): Promise<boolean> {
    const removed = await db
      .delete(userCalendarEvents)
      .where(
        and(
          eq(userCalendarEvents.id, eventId),
          eq(userCalendarEvents.userId, userId)
        )
      )
      .returning({ id: userCalendarEvents.id });
    return removed.length > 0;
  }

  async getUserCalendarEvents(
    userId: number
  ): Promise<(UserCalendarEvent & { pairing: Pairing | null })[]> {
    const result = await db
      .select({
        calendarEvent: userCalendarEvents,
        pairing: pairings,
      })
      .from(userCalendarEvents)
      // Left join: training, reserve, vacation and manual entries have no
      // pairing but still belong on the calendar (and in conflict checks).
      .leftJoin(pairings, eq(userCalendarEvents.pairingId, pairings.id))
      .where(eq(userCalendarEvents.userId, userId))
      .orderBy(asc(userCalendarEvents.startDate));

    return result.map(r => ({ ...r.calendarEvent, pairing: r.pairing }));
  }

  async getUserCalendarEventsForMonth(
    userId: number,
    month: number,
    year: number
  ): Promise<(UserCalendarEvent & { pairing: Pairing | null })[]> {
    const startDate = new Date(year, month - 1, 1); // month is 1-based, Date constructor expects 0-based
    const endDate = new Date(year, month, 0, 23, 59, 59); // Last day of month

    // Get events that have ANY overlap with the requested month (including carryover pairings)
    const result = await db
      .select({
        calendarEvent: userCalendarEvents,
        pairing: pairings,
      })
      .from(userCalendarEvents)
      // Left join: training, reserve, vacation and manual entries have no
      // pairing but still belong on the calendar (and in conflict checks).
      .leftJoin(pairings, eq(userCalendarEvents.pairingId, pairings.id))
      .where(
        and(
          eq(userCalendarEvents.userId, userId),
          // Event overlaps with month if: event_start <= month_end AND event_end >= month_start
          lte(userCalendarEvents.startDate, endDate),
          gte(userCalendarEvents.endDate, startDate)
        )
      )
      .orderBy(asc(userCalendarEvents.startDate));

    return result.map(r => ({ ...r.calendarEvent, pairing: r.pairing }));
  }

  async getUserCalendarEventsInRange(
    userId: number,
    startDate: Date,
    endDate: Date
  ): Promise<(UserCalendarEvent & { pairing: Pairing | null })[]> {
    const result = await db
      .select({
        calendarEvent: userCalendarEvents,
        pairing: pairings,
      })
      .from(userCalendarEvents)
      // Left join: training, reserve, vacation and manual entries have no
      // pairing but still belong on the calendar (and in conflict checks).
      .leftJoin(pairings, eq(userCalendarEvents.pairingId, pairings.id))
      .where(
        and(
          eq(userCalendarEvents.userId, userId),
          // Event overlaps with range if: event_start <= range_end AND event_end >= range_start
          lte(userCalendarEvents.startDate, endDate),
          gte(userCalendarEvents.endDate, startDate)
        )
      )
      .orderBy(asc(userCalendarEvents.startDate));

    return result.map(r => ({ ...r.calendarEvent, pairing: r.pairing }));
  }

  async getBidProfile(userId: number): Promise<UserBidProfile | undefined> {
    const [profile] = await db
      .select()
      .from(userBidProfiles)
      .where(eq(userBidProfiles.userId, userId));
    return profile;
  }

  async upsertBidProfile(
    userId: number,
    profile: {
      employeeNumber?: string | null;
      weights: unknown;
      source: string;
      learnedFromPeriods?: number;
    }
  ): Promise<UserBidProfile> {
    const [row] = await db
      .insert(userBidProfiles)
      .values({
        userId,
        employeeNumber: profile.employeeNumber ?? null,
        weights: profile.weights,
        source: profile.source,
        learnedFromPeriods: profile.learnedFromPeriods ?? 0,
      })
      .onConflictDoUpdate({
        target: userBidProfiles.userId,
        set: {
          employeeNumber: profile.employeeNumber ?? null,
          weights: profile.weights,
          source: profile.source,
          learnedFromPeriods: profile.learnedFromPeriods ?? 0,
          updatedAt: new Date(),
        },
      })
      .returning();
    return row;
  }

  async getPilotPreferenceRows(employeeNumber: string): Promise<{
    rows: {
      preferenceText: string;
      outcome: string;
      month: string;
      year: number;
      groupActive?: boolean;
    }[];
    periods: number;
  }> {
    // Employee numbers appear zero-padded to varying widths across
    // composite exports; match on the numeric value.
    const result = await db.execute(sql`
      SELECT preference_text, outcome, month, year, report_banners,
        awarded_pairing_numbers
      FROM reasons_report_preferences
      WHERE pilot_employee_number IS NOT NULL
        AND ltrim(pilot_employee_number, '0') = ltrim(${employeeNumber}, '0')
      ORDER BY year, month, preference_number
    `);
    const rawRows = (result.rows as any[]).map(r => ({
      preferenceText: String(r.preference_text),
      outcome: String(r.outcome),
      month: String(r.month),
      year: Number(r.year),
      bidGroup: Array.isArray(r.report_banners)
        ? r.report_banners.find((banner: unknown) =>
            String(banner).startsWith('Bid Group ')
          )
        : undefined,
      producedAward:
        Array.isArray(r.awarded_pairing_numbers) &&
        r.awarded_pairing_numbers.length > 0,
    }));
    const rows = markActiveBidGroups(rawRows);
    const periods = new Set(rows.map(r => `${r.month} ${r.year}`)).size;
    return { rows, periods };
  }

  async getLatestPilotOutcomes(input: {
    seniorityNumber: number;
    base: string;
    aircraft: string;
  }) {
    const fleet = this.fleetMatches('aircraft', input.aircraft);
    const rows = await db.execute(sql`
      WITH latest AS (
        SELECT year, month
        FROM reasons_report_preferences
        WHERE pilot_seniority_number = ${input.seniorityNumber}
          AND upper(trim(base)) = ${input.base} ${fleet}
        ORDER BY year DESC,
          array_position(
            ARRAY['JAN','FEB','MAR','APR','MAY','JUN','JUL','AUG','SEP','OCT','NOV','DEC'],
            upper(left(trim(month), 3))
          ) DESC
        LIMIT 1
      )
      SELECT r.preference_number, r.preference_text, r.outcome,
        r.outcome_detail, r.awarded_pairing_numbers, r.report_banners,
        r.month, r.year
      FROM reasons_report_preferences r
      JOIN latest l ON l.year = r.year AND l.month = r.month
      WHERE r.pilot_seniority_number = ${input.seniorityNumber}
        AND upper(trim(r.base)) = ${input.base}
        ${this.fleetMatches('r.aircraft', input.aircraft)}
      ORDER BY r.preference_number
    `);
    const raw = (rows.rows as any[]).map(row => ({
      preferenceNumber: Number(row.preference_number),
      preferenceText: String(row.preference_text),
      outcome: String(row.outcome),
      outcomeDetail: row.outcome_detail ? String(row.outcome_detail) : null,
      awardedPairingNumbers: Array.isArray(row.awarded_pairing_numbers)
        ? row.awarded_pairing_numbers.map(String)
        : [],
      month: String(row.month),
      year: Number(row.year),
      bidGroup: Array.isArray(row.report_banners)
        ? row.report_banners.find((banner: unknown) =>
            String(banner).startsWith('Bid Group ')
          )
        : undefined,
      producedAward:
        Array.isArray(row.awarded_pairing_numbers) &&
        row.awarded_pairing_numbers.length > 0,
      reportBanners: Array.isArray(row.report_banners)
        ? row.report_banners
        : [],
    }));
    const preferences = markActiveBidGroups(raw).map(row => ({
      preferenceNumber: row.preferenceNumber,
      preferenceText: row.preferenceText,
      outcome: row.outcome,
      outcomeDetail: row.outcomeDetail,
      awardedPairingNumbers: row.awardedPairingNumbers,
      bidGroup: row.bidGroup,
      groupActive: row.groupActive,
      ...parseOutcomeMetrics(row.outcome, row.outcomeDetail),
    }));
    const reportBanners = [
      ...new Set(raw.flatMap(row => row.reportBanners.map(String))),
    ];
    return {
      period: raw[0] ? `${raw[0].month} ${raw[0].year}` : null,
      creditWindow:
        reportBanners.find(banner => banner.startsWith('Window ')) ?? null,
      preAwards: reportBanners.filter(banner =>
        banner.startsWith('Pre-Award ')
      ),
      preferences,
    };
  }
}

export const storage = new DatabaseStorage();
