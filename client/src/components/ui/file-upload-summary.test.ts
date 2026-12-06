import assert from 'node:assert/strict';
import { test } from 'node:test';
import { savedWorkSummary } from './file-upload';

test('the upload toast says what moved to the new copy', () => {
  assert.equal(
    savedWorkSummary(undefined),
    'Earlier versions and their saved work are preserved.'
  );
  assert.equal(
    savedWorkSummary({ favorites: 3, calendar: 1, unmatched: 0 }),
    'Moved 3 saved trips and 1 calendar entry to this copy.'
  );
  assert.equal(
    savedWorkSummary({ favorites: 0, calendar: 2, unmatched: 1 }),
    'Moved 2 calendar entries to this copy. 1 item has no matching trip and stayed on the earlier copy.'
  );
});
