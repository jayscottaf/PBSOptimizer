/**
 * The trip list's filters, sort and "hide conflicts" choice, kept in this
 * browser so they survive a refresh or a new upload until the pilot clears
 * them. Everything here is a per-device convenience: reads and writes never
 * throw, and a missing or unreadable value just means "start clean".
 */
const KEY = 'pbs.savedView.v1';

/** The bid month the filters were set on, and the chip cutoffs then. */
export interface ViewContext {
  /** "2027-01" */
  period: string;
  /** High Credit/Day chip cutoff (decimal hours). */
  creditPerDay: number | null;
  /** High C/B chip cutoff. */
  creditBlock: number | null;
}

export interface SavedView {
  filters: Record<string, unknown>;
  sortColumn?: string | null;
  sortDirection?: 'asc' | 'desc';
  hideConflicts?: boolean;
  context?: ViewContext | null;
}

/** The filter keys the High Credit/Day and High C/B chips set. */
const CHIP_KEYS = {
  creditPerDay: 'averageDailyCreditMin',
  creditBlock: 'efficiency',
} as const;

/**
 * Filter changes for a move to another package. A different bid month drops
 * Days off (dates from another month) and chip filters still at the old
 * month's cutoff; the same month (a re-upload, another fleet) moves those
 * chip filters to the new cutoff. Filters typed by hand are left alone.
 * Returns only the keys to change (undefined = remove).
 */
export function filtersForNewPackage(
  filters: Record<string, unknown>,
  previous: ViewContext,
  next: ViewContext
): Record<string, unknown> {
  const changes: Record<string, unknown> = {};
  const sameMonth = previous.period === next.period;
  if (!sameMonth && filters.preferredDaysOff !== undefined) {
    changes.preferredDaysOff = undefined;
  }
  for (const chip of ['creditPerDay', 'creditBlock'] as const) {
    const key = CHIP_KEYS[chip];
    const value = filters[key];
    const oldCutoff = previous[chip];
    if (value === undefined || oldCutoff === null || value !== oldCutoff) {
      continue;
    }
    if (!sameMonth || next[chip] === null) changes[key] = undefined;
    else if (next[chip] !== oldCutoff) changes[key] = next[chip];
  }
  return changes;
}

/** Drop empty values; dates travel as ISO strings. */
export function serializeView(view: SavedView): string {
  const filters: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(view.filters)) {
    if (value === undefined || value === null || value === '') continue;
    if (Array.isArray(value) && value.length === 0) continue;
    filters[key] = value;
  }
  return JSON.stringify({ ...view, filters });
}

export function parseView(raw: string | null): SavedView | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return null;
    const filters =
      parsed.filters && typeof parsed.filters === 'object'
        ? { ...parsed.filters }
        : {};
    // Days off are Dates in the filter state.
    if (Array.isArray(filters.preferredDaysOff)) {
      const dates = filters.preferredDaysOff
        .map((value: unknown) => new Date(String(value)))
        .filter((date: Date) => !Number.isNaN(date.getTime()));
      if (dates.length) filters.preferredDaysOff = dates;
      else delete filters.preferredDaysOff;
    }
    return {
      filters,
      sortColumn:
        typeof parsed.sortColumn === 'string' ? parsed.sortColumn : undefined,
      sortDirection:
        parsed.sortDirection === 'asc' || parsed.sortDirection === 'desc'
          ? parsed.sortDirection
          : undefined,
      hideConflicts:
        typeof parsed.hideConflicts === 'boolean'
          ? parsed.hideConflicts
          : undefined,
      context:
        parsed.context && typeof parsed.context.period === 'string'
          ? {
              period: parsed.context.period,
              creditPerDay:
                typeof parsed.context.creditPerDay === 'number'
                  ? parsed.context.creditPerDay
                  : null,
              creditBlock:
                typeof parsed.context.creditBlock === 'number'
                  ? parsed.context.creditBlock
                  : null,
            }
          : null,
    };
  } catch {
    return null;
  }
}

export function readSavedView(): SavedView | null {
  try {
    return parseView(localStorage.getItem(KEY));
  } catch {
    return null;
  }
}

export function writeSavedView(view: SavedView) {
  try {
    localStorage.setItem(KEY, serializeView(view));
  } catch {
    // Private mode or full storage: filters just won't survive a refresh.
  }
}
