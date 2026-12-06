import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  groupTripDays,
  formatFlightTime,
  placeLayovers,
  quietDaysLabel,
  tripDayDate,
  tripEnds,
} from './trip-timeline';

test('timeline keeps missing-day offsets, long trips, and unrecognized segments', () => {
  const groups = groupTripDays([
    { date: 'C' },
    { date: 'A' },
    { day: 'H' },
    { date: 'C' },
    { date: 'invalid' },
  ]);
  assert.deepEqual(
    groups.map(g => g.day),
    [1, 3, 8, null]
  );
  assert.equal(groups[1].flights.length, 2);
  assert.equal(
    groups.reduce((n, g) => n + g.flights.length, 0),
    5
  );
});
test('flight times preserve clock values and do not invent missing times', () => {
  assert.equal(formatFlightTime('0750'), '07:50');
  assert.equal(formatFlightTime('15.15'), '15:15');
  assert.equal(formatFlightTime('10:05'), '10:05');
  assert.equal(formatFlightTime(), '—');
});

const flight = (date: string, departure: string, arrival: string) => ({
  date,
  departure,
  arrival,
});

test('layovers sit between the days they separate, in trip order', () => {
  const days = groupTripDays([
    flight('A', 'JFK', 'DTW'),
    flight('A', 'DTW', 'JFK'),
    flight('A', 'JFK', 'JAX'),
    flight('C', 'JAX', 'JFK'),
  ]);
  const jax = { city: 'JAX', duration: '30.39', hotel: 'HYATT' };
  const { after, unplaced } = placeLayovers(days, [jax]);
  assert.deepEqual(after, [jax, null]);
  assert.deepEqual(unplaced, []);
  assert.equal(quietDaysLabel(1, 3), 'Day 2');
  assert.equal(quietDaysLabel(1, 4), 'Days 2–3');
  assert.equal(quietDaysLabel(1, 2), null);
  assert.deepEqual(tripEnds(days), { starts: 'JFK', ends: 'JFK' });
});

test('a red-eye gap with no layover is skipped by matching cities', () => {
  const days = groupTripDays([
    flight('A', 'LGA', 'LAX'),
    flight('B', 'LAX', 'ATL'),
    flight('B', 'ATL', 'MCO'),
    flight('C', 'MCO', 'LGA'),
  ]);
  const mco = { city: 'MCO', duration: '20.10' };
  const extra = { city: 'BOS', duration: '11.00' };
  const { after, unplaced } = placeLayovers(days, [mco, extra]);
  // Three days, two gaps, two layovers: one per gap by count.
  assert.deepEqual(after, [mco, extra, null]);
  assert.deepEqual(unplaced, []);
  const matched = placeLayovers(days, [mco]);
  assert.deepEqual(matched.after, [null, mco, null]);
  assert.deepEqual(matched.unplaced, []);
});

test('layovers that match no gap are still returned', () => {
  const turn = groupTripDays([
    flight('A', 'JFK', 'BOS'),
    flight('A', 'BOS', 'JFK'),
  ]);
  const odd = { city: 'BOS', duration: '2.00' };
  assert.deepEqual(placeLayovers(turn, [odd]).unplaced, [odd]);
});

test('trip days get calendar dates from a single start date', () => {
  assert.equal(tripDayDate('2027-01-01', 1), 'Fri, Jan 1');
  assert.equal(tripDayDate('2026-12-31', 3), 'Sat, Jan 2');
  assert.equal(tripDayDate('bad', 1), null);
});

test('a layover lines up by where the next day leaves from', () => {
  // Land at SFO, hotel in SJC, next day from SJC; one layover is missing
  // from the report so they can't be paired by count.
  const days = groupTripDays([
    flight('A', 'JFK', 'SFO'),
    flight('B', 'SJC', 'SLC'),
    flight('C', 'SLC', 'JFK'),
  ]);
  const sjc = { city: 'SJC', duration: '16.07' };
  const { after, unplaced } = placeLayovers(days, [sjc]);
  assert.deepEqual(after, [sjc, null, null]);
  assert.deepEqual(unplaced, []);
});
