import { Hono } from 'hono';
import type { D1Database } from '../db/d1-interface.js';
import { AuthService, type AuthConfig } from '../auth/service.js';
import { removeMemoryVectors } from '../agents/ai.js';
import { forgetAgentUser, type AgentRoutesEnv } from './agents.js';

export function createAuthRoutes(db: D1Database, config: AuthConfig, agentEnv: AgentRoutesEnv = {}) {
  const router = new Hono();
  const auth = new AuthService(db, config);
  router.get('/me', (c) => auth.me(c.req.raw));
  router.get('/github', (c) => auth.beginGithub(c.req.raw));
  router.get('/github/callback', (c) => auth.finishGithub(c.req.raw));
  router.post('/exchange', (c) => auth.exchangeGithubHandoff(c.req.raw));
  router.post('/logout', (c) => auth.logout(c.req.raw));
  router.delete('/account', (c) => auth.deleteAccount(c.req.raw, async (userId) => {
    await forgetAgentUser(agentEnv, userId);
    const { results } = await db.prepare('SELECT id FROM memories WHERE user_id = ?').bind(userId).all<{ id: string }>();
    await removeMemoryVectors(agentEnv, (results ?? []).map((row) => row.id));
  }));
  return router;
}
