import { MigrationError, type Row } from './model';

// Decimal terabyte, counted on uploaded files or the logical data of one transfer.
export const MAX_MIGRATION_BYTES = 1_000_000_000_000;

/** Count UTF-8 text, binary bytes and scalar values before conversion by the target. */
export function chargeRow(current: number, row: Row): number {
  let size = 0;
  for (const value of Object.values(row)) {
    if (value === null || typeof value === 'boolean') size++;
    else if (Buffer.isBuffer(value)) size += value.length;
    else if (typeof value === 'string') size += Buffer.byteLength(value);
    else if (typeof value === 'number' || typeof value === 'bigint')
      size += String(value).length;
    else
      throw new MigrationError(
        'Unexpected source value cannot be copied safely',
      );
  }
  const next = current + Math.max(1, size);
  if (next > MAX_MIGRATION_BYTES)
    throw new MigrationError('Migration exceeds the 1 TB data limit');
  return next;
}
