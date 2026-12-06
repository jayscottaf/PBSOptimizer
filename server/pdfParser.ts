import {
  printedDurationHours,
  printedDurationMinutes,
  formatDuration,
} from '../shared/durations';
import fs from 'fs';
import path from 'path';
// Import the internal module directly. pdf-parse's index.js has a debug block
// that runs at module load and tries to readFileSync a non-existent test PDF,
// which throws ENOENT on any environment that isn't the package's own source dir.
import pdfParse from 'pdf-parse/lib/pdf-parse.js';
import { storage } from './storage';
import type { InsertPairing } from '../shared/schema';
import { samplePdfText } from './samplePdfText';
import { HoldProbabilityCalculator } from './holdProbabilityCalculator';
import { extractBaseAndAircraft } from './lib/packageHeader';
import { columnAwarePageRender } from './lib/column-page-text';
import {
  checkParsedPairing,
  type PairingParseWarning,
} from './lib/pairing-parse-checks';
import {
  parseEffectiveRangeText,
  parseOperatingDays,
} from '../shared/operatingDays';
import {
  attachPublishedBidAnalytics,
  attachCarryOutCreditAllocations,
  parseBidCategoryParameters,
  parseCarryOutCreditAllocations,
} from './lib/bid-package-parameters';

const MONTH_NAMES = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
];

interface FlightSegment {
  date: string;
  flightNumber: string;
  departure: string;
  departureTime: string;
  arrival: string;
  arrivalTime: string;
  blockTime: string;
  turnTime?: string;
  layover?: string;
  isDeadhead?: boolean;
}

interface Layover {
  city: string;
  hotel?: string;
  duration: string;
}

interface ParsedPairing {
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
  layovers: Layover[];
  flightSegments: FlightSegment[];
  fullTextBlock: string;
  holdProbability: number;
  pairingDays: number;
  checkInTime?: string;
  /** Weekdays the trip may start on (0=Sun..6=Sat); null = unrestricted. */
  operatingDows?: number[] | null;
  /** Dates the trip skips, as printed ("AUG 13"). */
  exceptDates?: string[];
  /** Problems found while parsing (see lib/pairing-parse-checks). */
  parseWarnings?: string[];
}

/** What an upload's parse found, returned to the uploader. */
export interface ParseReport {
  pairingsParsed: number;
  /** Trips that need review, one entry per problem. */
  warnings: PairingParseWarning[];
}

export class PDFParser {
  // Calculate hold probability using new tiered logic with seasonal adjustments
  private calculateHoldProbability(
    pairing: ParsedPairing,
    pairingFrequency: number,
    userSeniorityPercentile?: number,
    bidMonth?: string
  ): number {
    // Use provided seniority percentile, default to 50 if not provided
    const seniorityPercentile =
      userSeniorityPercentile !== undefined ? userSeniorityPercentile : 50; // Middle seniority as default

    // Extract layover cities for location-based adjustments
    const layoverCities =
      pairing.layovers?.map(l => l.city).filter(c => c) || [];

    const desirabilityScore =
      HoldProbabilityCalculator.calculateDesirabilityScore(pairing, bidMonth);
    const result = HoldProbabilityCalculator.calculateHoldProbability({
      seniorityPercentile,
      desirabilityScore,
      pairingFrequency,
      includesDeadheads: pairing.deadheads,
      bidMonth,
      layoverCities,
    });

    return result.probability;
  }

  /**
   * Read one stored trip's report text again with the current parser (for
   * fixing trips stored by an older version, see lib/reread-trips).
   */
  rereadBlock(block: string): ParsedPairing | null {
    return this.parsePairingBlock(block, null);
  }

  private extractTafbDays(tafb: string): number {
    const match = tafb.match(/(\d+)d/);
    return match ? parseInt(match[1]) : 1;
  }

  private parseRoute(flightSegments: FlightSegment[]): string {
    // Build the complete route path in chronological order
    const routePath: string[] = [];

    if (flightSegments.length === 0) {
      return '';
    }

    // Sort segments by date and time for proper chronological order
    const sortedSegments = [...flightSegments].sort((a, b) => {
      // First sort by date letter (A, B, C, ... — widebody trips run past E)
      const dateCompare = a.date.localeCompare(b.date);
      if (dateCompare !== 0) {
        return dateCompare;
      }

      // Then sort by departure time within the same date
      return a.departureTime.localeCompare(b.departureTime);
    });

    // Start with the first departure airport
    if (sortedSegments.length > 0) {
      routePath.push(sortedSegments[0].departure);
    }

    // Add each arrival airport in chronological order
    for (const segment of sortedSegments) {
      routePath.push(segment.arrival);
    }

    // Remove consecutive duplicates while preserving the full journey
    const cleanedRoute: string[] = [];
    for (let i = 0; i < routePath.length; i++) {
      if (i === 0 || routePath[i] !== routePath[i - 1]) {
        cleanedRoute.push(routePath[i]);
      }
    }

    return cleanedRoute.join('-');
  }

  private extractALVTable(text: string): {
    alvTable: any[];
    defaultALV: number | null;
  } {
    const categoryParameters = parseBidCategoryParameters(text);
    if (categoryParameters.length > 0) {
      return {
        alvTable: categoryParameters,
        // This document-wide table covers every category, so its first row is
        // not a safe package default. Callers match the category-specific row.
        defaultALV: null,
      };
    }

    const lines = text.split('\n');
    const alvTable: any[] = [];
    let defaultALV: number | null = null;
    let inALVSection = false;

    console.log('Starting ALV table extraction...');

    // Look for ALV section in the entire document (not just first 50 lines)
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].trim();

      // Detect start of ALV section
      if (line.match(/ALV|Average\s+Line\s+Value/i)) {
        inALVSection = true;
        console.log(`ALV section detected at line ${i}: "${line}"`);

        // Try to extract default ALV from header
        const alvHeaderMatch = line.match(/ALV[:\s]+(\d{1,3})[:\.](\d{2})/i);
        if (alvHeaderMatch && !defaultALV) {
          const hours = parseInt(alvHeaderMatch[1]);
          const minutes = parseInt(alvHeaderMatch[2]);
          defaultALV = hours + minutes / 60;
          console.log(
            `✅ Found default ALV in header: ${defaultALV.toFixed(2)} hours`
          );
        }
      }

