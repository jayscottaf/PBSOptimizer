import assert from 'node:assert/strict';
import { test } from 'node:test';
import { pairingStatistics } from '../lib/hold-probabilities';

test('high credit counts credit per day, not total credit', () => {
  const trip = (creditHours: string, pairingDays: number) => ({
    creditHours,
    blockHours: '5.00',
    holdProbability: 50,
    pairingDays,
  });
  const stats = pairingStatistics([
    trip('7.10', 1), // turn, 7.10 a day
    trip('25.00', 5), // most total credit, 5.00 a day
    trip('16.00', 3),
    trip('11.00', 2),
  ]);
  // Best quarter of four trips is one: the turn, not the 5-day.
  assert.equal(stats.highCredit, 1);
});
