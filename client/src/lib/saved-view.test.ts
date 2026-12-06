import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseView, serializeView } from './saved-view';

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
  });
});
