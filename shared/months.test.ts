import assert from 'node:assert/strict';
import { test } from 'node:test';
import { byPeriodNewestFirst, monthIndex } from './months';

test('periods sort as calendar months, newest first', () => {
  // The order the Reasons list showed before: alphabetical within a year.
  const shown = [
    { month: 'SEP', year: 2026 },
    { month: 'OCT', year: 2026 },
    { month: 'NOV', year: 2026 },
    { month: 'MAY', year: 2026 },
    { month: 'JUL', year: 2026 },
    { month: 'JAN', year: 2026 },
    { month: 'DEC', year: 2025 },
  ];
  assert.deepEqual(
    [...shown].sort(byPeriodNewestFirst).map(p => `${p.month} ${p.year}`),
    [
      'NOV 2026',
      'OCT 2026',
      'SEP 2026',
      'JUL 2026',
      'MAY 2026',
      'JAN 2026',
      'DEC 2025',
    ]
  );
});

test('full and abbreviated month names are the same month', () => {
  assert.equal(monthIndex('September'), 9);
  assert.equal(monthIndex('sep'), 9);
  assert.equal(monthIndex('???'), 0);
});
