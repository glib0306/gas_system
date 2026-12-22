import { createPool, type Pool, type PoolOptions } from 'mysql2/promise';

/**
 * Creates a MySQL pool with the settings every IGPMS service relies on:
 * dates as strings in UTC, so no local time zone is ever applied (SRS FR-005).
 */
export function createIgpmsPool(uri: string, extra: PoolOptions = {}): Pool {
  return createPool({
    uri,
    dateStrings: true,
    timezone: 'Z',
    connectionLimit: 10,
    ...extra,
  });
}
