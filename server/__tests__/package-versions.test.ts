import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  earlierVersionsOf,
  matchTripsAcrossVersions,
} from '../lib/package-versions';

const pkg = (
  id: number,
  month: string,
  aircraft = '220',
  status = 'completed',
  base = 'NYC',
  year = 2027
) => ({ id, month, year, base, aircraft, status });

test('earlier versions are the same month, year, base and fleet', () => {
  const current = pkg(21, 'January');
  const found = earlierVersionsOf(current, [
    pkg(20, 'JAN'),
    pkg(19, 'January', '220-B'),
    pkg(18, 'January', '330'),
    pkg(17, 'December'),
    pkg(16, 'January', '220', 'failed'),
    pkg(15, 'January', '220', 'completed', 'ATL'),
    pkg(14, 'January', '220', 'completed', 'NYC', 2026),
    current,
  ]);
  assert.deepEqual(
    found.map(p => p.id),
    [20, 19]
  );
});

test('trips match by number and dates, or by number when unique', () => {
  const earlier = [
    { id: 1, pairingNumber: '7949', effectiveDates: 'JAN04-JAN. 05' },
    { id: 2, pairingNumber: '7656', effectiveDates: 'JAN17 ONLY' },
    // Two departures printed as separate trips with the same number.
    { id: 3, pairingNumber: '7900', effectiveDates: 'JAN05 ONLY' },
    { id: 4, pairingNumber: '7900', effectiveDates: 'JAN12 ONLY' },
    { id: 5, pairingNumber: '8888', effectiveDates: 'JAN09 ONLY' },
  ];
  const latest = [
    { id: 101, pairingNumber: '7949', effectiveDates: 'JAN04-JAN.  05' },
    { id: 102, pairingNumber: '7656', effectiveDates: 'JAN17-JAN17' },
    { id: 103, pairingNumber: '7900', effectiveDates: 'JAN05 ONLY' },
    { id: 104, pairingNumber: '7900', effectiveDates: 'JAN12 ONLY' },
  ];
  const moves = matchTripsAcrossVersions(earlier, latest);
  assert.deepEqual(
    [...moves],
    [
      [1, 101], // same dates, spacing ignored
      [2, 102], // dates read differently, but only one 7656
      [3, 103],
      [4, 104],
      // 8888 isn't in the new copy: left where it is
    ]
  );
});

test('an ambiguous trip number is never guessed', () => {
  const moves = matchTripsAcrossVersions(
    [{ id: 1, pairingNumber: '7900', effectiveDates: 'JAN19 ONLY' }],
    [
      { id: 101, pairingNumber: '7900', effectiveDates: 'JAN05 ONLY' },
      { id: 102, pairingNumber: '7900', effectiveDates: 'JAN12 ONLY' },
    ]
  );
  assert.equal(moves.size, 0);
});
