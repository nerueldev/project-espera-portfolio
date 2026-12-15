import { serve } from '@hono/node-server';
import { createApp } from './app.js';
import { createLocalDatabase, localDbPath } from './db/local-db.js';
import type { AuthMode } from './auth/service.js';
import fs from 'node:fs';
import { createTestDatabase } from './test-utils/test-db.js';

async function start() {
  const port = Number(process.env.PORT) || 8787;
  const ephemeral = process.env.ESPERA_EPHEMERAL_DB === '1';
  const db = ephemeral ? await createTestDatabase() : await createLocalDatabase();
  if (!ephemeral) {
    const persist = () => {
      const bytes = db.export();
      fs.writeFileSync(localDbPath, bytes);
    };
    setInterval(persist, 1000);
    const shutdown = () => { persist(); process.exit(0); };
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
  }
  // Local single-user dev (and the e2e suite) runs without login unless ESPERA_AUTH_MODE overrides it.
  const mode = (process.env.ESPERA_AUTH_MODE as AuthMode | undefined) || 'optional';
  const app = createApp(db, undefined, { credentialEncryptionKey: process.env.ESPERA_MASTER_ENCRYPTION_KEY, mode });

  console.log(`[Espera] Local Server Engine booted successfully on http://127.0.0.1:${port}`);
  serve({
    fetch: app.fetch,
    hostname: '127.0.0.1',
    port,
  });
}

start().catch((err) => {
  console.error('[Espera] Failed to start dev server:', err);
  process.exit(1);
});
