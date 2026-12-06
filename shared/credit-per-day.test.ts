import assert from 'node:assert/strict';
import { test } from 'node:test';
import { creditPerDay, highCreditPerDayCutoff } from './credit-per-day';

test('credit per day compares a turn with a long trip', () => {
  assert.equal(creditPerDay({ creditHours: '7.00', pairingDays: 1 }), 7);
  assert.equal(creditPerDay({ creditHours: 20, pairingDays: 4 }), 5);
  // Missing or zero days never divide by zero.
  assert.equal(creditPerDay({ creditHours: '6.5', pairingDays: 0 }), 6.5);
  assert.equal(creditPerDay({}), 0);
});

test('the high credit/day cutoff keeps roughly the best quarter of the package', () => {
  const trips = [
    { creditHours: 7.1, pairingDays: 1 }, // 7.10/day
    { creditHours: 21.35, pairingDays: 3 }, // 7.12/day
    { creditHours: 25, pairingDays: 5 }, // 5.00/day
    { creditHours: 16, pairingDays: 3 }, // 5.33/day
    { creditHours: 11, pairingDays: 2 }, // 5.50/day
    { creditHours: 5, pairingDays: 1 },
    { creditHours: 18, pairingDays: 4 },
    { creditHours: 9.9, pairingDays: 2 },
  ];
  // 8 trips: the 2nd best is 7.10/day, floored to 7:00.
  assert.equal(highCreditPerDayCutoff(trips), 7);
  const kept = trips.filter(t => creditPerDay(t) >= 7);
  assert.equal(kept.length, 2);
  assert.equal(highCreditPerDayCutoff([]), null);
});
