import assert from 'node:assert/strict';
import { test } from 'node:test';
import { creditPerDay } from './credit-per-day';

test('credit per day compares a turn with a long trip', () => {
  assert.equal(creditPerDay({ creditHours: '7.00', pairingDays: 1 }), 7);
  assert.equal(creditPerDay({ creditHours: 20, pairingDays: 4 }), 5);
  // Missing or zero days never divide by zero.
  assert.equal(creditPerDay({ creditHours: '6.5', pairingDays: 0 }), 6.5);
  assert.equal(creditPerDay({}), 0);
});
