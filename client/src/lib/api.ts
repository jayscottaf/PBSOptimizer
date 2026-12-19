import { createDatasetLoader } from './pairing-dataset';
import { apiRequest } from './queryClient';
import {
  cacheKeyForPairings,
  clearAllCache as clearOfflineCache,
  savePairingsCache,
  loadPairingsCache,
  saveFullPairingsCache,
  loadFullPairingsCache,
} from './offlineCache';
import type { DraftBid, SimulationResult } from '@shared/bidTypes';
import type { CalendarEntryKind } from '@shared/schema';
import type { LineForCalendar } from './line-calendar';

export interface BidEntryStep {
  expectText: string;
  actions: string[];
  why?: string;
}
export interface BidEntryGroup {
  title: string;
  groupAction: string;
  steps: BidEntryStep[];
}
export interface BidExportResult {
  text: string;
  lines: string[];
  warnings: string[];
  entrySteps: BidEntryGroup[];
}
export interface BidPackage {
  id: number;
  name: string;
  month: string;
  year: number;
  base: string;
  aircraft: string;
  uploadedAt: string;
  status: string;
  alvTable?: unknown;
}

export interface Pairing {
  id: number;
  bidPackageId: number;
  pairingNumber: string;
  effectiveDates: string;
  route: string;
  creditHours: string;
  blockHours: string;
  tafb: string;
  fdp?: string;
  payHours?: string;
  sitEdpPay?: string;
  carveouts?: string;
  deadheads: number;
  layovers: any;
  flightSegments: any;
  fullTextBlock?: string;
  checkInTime?: string;
  operatingDows?: number[] | null;
  exceptDates?: string[] | null;
  holdProbability: number;
  holdProbabilityReasoning?: string[]; // Added reasoning array
  pairingDays?: number;
  seniorityPercentage?: number; // Added seniorityPercentage
}

export interface SearchFilters {
  [key: string]: string | number | boolean | Date[] | string[] | undefined;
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
  efficiency?: number;
  seniorityPercentage?: number;
  preferredDaysOff?: Date[];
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
  page?: number;
  limit?: number;
  sortBy?: string;
  sortOrder?: 'asc' | 'desc';
}

// Add this type for the new response format
interface SearchPairingsResponse {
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
}

const API_BASE = ''; // Assuming API_BASE is defined elsewhere or is an empty string for local context.

export async function getApiErrorMessage(
  response: Response,
  fallback = response.statusText || 'Request failed'
): Promise<string> {
  const text = await response.text();
  if (!text) {
    return fallback;
  }

  try {
    const data = JSON.parse(text) as { message?: string; error?: string };
    return data.message || data.error || fallback;
  } catch {
    return text;
  }
}

const loadDataset = createDatasetLoader<Pairing>({
  read: loadPairingsCache,
  write: savePairingsCache,
});

