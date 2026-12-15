import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

/**
 * Durable outbox for messages that must reach the control plane even if the
 * link drops or agentd restarts (run start + final result). Rows stay until the
 * Durable Object acknowledges them by id. Live text deltas are not stored: on
 * reconnect the browser receives the final text from the persisted result.
 */
export class Outbox {
  private db: DatabaseSync;

  constructor(path: string) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(path);
    this.db.exec(`PRAGMA journal_mode=WAL;
      CREATE TABLE IF NOT EXISTS outbox (id INTEGER PRIMARY KEY AUTOINCREMENT, body TEXT NOT NULL, created_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT NOT NULL);`);
  }

  add(message: Record<string, unknown>): Record<string, unknown> {
    const result = this.db.prepare('INSERT INTO outbox (body, created_at) VALUES (?, ?)').run(JSON.stringify(message), Date.now());
    return { ...message, outboxId: Number(result.lastInsertRowid) };
  }

  pending(limit = 200): Array<Record<string, unknown>> {
    const rows = this.db.prepare('SELECT id, body FROM outbox ORDER BY id LIMIT ?').all(limit) as Array<{ id: number; body: string }>;
    return rows.map((row) => ({ ...JSON.parse(row.body), outboxId: row.id }));
  }

  ack(ids: number[]): void {
    const stmt = this.db.prepare('DELETE FROM outbox WHERE id = ?');
    for (const id of ids) stmt.run(id);
  }

  /** Drops rows older than maxAgeMs so a long outage cannot grow the file forever. */
  prune(maxAgeMs: number): void {
    this.db.prepare('DELETE FROM outbox WHERE created_at < ?').run(Date.now() - maxAgeMs);
  }

  get(key: string): string | null {
    const row = this.db.prepare('SELECT v FROM kv WHERE k = ?').get(key) as { v: string } | undefined;
    return row?.v ?? null;
  }

  set(key: string, value: string): void {
    this.db.prepare('INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v').run(key, value);
  }

  close(): void { this.db.close(); }
}
