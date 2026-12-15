import path from 'node:path';
import fs from 'node:fs';
import { createTestDatabase } from '../test-utils/test-db.js';
const serverRoot = path.basename(process.cwd()) === 'server'
  ? process.cwd()
  : path.resolve(process.cwd(), 'packages/server');
export const localDbPath = path.join(serverRoot, '.data', 'espera.local.sqlite');

export async function createLocalDatabase() {
  const db = await createTestDatabase({ filePath: localDbPath });
  fs.writeFileSync(localDbPath, db.export());
  return db;
}
