import { Hono } from 'hono';
import { cors } from 'hono/cors';
import type { D1Database } from './db/d1-interface.js';
import { ProviderRegistry } from './providers/registry.js';
import { createChatRoutes } from './routes/chat.js';
import { createConversationRoutes } from './routes/conversations.js';
import { createMemoryRoutes } from './routes/memory.js';
import { createPersonaRoutes } from './routes/persona.js';
import { createProviderRoutes } from './routes/providers.js';
import { createInspectorRoutes } from './routes/inspector.js';
import { createProjectRoutes } from './routes/projects.js';
import { AuthService, type AuthConfig } from './auth/service.js';
import { createAuthRoutes } from './routes/auth.js';
import { createAgentRoutes, createBackupRoutes, createRoomRoutes, createWorkRoutes, agentLink, type AgentLinkNamespace } from './routes/agents.js';
import { createMcpRoutes } from './routes/mcp.js';
import { bearer, timingSafeEqual } from './agents/tokens.js';
import type { AiEnv } from './agents/ai.js';

/** Espera 2.0 bindings. All optional so the 1.0 app and its tests still run without them. */
export interface AgentAppEnv extends AiEnv {
  AGENT_LINK?: AgentLinkNamespace;
  ASSETS?: { fetch(request: Request): Promise<Response> };
  ESPERA_AGENTD_TOKEN?: string;
  ESPERA_MCP_SECRET?: string;
  ESPERA_OWNER_GITHUB_ID?: string;
  ESPERA_PUBLIC_API_ORIGIN?: string;
}

export function createApp(db: D1Database, registry?: ProviderRegistry, options?: { allowedOrigin?: string; credentialEncryptionKey?: string; agentEnv?: AgentAppEnv } & AuthConfig) {
  const app = new Hono();
  const providerRegistry = registry ?? new ProviderRegistry();
  const agentEnv: AgentAppEnv = options?.agentEnv ?? {};
  const authConfig = { ...options, ownerGithubId: agentEnv.ESPERA_OWNER_GITHUB_ID ?? options?.ownerGithubId };
  const ownerUserId = authConfig.ownerGithubId ? `user_github_${authConfig.ownerGithubId}` : undefined;
  const auth = new AuthService(db, authConfig);
  const agentRoutesEnv = { ...agentEnv, ownerUserId, authMode: auth.mode };

  // agentd (EC2) dials out to here; nothing on the server accepts inbound connections.
  const agentdAuthorized = (request: Request) => {
    const token = bearer(request);
    return Boolean(agentEnv.ESPERA_AGENTD_TOKEN && agentEnv.ESPERA_AGENTD_TOKEN.length >= 32 && token && timingSafeEqual(token, agentEnv.ESPERA_AGENTD_TOKEN));
  };
  app.get('/link', async (c) => {
    if (!agentdAuthorized(c.req.raw)) return c.json({ error: 'unauthorized' }, 401);
    const stub = agentLink(agentEnv);
    if (!stub) return c.json({ error: 'agent_link_not_configured' }, 503);
    const url = new URL(c.req.url);
    url.pathname = '/link';
    return stub.fetch(new Request(url.toString(), c.req.raw));
  });
  // Install bundle for the agent server, served from Worker assets behind the same token.
  app.get('/agentd/:file', async (c) => {
    if (!agentdAuthorized(c.req.raw)) return c.json({ error: 'unauthorized' }, 401);
    const file = c.req.param('file');
    if (!/^[A-Za-z0-9._-]+$/.test(file) || file.includes('..') || !agentEnv.ASSETS) return c.json({ error: 'not_found' }, 404);
    const url = new URL(c.req.url);
    url.pathname = `/${file}`;
    return agentEnv.ASSETS.fetch(new Request(url.toString()));
  });

  app.use(
    '*',
    cors({
      origin: options?.allowedOrigin || '*',
      credentials: true,
      allowMethods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
      allowHeaders: ['Content-Type', 'Authorization', 'X-Espera-Credential'],
    })
  );

  app.use('*', async (c, next) => {
    const origin = c.req.header('Origin');
    const method = c.req.method.toUpperCase();
    const isWrite = !['GET', 'HEAD', 'OPTIONS'].includes(method);
    const trustedOrigin = options?.allowedOrigin && options.allowedOrigin !== '*'
      ? options.allowedOrigin
      : undefined;
    if (isWrite && origin && trustedOrigin && origin !== trustedOrigin) {
      c.header('X-Content-Type-Options', 'nosniff');
      c.header('Referrer-Policy', 'no-referrer');
      c.header('Cache-Control', 'no-store');
      return c.json({ error: 'origin_not_allowed' }, 403);
    }

    await next();
    c.header('X-Content-Type-Options', 'nosniff');
    c.header('Referrer-Policy', 'no-referrer');
    c.header('Cache-Control', 'no-store');
  });

  app.use('/api/*', async (c, next) => {
    const pathname = new URL(c.req.url).pathname;
    if (pathname === '/api/health' || pathname.startsWith('/api/auth/')) return next();
    const user = await auth.currentUser(c.req.raw);
    if (user) {
      (c as any).set('userId', user.id);
      (c as any).set('user', user);
    } else if (auth.mode === 'required') {
      return c.json({ error: 'authentication_required' }, 401);
    } else if (auth.mode !== 'disabled') {
      (c as any).set('userId', 'user_default');
    }
    return next();
  });

  // Every JSON body this API takes is an object. Rejecting the rest here keeps
  // broken JSON, `null` and arrays from surfacing as a 500 in a route.
  app.use('/api/*', async (c, next) => {
    if (['POST', 'PUT', 'PATCH'].includes(c.req.method)) {
      const text = await c.req.raw.clone().text();
      if (text.trim()) {
        let body: unknown;
        try { body = JSON.parse(text); } catch { body = undefined; }
        if (!body || typeof body !== 'object' || Array.isArray(body)) return c.json({ error: 'invalid_json_body' }, 400);
      }
    }
    return next();
  });

  app.get('/api/health', (c) => {
    return c.json({
      status: 'ok',
      name: 'Project Espera API Engine',
      version: '2.0.0',
      timestamp: new Date().toISOString(),
    });
  });

  app.route('/api/auth', createAuthRoutes(db, authConfig, agentEnv));

  app.route('/api/chat', createChatRoutes(db, providerRegistry, options?.credentialEncryptionKey));
  app.route('/api/conversations', createConversationRoutes(db));
  app.route('/api/memories', createMemoryRoutes(db, agentEnv));
  app.route('/api/agents', createAgentRoutes(db, agentRoutesEnv));
  app.route('/api/rooms', createRoomRoutes(db, agentRoutesEnv));
  app.route('/api/work', createWorkRoutes(db, agentRoutesEnv));
  app.route('/api/backup', createBackupRoutes(db, agentRoutesEnv));
  app.route('/mcp', createMcpRoutes(db, agentEnv));
  app.route('/api/persona', createPersonaRoutes(db));
  app.route('/api/providers', createProviderRoutes(db, providerRegistry, options?.credentialEncryptionKey));
  app.route('/api/inspector', createInspectorRoutes(db));
  app.route('/api/projects', createProjectRoutes(db));

  app.onError((err, c) => {
    console.error('[App Error]', err instanceof Error ? err.name : 'unknown_error');
    return c.json(
      {
        error: 'Internal Server Error',
        message: 'The server could not complete the request.',
      },
      500
    );
  });

  return app;
}