      // Stop parsing after ALV section if we hit another major section
      if (
        inALVSection &&
        line.match(/^(PAIRING|#\d{4}|EFFECTIVE|DAY\s+[A-J])/)
      ) {
        console.log(`ALV section ended at line ${i}`);
        break;
      }

      // Skip if not in ALV section yet
      if (!inALVSection && i > 100) continue;

      // Pattern 1: Standard format "NYC 220 B    72:00" or "NYC A220 B    72.00"
      // Captures: BASE(3-letter) AIRCRAFT(alphanumeric) POSITION(1-2 letters) HOURS
      const alvRowMatch = line.match(
        /^([A-Z]{2,3})\s+([\w\d-]+)\s+([A-Z]{1,2})\s+(\d{1,3})[:\.](\d{2})/
      );
      if (alvRowMatch) {
        const base = alvRowMatch[1];
        const aircraft = alvRowMatch[2];
        const position = alvRowMatch[3];
        const hours = parseInt(alvRowMatch[4]);
        const minutes = parseInt(alvRowMatch[5]);
        const alvHours = hours + minutes / 60;

        // Avoid duplicates
        const exists = alvTable.some(
          row =>
            row.base === base &&
            row.aircraft === aircraft &&
            row.position === position
        );

        if (!exists) {
          alvTable.push({
            base,
            aircraft,
            position,
            alvHours,
            displayName: `${base} ${aircraft} ${position}`,
          });
          console.log(
            `✅ Found ALV row: ${base} ${aircraft} ${position} = ${alvHours.toFixed(2)}h`
          );
        }
      }

      // Pattern 2: Full city name format "NEW YORK CITY 220 B    72:00"
      const alvRowAltMatch = line.match(
        /^(NEW\s+YORK\s+CITY|NEWARK|LOS\s+ANGELES|SAN\s+FRANCISCO)\s+([\w\d-]+)\s+([A-Z]{1,2})\s+(\d{1,3})[:\.](\d{2})/i
      );
      if (alvRowAltMatch) {
        const baseFull = alvRowAltMatch[1];
        const baseMap: Record<string, string> = {
          'NEW YORK CITY': 'NYC',
          NEWARK: 'EWR',
          'LOS ANGELES': 'LAX',
          'SAN FRANCISCO': 'SFO',
        };
        const base =
          baseMap[baseFull.toUpperCase().trim()] ||
          baseFull.substring(0, 3).toUpperCase();
        const aircraft = alvRowAltMatch[2];
        const position = alvRowAltMatch[3];
        const hours = parseInt(alvRowAltMatch[4]);
        const minutes = parseInt(alvRowAltMatch[5]);
        const alvHours = hours + minutes / 60;

        const exists = alvTable.some(
          row =>
            row.base === base &&
            row.aircraft === aircraft &&
            row.position === position
        );

        if (!exists) {
          alvTable.push({
            base,
            aircraft,
            position,
            alvHours,
            displayName: `${base} ${aircraft} ${position}`,
          });
          console.log(
            `✅ Found ALV row (full name): ${base} ${aircraft} ${position} = ${alvHours.toFixed(2)}h`
          );
        }
      }
    }

    console.log(`\n=== ALV Extraction Summary ===`);
    console.log(`Total entries found: ${alvTable.length}`);
    console.log(
      `Default ALV: ${defaultALV ? defaultALV.toFixed(2) + 'h' : 'Not found'}`
    );
    if (alvTable.length > 0) {
      console.log('Entries:');
      alvTable.forEach(entry => {
        console.log(`  - ${entry.displayName}: ${entry.alvHours.toFixed(2)}h`);
      });
    }
    console.log(`==============================\n`);

    return { alvTable, defaultALV };
  }

