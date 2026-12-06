import type { Band } from '@shared/package-bands';

/** Pill colours for a package band, matching the table's existing badges. */
export const BAND_PILL: Record<Band, string> = {
  high: 'text-green-700 dark:text-green-400 bg-green-100 dark:bg-green-950',
  mid: 'text-foreground',
  low: 'text-red-700 dark:text-red-400 bg-red-100 dark:bg-red-950',
};

/** Text-only colours, for small print such as a phone card's detail line. */
export const BAND_TEXT: Record<Band, string> = {
  high: 'text-green-700 dark:text-green-400',
  mid: 'text-muted-foreground',
  low: 'text-red-700 dark:text-red-400',
};

/** Words for the colour, so it isn't conveyed by colour alone. */
export const BAND_LABEL: Record<Band, string> = {
  high: "Best quarter of this month's trips",
  mid: "Middle of this month's trips",
  low: "Bottom quarter of this month's trips",
};
