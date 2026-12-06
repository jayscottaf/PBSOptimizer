import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  newestPackageForCategory,
  periodKey,
  shouldAskForSeniority,
  snoozeUntil,
} from './seniority-check';

const pkg = (
  month: string,
  year: number,
  aircraft = '220',
  status = 'completed'
) => ({
  month,
  year,
  status,
  base: 'NYC',
  aircraft,
});

test('the newest package is chosen by calendar month within the category', () => {
  const newest = newestPackageForCategory(
    [
      pkg('September', 2026),
      pkg('December', 2026),
      pkg('January', 2027, '330'),
      pkg('January', 2027, '220', 'processing'),
      pkg('November', 2026),
    ],
    { base: 'NYC', aircraft: '220-B' }
  );
  assert.equal(periodKey(newest!), '2026-12');
});

test('asks once per new bid month', () => {
  const now = new Date(2026, 11, 10);
  assert.equal(
    shouldAskForSeniority({
      newestPeriod: '2027-01',
      confirmedFor: '2026-12',
      snoozedUntil: null,
      now,
    }),
    true
  );
  assert.equal(
    shouldAskForSeniority({
      newestPeriod: '2027-01',
      confirmedFor: '2027-01',
      snoozedUntil: null,
      now,
    }),
    false
  );
  assert.equal(
    shouldAskForSeniority({
      newestPeriod: '2027-01',
      confirmedFor: null,
      snoozedUntil: null,
      now,
    }),
    true
  );
});

test('remind me later waits for the 4th, or a day once it has passed', () => {
  assert.equal(
    snoozeUntil(new Date(2026, 11, 2, 9)),
    new Date(2026, 11, 4).getTime()
  );
  assert.equal(
    snoozeUntil(new Date(2026, 11, 10, 9)),
    new Date(2026, 11, 11).getTime()
  );
  assert.equal(
    shouldAskForSeniority({
      newestPeriod: '2027-01',
      confirmedFor: '2026-12',
      snoozedUntil: new Date(2026, 11, 4).getTime(),
      now: new Date(2026, 11, 3),
    }),
    false
  );
});
