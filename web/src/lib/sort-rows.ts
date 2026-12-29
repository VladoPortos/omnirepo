import type { ColumnDef } from '@/components/common/DataTable';

const natural = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

// Use raw sizes and timestamps, not the formatted strings rendered by accessors.
export function sortRows<T>(rows: T[], column: ColumnDef<T>, direction: 'asc' | 'desc') {
  function value(row: T) {
    return column.sortValue?.(row) ?? row[column.id as keyof T] ?? column.accessor?.(row) ?? '';
  }
  return [...rows].sort((a, b) => {
    const x = value(a);
    const y = value(b);
    const delta = typeof x === 'number' && typeof y === 'number'
      ? x - y
      : natural.compare(String(x), String(y));
    return direction === 'asc' ? delta : -delta;
  });
}
