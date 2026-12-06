import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PDFParser } from '../pdfParser';
import { decideReread } from '../lib/reread-trips';

// Trip 7949 (JAN 2027) as stored by the old parser: the day-letterless
// deadhead and the second AUS night were dropped.
const BLOCK = [
  '#7949  MO TU           EFFECTIVE JAN04-JAN. 05               CHECK-IN AT  6.30',
  '',
  'DAY   FLIGHT T  DEPARTS   ARRIVES C BLK.  TURN BLK/MAX FDP/MAX PWA FDP/MAX',
  'A       572    LGA 0730  MCI 1002  3.32   .58 223 M                         2',
  'MCI 1100  LGA 1447  2.47  1.13     M                         2',
  'DH   5819    LGA 1600  BOS 1724  1.24       DCI    8.17/13.00 10.54/11.30',
  '1.24DHD',
  'BOS 11.11/THE DAGNY BOSTON              6.19/ 9.00  .00CRD  7.43TL',
  'B      1410    BOS 0605  AUS 1018  5.13       223 M  6.13/12.00  6.13/11.30 2',
  'AUS 19.22/JW MARRIOTT                   5.13/ 9.00  .00CRD  5.13TL',
  'C       487    AUS 0710  TPA 1036  2.26   .55     M                         2',
  'TPA 1131  AUS 1323  2.52              7.13/14.00  7.13/13.00 2',
  'AUS 16.17/JW MARRIOTT                   5.18/ 9.00  .00CRD  5.18TL',
  'D      2098    AUS 0710  BOS 1203  3.53   .57     M                         2',
  'DH   5748    BOS 1300  LGA 1428  1.28       DCI    4.53/14.00  7.18/13.00',
  '1.28DHD',
  'TOTAL CREDIT 23.35TL  20.43BL    2.52CR   26.36FDP                TAFB  80.28',
  'TOTAL PAY    24:59TL    .00SIT   1.24EDP    .00HOL    .00CARVE',
].join('\n');

const reread = new PDFParser().rereadBlock(BLOCK);

test('a trip read by the old parser gets its missing deadhead and night', () => {
  const stored = {
    id: 1,
    pairingNumber: '7949',
    flightSegments: reread!.flightSegments.filter(
      (s: any) => s.flightNumber !== '5819'
    ),
    layovers: reread!.layovers.slice(0, 2),
    deadheads: 1,
    route: 'LGA-MCI-LGA-BOS-AUS-TPA-AUS-BOS-LGA',
  };
  const decision = decideReread(stored, reread);
  assert.equal(decision.kind, 'update');
  if (decision.kind !== 'update') return;
  assert.equal(decision.flightSegments.length, 8);
  assert.equal(decision.layovers.length, 3);
  assert.equal(decision.deadheads, 2);
});

test('an already-correct trip is left alone', () => {
  const stored = {
    id: 1,
    pairingNumber: '7949',
    flightSegments: reread!.flightSegments,
    layovers: reread!.layovers,
    deadheads: reread!.deadheads,
    route: reread!.route,
  };
  assert.deepEqual(decideReread(stored, reread), { kind: 'unchanged' });
});

test('a reading that would lose legs, or is for another trip, is skipped', () => {
  const richer = {
    id: 1,
    pairingNumber: '7949',
    flightSegments: [...reread!.flightSegments, {}],
    layovers: reread!.layovers,
    deadheads: 2,
    route: 'X',
  };
  assert.equal(decideReread(richer, reread).kind, 'skipped');
  assert.equal(
    decideReread({ ...richer, pairingNumber: '1234' }, reread).kind,
    'skipped'
  );
  assert.equal(decideReread(richer, null).kind, 'skipped');
});

test('key order from the database is not a change', () => {
  const reorder = (rows: any[]) =>
    rows.map(row => Object.fromEntries(Object.entries(row).reverse()));
  const stored = {
    id: 1,
    pairingNumber: '7949',
    flightSegments: reorder(reread!.flightSegments),
    layovers: reorder(reread!.layovers),
    deadheads: reread!.deadheads,
    route: reread!.route,
  };
  assert.deepEqual(decideReread(stored, reread), { kind: 'unchanged' });
});
