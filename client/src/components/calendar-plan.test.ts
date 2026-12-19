import test from 'node:test';
import assert from 'node:assert/strict';
import { greenSlipGap, splitPlan } from './calendar-plan';
import { calendarSummary } from './calendar-summary';

test('GS trigger uses minutes, caps at 72 and distinguishes unknown credit', () => {
  assert.deepEqual(greenSlipGap(72.5, 67.5), {trigger: 4050, remaining: 0});
  assert.deepEqual(greenSlipGap(80, 70), {trigger: 4320, remaining: 120});
  assert.equal(greenSlipGap(72, 52, true)?.remaining, null);
  assert.equal(greenSlipGap(NaN, 52), null);
});

test('parking and restoring the January five-day changes only the plan', () => {
  const trips = [[2,2,370],[3,4,676],[5,6,630],[8,12,1598],[14,17,1484]].map(([day,last,minutes])=>({
    id:day, startDate:new Date(2027,0,day,9).toISOString(),
    endDate:new Date(2027,0,last,19).toISOString(),
    pairing:{pairingNumber:String(day), creditHours:(minutes/60).toFixed(2),blockHours:'5'}
  }));
  const calculate = (excluded:number[]) => calendarSummary(splitPlan(trips,excluded).included, new Date(2027,0,1),new Date(2027,0,30));
  const dropped=calculate([8]);
  assert.equal(dropped.totalDaysOff,21);
  assert.equal(greenSlipGap(72,dropped.totalCreditHours)?.remaining,860);
  assert.equal(calculate([]).totalCreditHours,79.3);
  assert.equal(splitPlan(trips,[8]).parked[0].id,8);
});
