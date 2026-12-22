/** Epoch ms to a MySQL DATETIME(3) literal in UTC, for example 2026-12-19 08:15:02.120. */
export function toSqlDateTime(ms: number): string {
  return new Date(ms).toISOString().slice(0, 23).replace('T', ' ');
}

/** MySQL DATETIME(3) or DATE string (UTC) to epoch ms. */
export function fromSqlDateTime(s: string): number {
  return Date.parse(s.length === 10 ? `${s}T00:00:00Z` : `${s.replace(' ', 'T')}Z`);
}
