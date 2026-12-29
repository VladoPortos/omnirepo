import { expect, it } from 'vitest';
import { sortRows } from '../sort-rows';

it('orders the raw data without mutating input, even when the displayed text sorts differently', () => {
  const rows = [{ size: 1024, version: 'v10' }, { size: 20, version: 'v2' }];
  const size = { id: 'size', name: 'Size', accessor: () => 'formatted' };
  expect(sortRows(rows, size, 'asc')).toEqual([rows[1], rows[0]]);
  expect(sortRows(rows, { id: 'version', name: 'Version' }, 'asc')[0].version).toBe('v2');
  expect(sortRows(rows, { ...size, sortValue: (r) => -r.size }, 'desc')[0].size).toBe(20);
  expect(rows[0].size).toBe(1024);
});
