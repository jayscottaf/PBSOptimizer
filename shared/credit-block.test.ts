import assert from 'node:assert/strict';
import { test } from 'node:test';
import { bandOf } from './package-bands';
import { creditBlockBands, creditBlockRatio } from './credit-block';

test('C/B colours follow the package, not fixed cutoffs', () => {
  const trips = [
    [16.28, 14.5],
    [16.9, 14.18],
    [15.75, 15.68],
    [16.97, 15.62],
    [21.3, 17.6],
    [17.9, 14.8],
    [15.0, 13.2],
    [16.1, 14.9],
  ].map(([creditHours, blockHours]) => ({ creditHours, blockHours }));
  const bands = creditBlockBands(trips)!;
  const colours = trips.map(t => bandOf(creditBlockRatio(t), bands));
  // Best two green, worst two red, the rest plain: none of these reach the
  // old fixed 1.30 "green" line.
  assert.equal(colours.filter(c => c === 'high').length, 2);
  assert.equal(colours.filter(c => c === 'low').length, 2);
  assert.ok(trips.every(t => creditBlockRatio(t) < 1.3));
  assert.equal(creditBlockRatio({ creditHours: 5, blockHours: 0 }), 0);
});
