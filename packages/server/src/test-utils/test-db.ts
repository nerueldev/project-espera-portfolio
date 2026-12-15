import initSqlJs from 'sql.js';
import fs from 'node:fs';
import path from 'node:path';
import { SqlJsD1Adapter } from '../db/sqljs-adapter.js';

export async function createTestDatabase(options: { filePath?: string } = {}): Promise<SqlJsD1Adapter> {
  const SQL = await initSqlJs();
  const existing = options.filePath && fs.existsSync(options.filePath)
    ? new Uint8Array(fs.readFileSync(options.filePath))
    : undefined;
  const db = new SQL.Database(existing);
  db.exec('PRAGMA foreign_keys = ON');

  // Find and read migration schema
  const migrationDir = path.basename(process.cwd()) === 'server'
    ? path.resolve(process.cwd(), 'migrations')
    : path.resolve(process.cwd(), 'packages/server/migrations');
  for (const file of fs.readdirSync(migrationDir).filter((x) => x.endsWith('.sql')).sort()) {
    // Older local files lack migration tracking. Skip only existing columns,
    // so tables and indexes from the same migration can still be created.
    const sql = fs.readFileSync(path.join(migrationDir, file), 'utf8');
    db.exec(existing ? sql.replace(/^ALTER TABLE (\w+) ADD COLUMN (\w+) [^;]+;/gmi,
      (statement, table, column) => {
        const info = db.exec('PRAGMA table_info(' + table + ')');
        return info[0]?.values.some(row => row[1] === column) ? '' : statement;
      }) : sql);
  }

  if (options.filePath) {
    fs.mkdirSync(path.dirname(options.filePath), { recursive: true });
    const originalClose = (db as any).close?.bind(db);
    if (originalClose) (db as any).close = () => {
      fs.writeFileSync(options.filePath!, Buffer.from((db as any).export()));
      originalClose();
    };
  }

  return new SqlJsD1Adapter(db as any);
}