export const api = {
  // Bid packages
  getBidPackages: async (): Promise<BidPackage[]> => {
    try {
      const response = await apiRequest('GET', '/api/bid-packages');
      const data = await response.json();
      await savePairingsCache('bid-packages:v1', data).catch(() => {});
      return data;
    } catch (error) {
      if (typeof navigator !== 'undefined' && !navigator.onLine) {
        const cached = await loadPairingsCache<BidPackage[]>(
          'bid-packages:v1'
        ).catch(() => undefined);
        if (cached) return cached;
      }
      throw error;
    }
  },

  // Bid builder: simulate a structured draft bid against a bid package
  simulateBid: async (
    bidPackageId: number,
    bid: DraftBid,
    opts?: { alv?: number; threshold?: number; position?: 'A' | 'B' }
  ): Promise<SimulationResult> => {
    const response = await apiRequest('POST', '/api/bid/simulate', {
      bidPackageId,
      bid,
      ...opts,
    });
    return response.json();
  },

  // Bid builder: render a draft bid to review-ready NAVBLUE text
  exportBid: async (bid: DraftBid): Promise<BidExportResult> => {
    const response = await apiRequest('POST', '/api/bid/export', { bid });
    return response.json();
  },

  // Optimizer: generate a draft bid from the pilot's profile + package
  optimizeBid: async (
    bidPackageId: number,
    userId?: number,
    overrides?: Record<string, unknown>,
    depth?: 'auto' | 'compact' | 'deep'
  ): Promise<{
    bid: DraftBid;
    rationale: string[];
    group1Completion: number;
    simulation: SimulationResult;
    profileSource: string;
  }> => {
    const response = await apiRequest('POST', '/api/optimize-bid', {
      bidPackageId,
      userId,
      overrides,
      depth,
    });
    return response.json();
  },

  // Get unique layover locations for a bid package
  getLayoverLocations: async (bidPackageId: number): Promise<string[]> => {
    const response = await apiRequest(
      'GET',
      `/api/layover-locations?bidPackageId=${bidPackageId}`
    );
    return response.json();
  },

  loadPairingDataset: async (
    bidPackageId: number,
    seniorityPercentile: number,
    profileRevision: string,
    packageRevision: string
  ) => {
    const key = `${cacheKeyForPairings(bidPackageId, { seniorityPercentile, packageRevision }, profileRevision)}:dataset:v1`;
    return loadDataset(key, async () => {
      const response = await fetch(
        `/api/bid-packages/${bidPackageId}/dataset?seniorityPercentile=${seniorityPercentile}`,
        { credentials: 'include' }
      );
      if (!response.ok)
        throw Object.assign(new Error('Failed to load pairing dataset'), {
          status: response.status,
        });
      return response.json();
    });
  },

  uploadBidPackage: async (
    file: File,
    data: {
      name: string;
      month: string;
      year: number;
      base: string;
      aircraft: string;
    }
  ) => {
    const formData = new FormData();
    formData.append('bidPackage', file);
    formData.append('name', data.name);
    formData.append('month', data.month);
    formData.append('year', data.year.toString());
    formData.append('base', data.base);
    formData.append('aircraft', data.aircraft);

    const response = await fetch('/api/upload', {
      method: 'POST',
      body: formData,
      credentials: 'include',
    });

    if (!response.ok) {
      throw new Error(
        await getApiErrorMessage(response, 'Failed to upload bid package')
      );
    }

    return response.json();
  },

  uploadWideSchedule: async (file: File) => {
    const formData = new FormData();
    formData.append('wideSchedule', file);
    const response = await fetch('/api/wide-schedules/upload', {
      method: 'POST',
      body: formData,
      credentials: 'include',
    });
    if (!response.ok) {
      throw new Error(
        await getApiErrorMessage(response, 'Failed to upload wide schedule')
      );
    }
    return response.json() as Promise<{
      category: string;
      base: string;
      aircraft: string;
      position: string;
      month: string;
      year: number;
      linesStored: number;
      regularLines: number;
      reserveLines: number;
      openLines: number;
      privacy: string;
      /** The uploader's own line (by profile seniority), when on the report. */
      yourLine: LineForCalendar | null;
    }>;
  },

  /** A pilot's line from a stored wide schedule, as calendar items. */
  getWideLine: async (params: {
    month: string;
    year: number;
    base: string;
    aircraft: string;
    position: string;
    seniority: number;
  }): Promise<LineForCalendar> => {
    const query = new URLSearchParams(
      Object.entries(params).map(([key, value]) => [key, String(value)])
    );
    const response = await fetch(`/api/wide-schedules/line?${query}`, {
      credentials: 'include',
    });
    if (!response.ok) {
      throw new Error(
        await getApiErrorMessage(response, 'Could not find that line')
      );
    }
    return response.json();
  },

  /** A calendar entry that is not a bid-package trip. */
  addCalendarEntry: async (entry: {
    userId: number;
    kind: CalendarEntryKind;
    title: string;
    startDate: Date;
    endDate: Date;
    creditHours?: number | null;
    notes?: string | null;
  }) => {
    const response = await fetch('/api/calendar/entries', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify({
        ...entry,
        startDate: entry.startDate.toISOString(),
        endDate: entry.endDate.toISOString(),
      }),
    });
    if (!response.ok) {
      throw new Error(
        await getApiErrorMessage(response, 'Failed to add calendar entry')
      );
    }
    return response.json();
  },

  /** Removes one calendar entry (trip departure or activity). */
  removeCalendarEntry: async (userId: number, eventId: number) => {
    const response = await fetch(
      `/api/calendar/entries/${eventId}?userId=${userId}`,
      { method: 'DELETE', credentials: 'include' }
    );
    if (!response.ok) {
      throw new Error(
        await getApiErrorMessage(response, 'Failed to remove calendar entry')
      );
    }
    return response.json();
  },

  // Pairings
  getPairings: async (
    bidPackageId?: number,
    userId?: string | number
  ): Promise<Pairing[]> => {
    const key = cacheKeyForPairings(bidPackageId, undefined, userId);
    try {
      const url = bidPackageId
        ? `/api/pairings?bidPackageId=${bidPackageId}`
        : '/api/pairings';
      const response = await apiRequest('GET', url);
      const data = await response.json();
      const list = Array.isArray(data) ? data : [];
      // Save to offline cache
      savePairingsCache(key, list).catch(() => {});
      return list;
    } catch (error) {
      // Offline/read error → return cached if present
      const cached = await loadPairingsCache<Pairing[]>(key);
      if (cached) {
        return cached;
      }
      return [];
    }
  },

  searchPairings: async (
    filters: SearchFilters,
    userId?: string | number
  ): Promise<SearchPairingsResponse> => {
    try {
      const response = await fetch('/api/pairings/search', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(filters),
      });

      if (!response.ok) {
        throw new Error('Failed to search pairings');
      }
      const data = await response.json();
      // Cache the full result
      const list = data?.pairings ?? (Array.isArray(data) ? data : []);
      const key = cacheKeyForPairings(filters.bidPackageId, filters, userId);
      saveFullPairingsCache(key, list).catch(() => {});

      return data;
    } catch (error) {
      console.error('Error searching pairings:', error);
      // Offline/read failure: fall back to cache if we have one for this
      // exact query. Otherwise rethrow — silently resolving to an empty
      // list here made a genuine fetch failure indistinguishable from "no
      // pairings match," so React Query's error state was never reachable
      // and the table just rendered the misleading "upload a bid package"
      // empty state instead of a retry prompt.
      const key = cacheKeyForPairings(filters.bidPackageId, filters, userId);
      const cached = await loadFullPairingsCache<Pairing[]>(key);
      if (cached) {
        return {
          pairings: cached,
          statistics: {
            likelyToHold: 0,
            highCredit: 0,
            ratioBreakdown: { excellent: 0, good: 0, average: 0, poor: 0 },
          },
        };
      }
      throw error;
    }
  },

  getPairing: async (id: number): Promise<Pairing> => {
    const response = await apiRequest('GET', `/api/pairings/${id}`);
    return response.json();
  },

  // User
  createOrUpdateUser: async (data: {
    name?: string;
    seniorityNumber: number;
    position: string;
    base: string;
    aircraft: string;
  }) => {
    const response = await apiRequest('POST', '/api/user', data);
    return response.json();
  },

  // Link this device to an existing profile using its sync PIN.
  linkDevice: async (pin: string) => {
    const response = await apiRequest('POST', '/api/user/link-device', { pin });
    return response.json();
  },

  // Set or change the sync PIN used to link additional devices.
  setSyncPin: async (userId: number, pin: string) => {
    const response = await apiRequest('PATCH', '/api/user/pin', {
      userId,
      pin,
    });
    return response.json();
  },

  getChatSessionsForUser: async (userId: number) => {
    const response = await apiRequest(
      'GET',
      `/api/chat-history/user/${userId}/sessions`
    );
    return response.json();
  },

  // Favorites
  addFavorite: async (userId: number, pairingId: number) => {
    const response = await fetch('/api/favorites', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ userId, pairingId }),
    });
    if (!response.ok) {
      throw new Error('Failed to add favorite');
    }
    return response.json();
  },

  removeFavorite: async (userId: number, pairingId: number) => {
    const response = await fetch('/api/favorites', {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ userId, pairingId }),
    });
    if (!response.ok) {
      throw new Error('Failed to remove favorite');
    }
    return response.json();
  },

  addToCalendar: async (
    userId: number,
    pairingId: number,
    startDate: Date,
    endDate: Date,
    source: 'wide' | 'manual' = 'manual'
  ) => {
    console.log('API: Adding to calendar with params:', {
      userId,
      pairingId,
      startDate: startDate.toISOString(),
      endDate: endDate.toISOString(),
    });
    try {
      const response = await fetch('/api/calendar', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          userId,
          pairingId,
          notes: source === 'wide' ? '[pbs:wide]' : '[pbs:manual]',
          startDate: startDate.toISOString(),
          endDate: endDate.toISOString(),
        }),
      });
      console.log('API: Response status:', response.status);
      console.log(
        'API: Response headers:',
        Object.fromEntries(response.headers.entries())
      );

      if (!response.ok) {
        const errorText = await response.text();
        console.error('API: Error response:', errorText);
        throw new Error(
          `Failed to add to calendar (HTTP ${response.status}): ${errorText}`
        );
      }

      const result = await response.json();
      console.log('API: Success response:', result);
      return result;
    } catch (error) {
      console.error('API: Network or parsing error:', error);
      throw error;
    }
  },

  removeFromCalendar: async (userId: number, pairingId: number) => {
    const response = await fetch('/api/calendar', {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ userId, pairingId }),
    });
    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(`Failed to remove from calendar: ${errorText}`);
    }
    return response.json();
  },

  getFavorites: async (userId: number): Promise<Pairing[]> => {
    const response = await apiRequest('GET', `/api/favorites/${userId}`);
    return response.json();
  },

  // History (DEPRECATED - use getSimilarBidHistory instead)
  getBidHistory: async (pairingNumber: string) => {
    const response = await apiRequest('GET', `/api/history/${pairingNumber}`);
    return response.json();
  },

  // Get similar historical pairings using fingerprint matching
  getSimilarBidHistory: async (
    pairingId: number,
    base?: string,
    aircraft?: string
  ) => {
    const params = new URLSearchParams();
    if (base) params.append('base', base);
    if (aircraft) params.append('aircraft', aircraft);
    const queryString = params.toString();
    const url = `/api/history/similar/${pairingId}${queryString ? `?${queryString}` : ''}`;
    const response = await apiRequest('GET', url);
    return response.json();
  },

  // AI Chat Analysis
  async analyzePairings(
    question: string,
    bidPackageId?: number,
    sessionId?: string
  ) {
    // The server resolves seniority from the selected package's category.
    const response = await fetch('/api/askAssistant', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        question,
        bidPackageId,
        sessionId,
      }),
    });

    if (!response.ok) {
      throw new Error('Failed to get response from PBS Assistant');
    }

    const result = await response.json();
    return {
      response: result.reply,
      data: result.data || null,
    };
  },

  // Chat History
  async getChatHistory(sessionId: string) {
    const response = await apiRequest('GET', `/api/chat-history/${sessionId}`);
    return response.json();
  },

  async saveChatMessage(data: {
    sessionId: string;
    userId?: number;
    bidPackageId?: number;
    messageType: 'user' | 'assistant';
    content: string;
    messageData?: any;
  }) {
    const response = await apiRequest('POST', '/api/chat-history', data);
    return response.json();
  },

  async clearChatHistory(sessionId: string) {
    const response = await apiRequest(
      'DELETE',
      `/api/chat-history/${sessionId}`
    );
    return response.json();
  },

  // Cache management
  async clearLocalCache(): Promise<void> {
    await clearOfflineCache();
  },
};