  private extractBidPeriod(
    text: string
  ): { startDate: string; endDate: string } | null {
    const lines = text.split('\n');
    const monthMap: { [key: string]: number } = {
      january: 0,
      jan: 0,
      february: 1,
      feb: 1,
      march: 2,
      mar: 2,
      april: 3,
      apr: 3,
      may: 4,
      june: 5,
      jun: 5,
      july: 6,
      jul: 6,
      august: 7,
      aug: 7,
      september: 8,
      sep: 8,
      sept: 8,
      october: 9,
      oct: 9,
      november: 10,
      nov: 10,
      december: 11,
      dec: 11,
    };
    for (let i = 0; i < Math.min(20, lines.length); i++) {
      const line = lines[i].trim();
      const m = line.match(
        /([A-Za-z]+)\s+(\d{1,2}),\s+(\d{4})\s*[–-]\s*([A-Za-z]+)\s+(\d{1,2}),\s+(\d{4})/
      );
      if (!m) continue;
      const sm = monthMap[m[1].toLowerCase()];
      const em = monthMap[m[4].toLowerCase()];
      if (sm === undefined || em === undefined) continue;
      const startDate = new Date(parseInt(m[3]), sm, parseInt(m[2]));
      const endDate = new Date(parseInt(m[6]), em, parseInt(m[5]));
      const iso = (d: Date) =>
        `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
      return { startDate: iso(startDate), endDate: iso(endDate) };
    }
    return null;
  }

  private extractBidPackageDate(text: string): string | null {
    const lines = text.split('\n');

    // Look for the bid package header information in the first few lines
    for (let i = 0; i < Math.min(20, lines.length); i++) {
      const line = lines[i].trim();

      // Pattern 1: Look for "PILOT BID PACKAGE" followed by month/year
      // Example: "NEW YORK CITY 220 PILOT BID PACKAGE September 2025"
      // This is the PRIMARY pattern - the yellow highlighted date in the screenshot
      const bidPackageMatch = line.match(
        /PILOT\s+BID\s+PACKAGE\s+([A-Za-z]+\s+\d{4})/i
      );
      if (bidPackageMatch) {
        const monthYear = bidPackageMatch[1];
        console.log(`Found bid package date from header: ${monthYear}`);
        return monthYear;
      }

      // Pattern 2: Look for month year pattern near the top
      // Example: "September 2025" or "SEP 2025"
      // This catches standalone month/year that might be the bid package month
      const monthYearMatch = line.match(
        /\b(January|February|March|April|May|June|July|August|September|October|November|December|JAN|FEB|MAR|APR|MAY|JUN|JUL|AUG|SEP|OCT|NOV|DEC)\s+\d{4}\b/i
      );
      if (monthYearMatch) {
        const monthYear = monthYearMatch[0];
        console.log(
          `Found bid package date from month/year pattern: ${monthYear}`
        );
        return monthYear;
      }
    }

    // Pattern 2b: the cover page wraps, so the package month and its year can
    // land on different lines and never match a single-line pattern:
    //   "220                                      September  "
    //   "PILOT BID PACKAGE  2026 "
    // Pair a standalone month with the nearest following year. A month that is
    // immediately followed by a day number belongs to the bid-period range
    // ("August 31, 2026 – ..."), which names the period, not the package.
    const MONTH_WORD =
      /\b(January|February|March|April|May|June|July|August|September|October|November|December)\b/i;
    for (let i = 0; i < Math.min(20, lines.length); i++) {
      const match = lines[i].match(MONTH_WORD);
      if (!match) {
        continue;
      }
      const rest = lines[i].slice((match.index ?? 0) + match[0].length);
      if (/^\s*\d{1,2}\s*,/.test(rest)) {
        continue; // part of a "Month D, YYYY" date range
      }
      for (let j = i; j <= Math.min(i + 2, lines.length - 1); j++) {
        const yearMatch = lines[j].match(/\b(20\d{2})\b/);
        if (yearMatch) {
          const name = match[1];
          const monthYear = `${name[0].toUpperCase()}${name.slice(1).toLowerCase()} ${yearMatch[1]}`;
          console.log(
            `Found bid package date from wrapped header: ${monthYear}`
          );
          return monthYear;
        }
      }
    }

    // Pattern 3: Look for the specific header format from the image
    // The header shows "NEW YORK CITY 220 PILOT BID PACKAGE" and the month appears separately
    // We need to look for lines that contain "PILOT BID PACKAGE" and then find the month in nearby lines
    for (let i = 0; i < Math.min(20, lines.length); i++) {
      const line = lines[i].trim();

      // Check if this line contains "PILOT BID PACKAGE"
      if (line.includes('PILOT BID PACKAGE')) {
        console.log(`Found PILOT BID PACKAGE header on line ${i}: "${line}"`);

        // Look in the next few lines for the month/year
        for (let j = i + 1; j < Math.min(i + 5, lines.length); j++) {
          const nextLine = lines[j].trim();
          const monthYearMatch = nextLine.match(
            /\b(January|February|March|April|May|June|July|August|September|October|November|December|JAN|FEB|MAR|APR|MAY|JUN|JUL|AUG|SEP|OCT|NOV|DEC)\s+\d{4}\b/i
          );
          if (monthYearMatch) {
            const monthYear = monthYearMatch[0];
            console.log(
              `Found bid package date near PILOT BID PACKAGE header: ${monthYear}`
            );
            return monthYear;
          }
        }
      }
    }

    // Pattern 4: Look for date range that includes the bid period (LAST RESORT)
    // Example: "August 31, 2025 – September 30, 2025"
    // This should only be used if we can't find the actual bid package month from the header
    for (let i = 0; i < Math.min(20, lines.length); i++) {
      const line = lines[i].trim();
      const dateRangeMatch = line.match(
        /([A-Za-z]+)\s+(\d{1,2}),\s+(\d{4})\s*[–-]\s*([A-Za-z]+)\s+(\d{1,2}),\s+(\d{4})/
      );
      if (dateRangeMatch) {
        const [, startMonth, startDay, startYear, endMonth, endDay, endYear] =
          dateRangeMatch;

        if (startMonth !== endMonth || startYear !== endYear) {
          // The package is named after the month owning MOST of the period,
          // which is not always the start month. Both shapes occur:
          //   May 2 – Jun 1   -> 30 days in May       -> "May" package
          //   Aug 31 – Sep 30 -> 1 day in August      -> "September" package
          // Taking the start month labeled the second shape a month early.
          // The period midpoint lands in the majority month either way.
          const MONTHS: Record<string, number> = {
            january: 0,
            february: 1,
            march: 2,
            april: 3,
            may: 4,
            june: 5,
            july: 6,
            august: 7,
            september: 8,
            october: 9,
            november: 10,
            december: 11,
          };
          const sm = MONTHS[startMonth.toLowerCase()];
          const em = MONTHS[endMonth.toLowerCase()];
          if (sm !== undefined && em !== undefined) {
            const start = new Date(+startYear, sm, +startDay);
            const end = new Date(+endYear, em, +endDay);
            const mid = new Date((start.getTime() + end.getTime()) / 2);
            const monthYear = `${MONTH_NAMES[mid.getMonth()]} ${mid.getFullYear()}`;
            console.log(
              `Found bid package date from date range (majority month): ${monthYear}`
            );
            console.log(
              `Note: period spans ${startMonth} ${startDay}, ${startYear} to ${endMonth} ${endDay}, ${endYear}`
            );
            return monthYear;
          }
          const monthYear = `${startMonth} ${startYear}`;
          console.log(
            `Found bid package date from date range (unparsed months, using start): ${monthYear}`
          );
          return monthYear;
        } else {
          // Same month, use either
          const monthYear = `${startMonth} ${startYear}`;
          console.log(`Found bid package date from date range: ${monthYear}`);
          return monthYear;
        }
      }
    }

    // If no date found, return null to indicate we couldn't extract it
    console.log('Could not extract bid package date from PDF header');
    return null;
  }

  private extractPairingBlocks(text: string): string[] {
    const pairingBlocks: string[] = [];
    const lines = text.split('\n');
    let currentBlock = '';
    let inPairing = false;

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].trim();

      // Check if this line starts a new pairing (format: #7986 SA or #L452 SU)
      if (line.match(/^#[A-Z]?\d{3,5}\s+[A-Z]{2}/)) {
        if (currentBlock && inPairing) {
          pairingBlocks.push(currentBlock.trim());
        }
        currentBlock = line + '\n';
        inPairing = true;
      } else if (inPairing) {
        currentBlock += line + '\n';

        // Check if we've reached the end of this pairing (next pairing starts)
        if (i + 1 < lines.length) {
          const nextLine = lines[i + 1].trim();
          if (nextLine.match(/^#[A-Z]?\d{3,5}\s+[A-Z]{2}/)) {
            pairingBlocks.push(currentBlock.trim());
            currentBlock = '';
            inPairing = false;
          }
        }
      }
    }

    // Add the last pairing if exists
    if (currentBlock && inPairing) {
      pairingBlocks.push(currentBlock.trim());
    }

    return pairingBlocks;
  }

  private parsePairingBlock(
    block: string,
    _bidPackageDate: string | null
  ): ParsedPairing | null {
    const lines = block.split('\n');
    if (lines.length < 2) {
      return null;
    }

    // Parse the header line to get pairing number and effective dates
    // Some pairings have letter prefixes like #L452 - keep them as-is
    const headerMatch = lines[0].match(/^#([A-Z]?\d{3,5})\s+([A-Z]{2})/);
    if (!headerMatch) {
      return null;
    }

    const pairingNumber = headerMatch[1];
    // The header's weekday clause ("TU TH SA" = only these, "EXCPT FR SA SU"
    // = all but these) is what makes a trip's real operating dates a subset
    // of its effective range. Previously only the first two-letter token was
    // captured and it was never read.
    const { operatingDows, exceptDates } = parseOperatingDays(block);

    const flightSegments: FlightSegment[] = [];
    const layovers: Layover[] = [];
    let creditHours = '0.00';
    let blockHours = '0.00';
    let tafb = '0d 00:00';
    const fdp = '';
    let payHours = '';
    const sitEdpPay = '';
    const carveouts = '';
    let deadheads = 0;
    let effectiveDates = '';
    let checkInTime = '';
    let currentDay = 'A'; // Track current day for continuation flights

    // CRITICAL: Extract CHECK-IN time from header line (line 0)
    // Header format: "#7652  SA  EFFECTIVE JAN10 ONLY  CHECK-IN AT  5.00"
    const headerCheckInMatch = lines[0].match(/CHECK-IN AT\s+([\d:.]+)/i);
    if (headerCheckInMatch) {
      checkInTime = headerCheckInMatch[1];
    }

    // EFFECTIVE normally lives on the header line, which the old scan skipped
    // (it started at i = 1), so most pairings fell through to the fallback
    // below and were credited with the whole month. The shared scanner reads
    // every line and keeps "MON. DD" end days intact.
    effectiveDates = parseEffectiveRangeText(block);

    for (let i = 1; i < lines.length; i++) {
      const line = lines[i].trim();

      // Enhanced flight pattern detection to capture all flights within each day
      // Day starter: "A DH 2895 EWR 1432 MSP 1629 2.57" or "B    2974    ATL 0735 IAD 0919 1.44"
      // Handle asterisks before/after airports: "D 2572 *SAN 1525 SEA 1840 3.15" or "A 1188 LGA 0715 ORD 0851* 2.36"
      const dayFlightMatch = line.match(
        /^([A-N])\s*(?:DH\s+)?(\d{3,4})\s+\*?([A-Z]{3})\s+(\d{4})\s+\*?([A-Z]{3})\s+(\d{4})(?:\*)?\s+(\d{1,2}\.\d{2})/
      );

      if (dayFlightMatch) {
        // New day starts
        currentDay = dayFlightMatch[1];
        const isDeadhead = line.includes('DH');

        // Check for duplicates before adding
        const isDuplicate = flightSegments.some(
          seg =>
            seg.flightNumber === dayFlightMatch[2] &&
            seg.departure === dayFlightMatch[3] &&
            seg.departureTime === dayFlightMatch[4] &&
            seg.date === currentDay
        );

        if (!isDuplicate) {
          const segment: FlightSegment = {
            date: currentDay,
            flightNumber: dayFlightMatch[2],
            departure: dayFlightMatch[3],
            departureTime: dayFlightMatch[4],
            arrival: dayFlightMatch[5],
            arrivalTime: dayFlightMatch[6],
            blockTime: dayFlightMatch[7],
            isDeadhead,
          };

          if (segment.isDeadhead) {
            deadheads++;
          }

          flightSegments.push(segment);
        }

        // Look ahead for continuation flights and multi-leg flights within the same day
        for (let j = i + 1; j < lines.length; j++) {
          const nextLine = lines[j].trim();

          // Stop if we encounter another day letter or important keywords
          if (
            nextLine.match(/^[A-N]\s/) ||
            nextLine.includes('TOTAL') ||
            nextLine.includes('TAFB') ||
            nextLine === ''
          ) {
            break;
          }

          // Match continuation flights: "    2974    IAD 1014 ATL 1200 1.46" or "    2572   *SAN 1525  SEA 1840  3.15"
          const contFlightMatch = nextLine.match(
            /^\s*(?:DH\s+)?(\d{3,4})\s+\*?([A-Z]{3})\s+(\d{4})\s+\*?([A-Z]{3})\s+(\d{4})(?:\*?)?\s+(\d{1,2}\.\d{2})/
          );
          if (contFlightMatch) {
            const isContDeadhead = nextLine.includes('DH');
            const contSegment: FlightSegment = {
              date: currentDay,
              flightNumber: contFlightMatch[1],
              departure: contFlightMatch[2],
              departureTime: contFlightMatch[3],
              arrival: contFlightMatch[4],
              arrivalTime: contFlightMatch[5],
              blockTime: contFlightMatch[6],
              isDeadhead: isContDeadhead,
            };

            if (isContDeadhead) {
              deadheads++;
            }

            flightSegments.push(contSegment);
            i = j; // Skip this line in main loop since we processed it
            continue;
          }

          // Match multi-leg format (same flight, different segment): "        IAD 1014 ATL 1200 1.46"
          // Also handle formats with additional data and asterisks: "                 ORD 1859  LGA 2230  2.31" or "*SAN 1525 SEA 1840"
          const multiLegMatch = nextLine.match(
            /^\s+\*?([A-Z]{3})\s+(\d{4})\s+\*?([A-Z]{3})\s+(\d{4})\s+(\d{1,2}\.\d{2})/
          );
          if (multiLegMatch && flightSegments.length > 0) {
            // This is another leg of the previous flight
            const lastFlight = flightSegments[flightSegments.length - 1];
            const multiLegSegment: FlightSegment = {
              date: currentDay,
              flightNumber: lastFlight.flightNumber, // Same flight number
              departure: multiLegMatch[1],
              departureTime: multiLegMatch[2],
              arrival: multiLegMatch[3],
              arrivalTime: multiLegMatch[4],
              blockTime: multiLegMatch[5],
              isDeadhead: false,
            };

            flightSegments.push(multiLegSegment);
            i = j; // Skip this line in main loop
            continue;
          }

          // Handle lines that start with spaces and contain flight data but no flight number
          // These are continuation segments of the previous flight
          const continuationMatch = nextLine.match(
            /^\s+([A-Z]{3})\s+(\d{4})\s+([A-Z]{3})\s+(\d{4})\s+(\d{1,2}\.\d{2})/
          );
          if (continuationMatch && flightSegments.length > 0) {
            const lastFlight = flightSegments[flightSegments.length - 1];
            const continuationSegment: FlightSegment = {
              date: currentDay,
              flightNumber: lastFlight.flightNumber, // Same flight number as previous
              departure: continuationMatch[1],
              departureTime: continuationMatch[2],
              arrival: continuationMatch[3],
              arrivalTime: continuationMatch[4],
              blockTime: continuationMatch[5],
              isDeadhead: false,
            };

            flightSegments.push(continuationSegment);
            i = j; // Skip this line in main loop
            continue;
          }

          // Also check for standalone deadhead flights that might be on their own line
          const deadheadMatch = nextLine.match(
            /^\s*DH\s+(\d{3,4})\s+([A-Z]{3})\s+(\d{4})\s+([A-Z]{3})\s+(\d{4})\s+(\d{1,2}\.\d{2})/
          );
          if (deadheadMatch) {
            const dhSegment: FlightSegment = {
              date: currentDay,
              flightNumber: deadheadMatch[1],
              departure: deadheadMatch[2],
              departureTime: deadheadMatch[3],
              arrival: deadheadMatch[4],
              arrivalTime: deadheadMatch[5],
              blockTime: deadheadMatch[6],
              isDeadhead: true,
            };

            deadheads++;
            flightSegments.push(dhSegment);
            i = j; // Skip this line
            continue;
          }

          // If we can't match any flight pattern, stop looking ahead
          break;
        }
      }

      // Additional flight parsing patterns for missed segments
      // Pattern 1: Standalone flight numbers that were missed: "1482    ATL 1246  IAD 1431* 1.45" or "2608    SLC 2130  IDA 2227   .57"
      // Also deadheads with no day letter, e.g. "DH   5819    LGA 1600  BOS 1724"
      // after a leg printed without a flight number ("MCI 1100  LGA 1447"),
      // which ends the day-letter look-ahead above before it reaches them.
      const standaloneFlight = line.match(
        /^\s*(?:(DH)\s+)?(\d{3,4})\s+\*?([A-Z]{3})\s+(\d{4})\s+\*?([A-Z]{3})\s+(\d{4})(?:\*)?\s+(\d{0,2}\.?\d{1,2})/
      );
      if (standaloneFlight && currentDay) {
        // Handle block time format (add leading zero if starts with decimal)
        let blockTime = standaloneFlight[7];
        if (blockTime.startsWith('.')) {
          blockTime = '0' + blockTime;
        }
        // Check for duplicates before adding
        const isDuplicate = flightSegments.some(
          seg =>
            seg.flightNumber === standaloneFlight[2] &&
            seg.departure === standaloneFlight[3] &&
            seg.departureTime === standaloneFlight[4] &&
            seg.date === currentDay
        );

        if (!isDuplicate) {
          const isDeadhead = standaloneFlight[1] === 'DH';
          const segment: FlightSegment = {
            date: currentDay,
            flightNumber: standaloneFlight[2],
            departure: standaloneFlight[3],
            departureTime: standaloneFlight[4],
            arrival: standaloneFlight[5],
            arrivalTime: standaloneFlight[6],
            blockTime: blockTime,
            isDeadhead,
          };

          if (isDeadhead) deadheads++;
          flightSegments.push(segment);
        }
      }

      // Pattern 2: Day letters that start new days: "D      2275    PDX 0715  SEA 0813   .58" or "D 2572 *SAN 1525 SEA 1840 3.15"
      // Handle both ".58" and "0.58" formats, and asterisks before airports
      const dayStartMatch = line.match(
        /^([A-N])\s+(\d{3,4})\s+\*?([A-Z]{3})\s+(\d{4})\s+\*?([A-Z]{3})\s+(\d{4})(?:\*)?\s+(\d{0,2}\.?\d{2})/
      );
      if (dayStartMatch) {
        currentDay = dayStartMatch[1];
        let blockTime = dayStartMatch[7];
        // Handle ".58" format by adding leading zero
        if (blockTime.startsWith('.')) {
          blockTime = '0' + blockTime;
        }

        // Check for duplicates before adding
        const isDuplicate = flightSegments.some(
          seg =>
            seg.flightNumber === dayStartMatch[2] &&
            seg.departure === dayStartMatch[3] &&
            seg.departureTime === dayStartMatch[4] &&
            seg.date === currentDay
        );

        if (!isDuplicate) {
          const segment: FlightSegment = {
            date: currentDay,
            flightNumber: dayStartMatch[2],
            departure: dayStartMatch[3],
            departureTime: dayStartMatch[4],
            arrival: dayStartMatch[5],
            arrivalTime: dayStartMatch[6],
            blockTime: blockTime,
            isDeadhead: false,
          };

          flightSegments.push(segment);
        }
      }

      // Pattern 3: Single day flight at start of line: "E       454    DFW 0710  JFK 1200  3.50" or with asterisks
      const singleDayFlight = line.match(
        /^([A-N])\s+(\d{3,4})\s+\*?([A-Z]{3})\s+(\d{4})\s+\*?([A-Z]{3})\s+(\d{4})\s+(\d{1,2}\.\d{2})/
      );
      if (singleDayFlight && !dayStartMatch) {
        // Avoid duplicate processing
        currentDay = singleDayFlight[1];

        // Check for duplicates before adding
        const isDuplicate = flightSegments.some(
          seg =>
            seg.flightNumber === singleDayFlight[2] &&
            seg.departure === singleDayFlight[3] &&
            seg.departureTime === singleDayFlight[4] &&
            seg.date === currentDay
        );

        if (!isDuplicate) {
          const segment: FlightSegment = {
            date: currentDay,
            flightNumber: singleDayFlight[2],
            departure: singleDayFlight[3],
            departureTime: singleDayFlight[4],
            arrival: singleDayFlight[5],
            arrivalTime: singleDayFlight[6],
            blockTime: singleDayFlight[7],
            isDeadhead: false,
          };

          flightSegments.push(segment);
        }
      }

      // Pattern 4: Handle standalone continuation flights without day letters: "ORD 1859  LGA 2230  2.31" or with asterisks
      const continuationFlightMatch = line.match(
        /^\s*\*?([A-Z]{3})\s+(\d{4})\s+\*?([A-Z]{3})\s+(\d{4})(?:\*)?\s+(\d{1,2}\.\d{2})/
      );
      if (
        continuationFlightMatch &&
        flightSegments.length > 0 &&
        !standaloneFlight &&
        !dayStartMatch &&
        !singleDayFlight
      ) {
        const lastFlight = flightSegments[flightSegments.length - 1];
        const contSegment: FlightSegment = {
          date: currentDay,
          flightNumber: lastFlight.flightNumber, // Use previous flight number
          departure: continuationFlightMatch[1],
          departureTime: continuationFlightMatch[2],
          arrival: continuationFlightMatch[3],
          arrivalTime: continuationFlightMatch[4],
          blockTime: continuationFlightMatch[5],
          isDeadhead: false,
        };

        flightSegments.push(contSegment);
      }

      // Layover pattern: ORD 18.43/PALMER HOUSE
      // Must have valid duration (> 0) and hotel name (at least 3 chars)
      const layoverMatch = line.match(
        /([A-Z]{3})\s+(\d{1,2}\.\d{2})\/([A-Z][A-Z\s]+)/
      );
      if (layoverMatch) {
        const duration = parseFloat(layoverMatch[2]);
        const hotel = layoverMatch[3].trim();
        // Only add if duration > 0 and hotel name is valid (at least 3 chars)
        if (duration > 0 && hotel.length >= 3) {
          layovers.push({
            city: layoverMatch[1],
            duration: layoverMatch[2],
            hotel: hotel,
          });
        }
      }

      // Check-in time pattern: "CHECK-IN AT 10.35"
      const checkInMatch = line.match(/CHECK-IN AT\s+([\d:.]+)/i);
      if (checkInMatch) {
        checkInTime = checkInMatch[1];
      }

      // Look for the actual total credit and block hours line - updated format
      // Values are printed as HOURS.MINUTES (e.g. "10.30" = 10h30m), not decimal
      // hours - same convention as the ALV parsing above, so convert the same way.
      const totalCreditMatch = line.match(
        /TOTAL CREDIT\s+(\d{1,2})\.(\d{2})TL\s+(\d{1,2})\.(\d{2})BL/
      );
      if (totalCreditMatch) {
        const creditH = parseInt(totalCreditMatch[1]);
        const creditM = parseInt(totalCreditMatch[2]);
        const blockH = parseInt(totalCreditMatch[3]);
        const blockM = parseInt(totalCreditMatch[4]);
        creditHours = printedDurationHours(
          `${creditH}:${String(creditM).padStart(2, '0')}`
        ).toFixed(2);
        blockHours = printedDurationHours(
          `${blockH}:${String(blockM).padStart(2, '0')}`
        ).toFixed(2);
      }

      // Look for TAFB - it's just the hours value, not converted to days
      const tafbMatch = line.match(/TAFB\s+(\d{1,3}\.\d{2})/);
      if (tafbMatch) {
        tafb = formatDuration(printedDurationMinutes(tafbMatch[1]));
      }

      // Look for TOTAL PAY line with time format (e.g., "12:43TL")
      const totalPayMatch = line.match(/TOTAL PAY\s+(\d{1,2}:\d{2})TL/);
      if (totalPayMatch) {
        payHours = totalPayMatch[1];
      }
    }

    // Generate route from flight segments
    const route = this.parseRoute(flightSegments);

    // No EFFECTIVE range: leave it empty and report it (checkParsedPairing)
    // rather than guess. The old fallback assigned a hard-coded "SEP01-SEP30",
    // so the trip looked like it flew every day of a month it may not be in.

    // Calculate pairing days based on the last (highest) day letter
    // This handles cases where there are long overnight layovers without flights
    // For example: A->C (skipping B due to long layover) should be 3 days, not 2
    let pairingDays = 1; // Default to 1 day minimum
    // Find all day letters mentioned in the full text block
    const dayPatternMatches = block.match(
      /^([A-N])\s+(?:DH\s+)?\*?\d{3,4}\s/gm
    );
    if (dayPatternMatches) {
      const allDayLetters = dayPatternMatches.map(match =>
        match.trim().charAt(0)
      );
      const uniqueDayLetters = Array.from(new Set(allDayLetters)).sort();

      if (uniqueDayLetters.length > 0) {
        // Get the last (highest) day letter
        const lastDayLetter = uniqueDayLetters[uniqueDayLetters.length - 1];

        // Convert letter to number (A=1, B=2, C=3, D=4, E=5)
        pairingDays = lastDayLetter.charCodeAt(0) - 'A'.charCodeAt(0) + 1;

        console.log(
          `Pairing ${pairingNumber}: Day letters found: ${uniqueDayLetters.join(', ')}, Last day: ${lastDayLetter}, Pairing days: ${pairingDays}`
        );
      }
    }

    // Fallback: if no day patterns found, try to get from flight segments
    if (pairingDays === 1 && flightSegments.length > 0) {
      const flightDays = Array.from(
        new Set(flightSegments.map(seg => seg.date))
      ).sort();
      if (flightDays.length > 0) {
        const lastFlightDay = flightDays[flightDays.length - 1];
        pairingDays = Math.max(
          pairingDays,
          lastFlightDay.charCodeAt(0) - 'A'.charCodeAt(0) + 1
        );
      }
    }

    // Keep every night, in order: a trip can lay over in the same city twice
    // (e.g. AUS, TPA turn, AUS again). The old one-per-city dedupe dropped
    // those second nights from about a quarter of trips. Hotels may be in a
    // nearby city (fly into SFO, sleep in SJC), so no route check either.
    const uniqueLayovers: Layover[] = layovers;

    // Additional validation: max layovers should be pairingDays - 1
    // (you can only have one layover per night, and nights = days - 1)
    const maxAllowedLayovers = Math.max(0, pairingDays - 1);
    const validatedLayovers = uniqueLayovers.slice(0, maxAllowedLayovers);

    // Reject non-pairings that the header regex can match in the guide's
    // explanatory prose — most notably the FRMS *example* rotation "#R523"
    // (a JNB 350-fleet trip printed to illustrate the 99:59 no-block-limit
    // format). Those examples use a "TOTALS---" line the credit/block regex
    // doesn't match, so they land here with 0 credit. A real flown pairing
    // always has positive credit, so use that as the invariant.
    if ((parseFloat(creditHours) || 0) <= 0) {
      return null;
    }

    const parseWarnings = checkParsedPairing(block, {
      effectiveDates,
      pairingDays,
      operatingDows,
      exceptDates,
      layoversFound: uniqueLayovers.length,
    });

    const pairing: ParsedPairing = {
      pairingNumber,
      effectiveDates,
      parseWarnings,
      operatingDows,
      exceptDates,
      route,
      creditHours: creditHours || '0.00',
      blockHours: blockHours || '0.00',
      tafb: tafb || '0.00',
      fdp: fdp || undefined,
      payHours: payHours || undefined,
      sitEdpPay: sitEdpPay || undefined,
      carveouts: carveouts || undefined,
      deadheads,
      layovers: validatedLayovers,
      flightSegments,
      fullTextBlock: block,
      holdProbability: 0, // Will be calculated
      pairingDays,
      checkInTime: checkInTime || undefined,
    };

    return pairing;
  }

  private async extractTextFromTXT(filePath: string): Promise<string> {
    try {
      console.log(`Reading text from: ${filePath}`);

      // Verify file exists
      if (!fs.existsSync(filePath)) {
        throw new Error(`TXT file not found: ${filePath}`);
      }

      const text = fs.readFileSync(filePath, 'utf8');
      console.log(`TXT file read successfully: ${text.length} characters`);
      return text;
    } catch (error) {
      console.error('Error reading TXT file:', error);

      throw new Error(
        `Failed to read TXT file: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  }

  private async extractTextFromPDF(filePath: string): Promise<string> {
    try {
      console.log(`Attempting to extract text from: ${filePath}`);

      // Verify file exists
      if (!fs.existsSync(filePath)) {
        throw new Error(`PDF file not found: ${filePath}`);
      }

      // Parse in-process. The subprocess worker pattern was a local-dev workaround
      // for tsx/ESM conflicts; on Vercel the serverless runtime can't shell out to
      // a separate .cjs file that isn't bundled with the function.
      const buffer = fs.readFileSync(filePath);
      // Read by page coordinates, not content-stream order: pairing pages
      // are two columns, and a PDF that stores text row by row would
      // otherwise interleave them line by line.
      const data = await pdfParse(buffer, {
        pagerender: columnAwarePageRender,
      });
      console.log(
        `PDF parsed successfully: ${data.text.length} characters extracted`
      );
      return data.text;
    } catch (error) {
      console.error('Error extracting text from PDF:', error);
      throw new Error(
        `Failed to extract text from PDF: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  }

  async parseFile(
    fileData: string | Buffer | Uint8Array,
    bidPackageId: number,
    mimeType: string,
    userSeniorityPercentile: number = 50
  ): Promise<ParseReport> {
    let tempFilePath: string | null = null;
    try {
      console.log(`Starting file parsing for bid package ${bidPackageId}`);

      let text: string;

      if (Buffer.isBuffer(fileData) || fileData instanceof Uint8Array) {
        // Convert buffer to temp file for processing
        const bufferData = Buffer.isBuffer(fileData)
          ? fileData
          : Buffer.from(fileData);
        console.log(`Received buffer of size: ${bufferData.length} bytes`);

        // Write to temp file
        tempFilePath = `/tmp/bid-package-${bidPackageId}-${Date.now()}.${mimeType === 'text/plain' ? 'txt' : 'pdf'}`;
        fs.writeFileSync(tempFilePath, bufferData);

        if (mimeType === 'text/plain') {
          text = await this.extractTextFromTXT(tempFilePath);
          console.log(
            `TXT file parsed successfully, ${text.length} characters`
          );
        } else {
          text = await this.extractTextFromPDF(tempFilePath);
          console.log(`PDF parsed successfully, ${text.length} characters`);
        }
      } else {
        // Handle file path (local development)
        if (mimeType === 'text/plain') {
          text = await this.extractTextFromTXT(fileData);
          console.log(
            `TXT file parsed successfully, ${text.length} characters`
          );
        } else {
          text = await this.extractTextFromPDF(fileData);
          console.log(`PDF parsed successfully, ${text.length} characters`);
        }
      }

      // Extract bid package date from the PDF header
      const bidPackageDate = this.extractBidPackageDate(text);
      if (bidPackageDate) {
        console.log(`Extracted bid package date: ${bidPackageDate}`);
        // Try to update bid package month/year to match header
        const monthMatch = bidPackageDate.match(
          /(January|February|March|April|May|June|July|August|September|October|November|December|JAN|FEB|MAR|APR|MAY|JUN|JUL|AUG|SEP|OCT|NOV|DEC)/i
        );
        const yearMatch = bidPackageDate.match(/\d{4}/);
        if (monthMatch && yearMatch) {
          const monthFull = monthMatch[1];
          const normalize = (m: string) =>
            (
              ({
                JAN: 'January',
                FEB: 'February',
                MAR: 'March',
                APR: 'April',
                MAY: 'May',
                JUN: 'June',
                JUL: 'July',
                AUG: 'August',
                SEP: 'September',
                OCT: 'October',
                NOV: 'November',
                DEC: 'December',
              }) as any
            )[m.toUpperCase()] || m;
          const normalizedMonth = normalize(monthFull);
          await storage.updateBidPackageInfo(bidPackageId, {
            month: normalizedMonth,
            year: parseInt(yearMatch[0]),
          });
        }
      } else {
        console.log(
          'Could not extract bid package date, proceeding with individual pairing dates only'
        );
      }

      // Extract bid period start/end dates (e.g. "May 02, 2026 – June 01, 2026")
      // The calendar UI uses these as its view bounds when present.
      const bidPeriod = this.extractBidPeriod(text);
      if (bidPeriod) {
        console.log(
          `Extracted bid period: ${bidPeriod.startDate} → ${bidPeriod.endDate}`
        );
        await storage.updateBidPackageInfo(bidPackageId, {
          bidPeriodStart: bidPeriod.startDate,
          bidPeriodEnd: bidPeriod.endDate,
        });
      }

      // Extract ALV (Average Line Value) table from the PDF
      let { alvTable, defaultALV } = this.extractALVTable(text);
      const carryOutCreditAllocations = parseCarryOutCreditAllocations(text);
      if (alvTable.length > 0 && carryOutCreditAllocations.length > 0) {
        alvTable = attachCarryOutCreditAllocations(
          alvTable,
          carryOutCreditAllocations
        );
      }
      if (alvTable.length > 0) {
        alvTable = attachPublishedBidAnalytics(alvTable, text);
      }
      if (alvTable.length > 0 || defaultALV !== null) {
        console.log(
          `Extracted ALV data: ${alvTable.length} table entries, default: ${defaultALV}`
        );
        await storage.updateBidPackageInfo(bidPackageId, {
          alvTable: alvTable.length > 0 ? alvTable : undefined,
          alvHours: defaultALV !== null ? defaultALV : undefined,
        });
      } else {
        console.log('Could not extract ALV data from bid package');
      }

      // Extract base and aircraft. The upload endpoint inserts the row with
      // PENDING/PENDING placeholders since these are only known once the
      // text is parsed. Header shapes first; ALV table rows (which carry
      // base + aircraft per position) as majority-vote fallback.
      let baseAndAircraft = extractBaseAndAircraft(text);
      if (!baseAndAircraft && alvTable.length > 0) {
        const counts = new Map<string, number>();
        for (const row of alvTable) {
          if (!row.base || !row.aircraft) continue;
          const key = `${row.base}|${row.aircraft}`;
          counts.set(key, (counts.get(key) || 0) + 1);
        }
        const top = [...counts.entries()].sort((a, b) => b[1] - a[1])[0];
        if (top) {
          const [base, aircraft] = top[0].split('|');
          baseAndAircraft = { base, aircraft };
          console.log(
            `Base/aircraft from ALV table fallback: ${base} ${aircraft}`
          );
        }
      }
      if (baseAndAircraft) {
        console.log(
          `Setting bid package base/aircraft: ${baseAndAircraft.base} ${baseAndAircraft.aircraft}`
        );
        await storage.updateBidPackageInfo(bidPackageId, baseAndAircraft);
      } else {
        console.warn(
          `Bid package ${bidPackageId}: could not extract base/aircraft; left as PENDING/PENDING.`
        );
      }

      // Extract pairing blocks from the text
      const pairingBlocks = this.extractPairingBlocks(text);
      console.log(`Found ${pairingBlocks.length} pairing blocks`);

      const parsedPairings: ParsedPairing[] = [];
      const parseWarnings: PairingParseWarning[] = [];

      // Parse each pairing block
      for (const block of pairingBlocks) {
        const pairing = this.parsePairingBlock(block, null);
        if (pairing) {
          parsedPairings.push(pairing);
          for (const message of pairing.parseWarnings ?? []) {
            parseWarnings.push({
              pairingNumber: pairing.pairingNumber,
              message,
            });
          }
        } else if (
          /^[A-N]\s+(?:DH\s+)?\*?\d{3,4}\s/m.test(block) &&
          // "TOTALS---" is the guide's printed example rotation (#R523,
          // see parsePairingBlock), not a trip in the package.
          !/TOTALS-{3}/.test(block)
        ) {
          // Has flight rows but was rejected (no readable credit): a real
          // trip that would otherwise vanish from the package silently.
          const number = block.match(/^#([A-Z]?\d{3,5})/)?.[1] ?? '?';
          parseWarnings.push({
            pairingNumber: number,
            message:
              'Skipped: the trip has flights but no TOTAL CREDIT line could be read.',
          });
        }
      }
      for (const warning of parseWarnings) {
        console.warn(
          `Bid package ${bidPackageId} pairing #${warning.pairingNumber}: ${warning.message}`
        );
      }

      console.log(
        `Successfully parsed ${parsedPairings.length} pairings from PDF`
      );

      if (parsedPairings.length === 0) {
        // A wrong/empty document parsed to zero pairings — fail the parse
        // rather than marking it 'completed'. Previously this became an
        // empty-but-"completed" package that could get auto-selected as the
        // pilot's current bid package.
        throw new Error(
          'No pairings could be extracted from this file. Please verify it is a valid Delta PBS bid package.'
        );
      }

      // Get bid package month for seasonal hold probability adjustments
      const bidPackageInfo = await storage.getBidPackage(bidPackageId);
      const bidMonth = bidPackageInfo?.month;

      // Calculate hold probabilities now that we have all pairings
      console.log(
        `Calculating hold probabilities (month: ${bidMonth || 'unknown'})...`
      );
      const frequencyMap =
        HoldProbabilityCalculator.buildPairingFrequencyMap(parsedPairings);
      for (const pairing of parsedPairings) {
        pairing.holdProbability = this.calculateHoldProbability(
          pairing,
          frequencyMap.get(pairing.pairingNumber) || 0,
          userSeniorityPercentile,
          bidMonth
        );
      }

      // Save pairings to database in batches for better performance.
      // Progress used to be streamed over SSE, but that can't work once the
      // request handler awaits this whole parse synchronously (see the
      // comment in routes.ts) — there's no separate long-lived process left
      // to push updates from. The client instead polls GET
      // /api/bid-packages/:id, which reads status directly from the DB row
      // updated at the end of this method.
      const batchSize = 50;
      for (let i = 0; i < parsedPairings.length; i += batchSize) {
        const batch = parsedPairings.slice(i, i + batchSize);

        const batchData: InsertPairing[] = batch.map(pairing => ({
          bidPackageId,
          pairingNumber: pairing.pairingNumber,
          effectiveDates: pairing.effectiveDates,
          operatingDows: pairing.operatingDows ?? null,
          exceptDates: pairing.exceptDates ?? [],
          route: pairing.route || 'TBD',
          creditHours: pairing.creditHours,
          blockHours: pairing.blockHours,
          tafb: pairing.tafb,
          fdp: pairing.fdp || undefined,
          payHours: pairing.payHours || undefined,
          sitEdpPay: pairing.sitEdpPay || undefined,
          carveouts: pairing.carveouts || undefined,
          deadheads: pairing.deadheads,
          layovers: pairing.layovers,
          flightSegments: pairing.flightSegments,
          fullTextBlock: pairing.fullTextBlock,
          holdProbability: pairing.holdProbability,
          pairingDays: pairing.pairingDays,
          checkInTime: pairing.checkInTime,
        }));

        // One INSERT per batch instead of one per row — this was 500+
        // sequential round-trips to Neon on a full bid package.
        await storage.createPairingsBatch(batchData);

        console.log(
          `Saved batch ${Math.floor(i / batchSize) + 1}/${Math.ceil(parsedPairings.length / batchSize)} (${batch.length} pairings)`
        );
      }

      // Confirm the rows actually landed before claiming success. Parsing N
      // pairings and storing N are separate claims, and only the second is
      // what the pilot sees — a package that reports "completed" while its
      // pairings are missing looks healthy and reads as empty everywhere
      // (stats, filters, the coach), with nothing pointing at the upload.
      // Failing here instead makes the discrepancy visible at its source.
      const persisted = await storage.countPairings(bidPackageId);
      if (persisted !== parsedPairings.length) {
        throw new Error(
          `Stored ${persisted} of ${parsedPairings.length} parsed pairings — the bid package was not saved completely. Please re-upload.`
        );
      }

      // Update bid package status to completed
      await storage.updateBidPackageStatus(bidPackageId, 'completed');

      console.log(`File parsing completed for bid package ${bidPackageId}`);
      return { pairingsParsed: parsedPairings.length, warnings: parseWarnings };
    } catch (error) {
      console.error('Error parsing file:', error);
      await storage.updateBidPackageStatus(bidPackageId, 'failed');
      try {
        // Clean up any pairings inserted before the failure so a retry
        // doesn't leave orphaned partial data sitting under the failed package.
        await storage.deletePairingsForBidPackage(bidPackageId);
      } catch (cleanupError) {
        console.error(
          `Failed to clean up partial pairings for bid package ${bidPackageId}:`,
          cleanupError
        );
      }
      throw error;
    } finally {
      // Clean up temp file
      if (tempFilePath && fs.existsSync(tempFilePath)) {
        try {
          fs.unlinkSync(tempFilePath);
          console.log(`Cleaned up temp file: ${tempFilePath}`);
        } catch (e) {
          console.error(`Failed to clean up temp file: ${tempFilePath}`, e);
        }
      }
    }
  }

  async parsePDF(
    filePath: string,
    bidPackageId: number,
    userSeniorityPercentile: number = 50
  ): Promise<ParseReport> {
    return this.parseFile(
      filePath,
      bidPackageId,
      'application/pdf',
      userSeniorityPercentile
    );
  }
}

export const pdfParser = new PDFParser();
