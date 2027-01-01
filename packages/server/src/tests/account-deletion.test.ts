import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createApp, type AgentAppEnv } from '../app.js';
import type { D1Database } from '../db/d1-interface.js';
import { MemoryRepository } from '../db/repositories/memory.repo.js';
import { UserRepository } from '../db/repositories/user.repo.js';
import { createTestDatabase } from '../test-utils/test-db.js';

// The search index and the agent link are fakes: nothing outside this test is touched.
let db: D1Database;
const steps: string[] = [];
const removed: string[][] = [];
const deleteByIds = vi.fn(async (ids: string[]) => { steps.push('vectors'); removed.push(ids); });
const forget = vi.fn(async (input: Request | string, init?: RequestInit) => {
  const request = typeof input === 'string' ? new Request(input, init) : input;
  steps.push(new URL(request.url).pathname);
  expect(await request.json()).toEqual({ userId: 'user_gone' });
  return Response.json({ ok: true });
});
const agentEnv: AgentAppEnv = {
  VECTORIZE: { deleteByIds, upsert: vi.fn(), query: vi.fn() },
  AGENT_LINK: { idFromName: () => 'main', get: () => ({ fetch: forget }) },
};

beforeEach(async () => {
  db = await createTestDatabase();
  steps.length = 0;
  removed.length = 0;
  const users = new UserRepository(db);
  const memories = new MemoryRepository(db);
  for (const id of ['user_gone', 'user_stays']) {
    await users.ensureUser(id);
    for (let n = 0; n < (id === 'user_gone' ? 130 : 1); n++) {
      await memories.createCandidate({ userId: id, type: 'fact', subject: 'user', predicate: `p${n}`, valueJson: n, canonicalText: `${id} ${n}` });
    }
  }
  const hash = Buffer.from(await crypto.subtle.digest('SHA-256', new TextEncoder().encode('token'))).toString('hex');
  await db.prepare(`INSERT INTO sessions (id, user_id, token_hash, expires_at) VALUES ('s', 'user_gone', ?, datetime('now', '+1 day'))`).bind(hash).run();
});
afterEach(() => vi.restoreAllMocks());

const count = async (table: string, userId: string) =>
  (await db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${table === 'users' ? 'id' : 'user_id'} = ?`).bind(userId).first<{ n: number }>())!.n;
const remove = (env: AgentAppEnv) => createApp(db, undefined, { mode: 'optional', agentEnv: env })
  .fetch(new Request('http://localhost/api/auth/account', { method: 'DELETE', headers: { Cookie: 'espera_session=token' } }));

it('erases the search index and the agent link together with the account, and nobody else', async () => {
  const ids = (await db.prepare(`SELECT id FROM memories WHERE user_id = 'user_gone'`).all<{ id: string }>()).results.map((row) => row.id);
  expect((await remove(agentEnv)).status).toBe(200);
  expect(steps).toEqual(['/forget', 'vectors', 'vectors']);
  expect(removed.every((batch) => batch.length <= 100)).toBe(true);
  expect(removed.flat().sort()).toEqual(ids.sort());
  expect(await count('users', 'user_gone')).toBe(0);
  expect(await count('memories', 'user_gone')).toBe(0);
  expect(await count('memories', 'user_stays')).toBe(1);
});

it.each(['search index', 'agent link'])('keeps the account when the %s cannot be cleaned, so the user can try again', async (part) => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  if (part === 'search index') deleteByIds.mockRejectedValueOnce(new Error('down'));
  else forget.mockResolvedValueOnce(Response.json({}, { status: 500 }));
  const failed = await remove(agentEnv);
  expect(failed.status).toBe(503);
  expect(await failed.json()).toMatchObject({ error: 'account_cleanup_failed' });
  expect(failed.headers.get('set-cookie')).toBeNull();
  expect(await count('memories', 'user_gone')).toBe(130);
  expect((await remove(agentEnv)).status).toBe(200);
  expect(await count('users', 'user_gone')).toBe(0);
});

it('deletes the account where neither is configured', async () => {
  expect((await remove({})).status).toBe(200);
  expect(await count('users', 'user_gone')).toBe(0);
});
