import { test } from 'node:test';
import assert from 'node:assert/strict';
import { calendarOrigin, type LineForCalendar } from './line-calendar';

const line: LineForCalendar = {
  month: 'JAN', year: 2027, monthNumber: 1, category: 'NYC 220B',
  seniority: 1, bidPackageFound: true,
  items: [{ kind: 'pairing', code: '7911', day: 2, endDay: 2,
    startTime: '06:00', releaseTime: '14:35', creditHours: 6.17, pairingId: 1 }],
};
const event = { pairing: { pairingNumber: '7911' }, startDate: new Date(2027,0,2,6).toISOString() };

test('an older entry must match report number and departure day', () => {
  assert.equal(calendarOrigin(event, line).label, 'Report match');
  assert.equal(calendarOrigin({...event, pairing: {pairingNumber: '8066'}}, line).inReport, false);
  assert.equal(calendarOrigin({...event, startDate: new Date(2027,0,3,6).toISOString()}, line).inReport, false);
  assert.equal(calendarOrigin(event).label, 'Source unknown');
});
test('manual plans can become awards without losing their source', () => {
  const manual = {...event, notes: '[pbs:manual]'};
  assert.equal(calendarOrigin(manual, line).inReport, true);
  assert.equal(calendarOrigin(manual, line).origin, 'Manual');
  assert.equal(calendarOrigin(manual).inReport, false);
  assert.equal(calendarOrigin({...event,notes:'[pbs:wide]'}).inReport,true);
});
