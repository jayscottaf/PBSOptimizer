/**
 * The trip list's filters, sort and "hide conflicts" choice, kept in this
 * browser so they survive a refresh or a new upload until the pilot clears
 * them. Everything here is a per-device convenience: reads and writes never
 * throw, and a missing or unreadable value just means "start clean".
 */
const KEY = 'pbs.savedView.v1';

export interface SavedView {
  filters: Record<string, unknown>;
  sortColumn?: string | null;
  sortDirection?: 'asc' | 'desc';
  hideConflicts?: boolean;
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
