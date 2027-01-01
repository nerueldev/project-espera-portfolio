import { describe, expect, it } from 'vitest';
import { formatAgo } from '../services/agents.js';
import { parseServerTime } from '../services/time.js';

describe('parseServerTime', () => {
  it('reads SQLite timestamps as UTC', () => {
    expect(parseServerTime('2026-03-01 23:30:00').toISOString()).toBe('2026-03-01T23:30:00.000Z');
  });
  it('leaves ISO timestamps alone', () => {
    expect(parseServerTime('2026-03-01T23:30:00.000Z').toISOString()).toBe('2026-03-01T23:30:00.000Z');
    expect(parseServerTime('2026-03-01T23:30:00+09:00').toISOString()).toBe('2026-03-01T14:30:00.000Z');
  });
  it('is what relative times use', () => {
    const sqlite = new Date(Date.now() - 5 * 60_000).toISOString().slice(0, 19).replace('T', ' ');
    expect(formatAgo(sqlite)).toBe('5분 전');
  });
});
