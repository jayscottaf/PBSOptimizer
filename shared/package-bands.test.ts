import assert from 'node:assert/strict';
import { test } from 'node:test';
import { bandOf, packageBands } from './package-bands';
import { creditPerDayBands, highCreditPerDayCutoff } from './credit-per-day';

test('bands mark the best and bottom quarter of a package', () => {
  const values = [7.1, 7.12, 5, 5.33, 5.5, 5, 4.5, 4.95];
  const bands = packageBands(values, 4)!;
  assert.deepEqual(bands, { high: 7, low: 4.95 });
  assert.deepEqual(
    values.map(v => bandOf(v, bands)),
    ['high', 'high', 'mid', 'mid', 'mid', 'mid', 'low', 'low']
  );
});

test('no colours when there is nothing to compare', () => {
  assert.equal(packageBands([5], 4), null);
  assert.equal(packageBands([5, 5, 5, 5], 4), null);
  assert.equal(bandOf(5, null), null);
});

test('the green band is exactly what the High Credit/Day chip keeps', () => {
  const trips = [
    [7.1, 1],
    [21.35, 3],
    [25, 5],
    [16, 3],
    [11, 2],
    [5, 1],
    [18, 4],
    [9.9, 2],
  ].map(([creditHours, pairingDays]) => ({ creditHours, pairingDays }));
  assert.equal(creditPerDayBands(trips)!.high, highCreditPerDayCutoff(trips));
});

test('ratio bands round to the two decimals shown', () => {
  const bands = packageBands(
    [1.19, 1.12, 1.09, 1.0, 1.21, 1.15, 1.14, 1.3],
    100
  )!;
  assert.equal(bands.high, 1.21);
  assert.equal(bands.low, 1.09);
});
