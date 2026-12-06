import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PDFParser } from '../pdfParser';

// Real 4-day pairing from the NYC 220 JAN 2027 package. Day A's second leg
// has no flight number, and the deadhead after it has no day letter; day C
// and the night after it are both in AUS.
const TRIP_7949 = [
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
  '3.53/ 9.00  .00CRD  5.21TL',
  '.00MCD  .00TRP  .00DPA  .00ADG',
  'TOTAL CREDIT 23.35TL  20.43BL    2.52CR   26.36FDP                TAFB  80.28',
  'TOTAL PAY    24:59TL    .00SIT   1.24EDP    .00HOL    .00CARVE',
].join('\n');

const parse = (block: string) =>
  (new PDFParser() as any).parsePairingBlock(block, null);

test('a deadhead after a leg with no flight number is kept', () => {
  const pairing = parse(TRIP_7949);
  const legs = pairing.flightSegments.map(
    (s: any) =>
      `${s.date} ${s.isDeadhead ? 'DH ' : ''}${s.departure}-${s.arrival}`
  );
  assert.deepEqual(legs, [
    'A LGA-MCI',
    'A MCI-LGA',
    'A DH LGA-BOS',
    'B BOS-AUS',
    'C AUS-TPA',
    'C TPA-AUS',
    'D AUS-BOS',
    'D DH BOS-LGA',
  ]);
  assert.equal(pairing.deadheads, 2);
  // Every leg starts where the one before it landed.
  for (let i = 1; i < pairing.flightSegments.length; i++)
    assert.equal(
      pairing.flightSegments[i].departure,
      pairing.flightSegments[i - 1].arrival
    );
});

test('two nights in the same city are both kept, in order', () => {
  const pairing = parse(TRIP_7949);
  assert.deepEqual(
    pairing.layovers.map((l: any) => `${l.city} ${l.duration}`),
    ['BOS 11.11', 'AUS 19.22', 'AUS 16.17']
  );
});
