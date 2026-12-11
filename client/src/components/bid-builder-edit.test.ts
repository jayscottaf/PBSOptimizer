import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { BidPreference } from '@shared/bidTypes';
import {
  buildPreference,
  formFromPreference,
  mergeEditedPreference,
} from './bid-builder';

const roundTrip = (pref: BidPreference) =>
  buildPreference(formFromPreference(pref));

test('every kind of preference survives opening it for edit and saving', () => {
  const prefs: BidPreference[] = [
    {
      type: 'award',
      filter: {
        pairingDaysMin: 3,
        pairingDaysMax: 3,
        departOnDOWs: ['Monday', 'Tuesday'],
        layoverCities: ['AUS', 'SAN'],
        averageDailyCreditMin: 5.5,
        hasRedeye: false,
        pairingNumbers: ['8051'],
      },
      limit: 2,
    },
    {
      type: 'avoid',
      filter: { checkInStations: ['EWR'] },
      elseStartNext: true,
    },
    {
      type: 'preferOff',
      preferOffDates: ['2026-12-24', '2026-12-25'],
      preferOffDOWs: ['Saturday', 'Sunday'],
    },
    { type: 'setConditionCredit', creditWindow: 'min' },
    { type: 'setConditionCredit', creditWindow: 'normal' },
    {
      type: 'setConditionPattern',
      patternDaysOnMin: 4,
      patternDaysOnMax: 6,
      patternDaysOffMin: 1,
    },
    { type: 'clearScheduleStartNext' },
  ];
  for (const pref of prefs) {
    assert.deepEqual(mergeEditedPreference(pref, roundTrip(pref)!), pref);
  }
});

test('an edit changes only what was edited, in place', () => {
  const original: BidPreference = {
    type: 'award',
    filter: { pairingDaysMin: 2, pairingDaysMax: 2 },
    why: 'Short trips score well for you',
  };
  const form = formFromPreference(original);
  form.departOnDOWs = ['Wednesday', 'Monday'];
  const edited = mergeEditedPreference(original, buildPreference(form)!);
  assert.deepEqual(edited, {
    type: 'award',
    filter: {
      pairingDaysMin: 2,
      pairingDaysMax: 2,
      departOnDOWs: ['Monday', 'Wednesday'],
    },
  });
  // Saving without changes keeps the original, Auto-draft note included.
  assert.equal(mergeEditedPreference(original, roundTrip(original)!), original);
});

test('Prefer Off dates keep their priority order when edited', () => {
  const original: BidPreference = {
    type: 'preferOff',
    preferOffDates: ['2026-12-28', '2026-12-27', '2026-12-25'],
  };
  const form = formFromPreference(original);
  // Drop Dec 27, add Dec 31 (the calendar hands dates back in any order).
  form.preferOffDates = [
    new Date(2026, 11, 31),
    new Date(2026, 11, 25),
    new Date(2026, 11, 28),
  ];
  const edited = mergeEditedPreference(original, buildPreference(form)!);
  assert.deepEqual(edited.preferOffDates, [
    '2026-12-28',
    '2026-12-25',
    '2026-12-31',
  ]);
});
