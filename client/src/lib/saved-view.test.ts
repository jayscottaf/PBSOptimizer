import assert from 'node:assert/strict';
import { test } from 'node:test';
import { filtersForNewPackage, parseView, serializeView } from './saved-view';

test('filters, sort and days off survive a round trip', () => {
  const day = new Date(2027, 0, 9);
  const raw = serializeView({
    filters: {
      averageDailyCreditMin: 5.5,
      layoverLocations: ['AUS', 'JAX'],
      preferredDaysOff: [day],
      rotationNumber: '',
      creditMax: undefined,
      excludeLayoverCities: [],
    },
    sortColumn: 'creditPerDay',
    sortDirection: 'desc',
    hideConflicts: true,
  });
  const view = parseView(raw)!;
  assert.deepEqual(Object.keys(view.filters).sort(), [
    'averageDailyCreditMin',
    'layoverLocations',
    'preferredDaysOff',
  ]);
  assert.equal(
    (view.filters.preferredDaysOff as Date[])[0].getTime(),
    day.getTime()
  );
  assert.equal(view.sortColumn, 'creditPerDay');
  assert.equal(view.hideConflicts, true);
});

test('unreadable saved data starts clean', () => {
  assert.equal(parseView(null), null);
  assert.equal(parseView('not json'), null);
  assert.deepEqual(parseView('{"sortDirection":"sideways"}'), {
    filters: {},
    sortColumn: undefined,
    sortDirection: undefined,
    hideConflicts: undefined,
    context: null,
  });
});

const jan = { period: '2027-01', creditPerDay: 7, creditBlock: 1.33 };

test('a new month drops days off and chip filters at the old cutoff', () => {
  const changes = filtersForNewPackage(
    {
      preferredDaysOff: [new Date(2027, 0, 9)],
      averageDailyCreditMin: 7,
      efficiency: 1.33,
      layoverLocations: ['AUS'],
    },
    jan,
    { period: '2027-02', creditPerDay: 6.5, creditBlock: 1.28 }
  );
  assert.deepEqual(changes, {
    preferredDaysOff: undefined,
    averageDailyCreditMin: undefined,
    efficiency: undefined,
  });
});

test('numbers typed by hand are kept', () => {
  const changes = filtersForNewPackage(
    { averageDailyCreditMin: 5.5, efficiency: 1.2 },
    jan,
    { period: '2027-02', creditPerDay: 6.5, creditBlock: 1.28 }
  );
  assert.deepEqual(changes, {});
});

test('the same month moves chip filters to the new cutoff and keeps days off', () => {
  const changes = filtersForNewPackage(
    {
      preferredDaysOff: [new Date(2027, 0, 9)],
      averageDailyCreditMin: 7,
      efficiency: 1.33,
    },
    jan,
    { period: '2027-01', creditPerDay: 7, creditBlock: 1.35 }
  );
  assert.deepEqual(changes, { efficiency: 1.35 });
});
