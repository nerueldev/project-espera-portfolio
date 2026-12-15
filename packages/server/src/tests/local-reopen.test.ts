import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { createTestDatabase } from '../test-utils/test-db.js';

it('reopens a local 2.0 database without losing data or disabling foreign keys', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'espera-reopen-'));
  try {
    const filePath = join(dir, 'local.sqlite');
    const db = await createTestDatabase({ filePath });
    await db.exec("CREATE TABLE marker (value TEXT); INSERT INTO marker VALUES ('saved')");
    writeFileSync(filePath, db.export());
    expect(await db.prepare('PRAGMA foreign_keys').first('foreign_keys')).toBe(1);
    const reopened = await createTestDatabase({ filePath });
    expect(await reopened.prepare('SELECT value FROM marker').first('value')).toBe('saved');
    await reopened.prepare('SELECT settings_json, participants_json FROM conversations').all();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
