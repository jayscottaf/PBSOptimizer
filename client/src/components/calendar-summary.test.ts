import test from 'node:test';
import assert from 'node:assert/strict';
import { calendarSummary } from './calendar-summary';

const start = new Date(2027, 0, 1),
  end = new Date(2027, 0, 30);
function trip(first: number, last: number) {
  return {
    startDate: new Date(2027, 0, first, 8).toISOString(),
    endDate: new Date(2027, 0, last, 19).toISOString(),
    pairing: {
      pairingNumber: '8066',
      creditHours: '15',
      blockHours: '12',
      flightSegments: ['A', 'B', 'C'].map(date => ({
        date,
        blockTime: '4.00',
      })),
    },
  };
}
test('January grid excludes December and clips the last trip at Jan 30', () => {
  const events = [
    trip(-1, 0),
    trip(2, 2),
    trip(3, 4),
    trip(5, 6),
    trip(8, 12),
    trip(14, 17),
    trip(29, 31),
  ];
  const result = calendarSummary(events, start, end, () => [
    {
      base: 'NYC',
      aircraft: '220',
      pairingNumber: '8066',
      departureDate: '01/29',
      arrivalDate: '01/31',
      totalCreditHours: 15,
      currentMonthCreditHours: 11,
      carryOutCreditHours: 4,
    },
  ]);
  assert.deepEqual(result, {
    entries: 6,
    pairings: 6,
    totalWorkingDays: 16,
    totalDaysOff: 14,
    bidPeriodDays: 30,
    totalCreditHours: 86,
    totalBlockHours: 68,
    partialBlock: false,
    partialCredit: false,
  });
});
test('overlaps count once, vacation stays off and missing splits are flagged', () => {
  const result = calendarSummary(
    [
      { ...trip(0, 2), pairing: { ...trip(0, 2).pairing, flightSegments: [] } },
      { ...trip(2, 3), kind: 'training', pairing: null, creditHours: '5' },
      { ...trip(4, 7), kind: 'vacation', pairing: null },
    ],
    start,
    end
  );
  assert.equal(result.totalWorkingDays, 3);
  assert.equal(result.totalCreditHours, 5);
  assert.ok(result.partialCredit && result.partialBlock);
});
