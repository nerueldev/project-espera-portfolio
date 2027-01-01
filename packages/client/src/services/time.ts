/**
 * The API returns both ISO strings and SQLite's "YYYY-MM-DD HH:MM:SS", which is
 * UTC without saying so. `new Date()` would read the latter as local time.
 */
export function parseServerTime(value: string): Date {
  return new Date(/^\d{4}-\d\d-\d\d \d\d:\d\d/.test(value) ? `${value.replace(' ', 'T')}Z` : value);
}
