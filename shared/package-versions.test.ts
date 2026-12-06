import assert from 'node:assert/strict';
import { test } from 'node:test';
import { replacedPackages } from './package-versions';

const pkg = (
  id: number,
  month: string,
  uploadedAt: string,
  aircraft = '220',
  status = 'completed'
) => ({ id, month, year: 2027, base: 'NYC', aircraft, status, uploadedAt });

test('older uploads of the same bid month are replaced by the newest', () => {
  const replaced = replacedPackages([
    pkg(20, 'January', '2026-12-01'),
    pkg(21, 'JAN', '2026-12-06T20:00:00Z'),
    pkg(22, 'January', '2026-12-06T21:00:00Z', '220-B'),
    pkg(23, 'January', '2026-12-07', '220', 'failed'),
    pkg(24, 'January', '2026-12-05', '330'),
    pkg(25, 'December', '2026-11-01'),
  ]);
  assert.deepEqual([...replaced].sort(), [
    [20, 22],
    [21, 22],
  ]);
});
