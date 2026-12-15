import { Hono } from 'hono';
import { scopesVisibleTo, agentScope, type AgentKey } from '@espera/shared';
import type { D1Database } from '../db/d1-interface.js';
import { MemoryRepository } from '../db/repositories/memory.repo.js';
import { PersonaRepository } from '../db/repositories/persona.repo.js';
import { AgentProfileRepository } from '../agents/profiles.js';
import { ContextEngine } from '../context/engine.js';
import { bearer, verifyMcpToken } from '../agents/tokens.js';
import { semanticScores, type AiEnv } from '../agents/ai.js';

/**
 * Espera memory over MCP (Streamable HTTP transport, JSON responses only).
 * Work-mode agents started through Paseo get a per-AI bearer token, so each
 * AI sees shared memories plus its own private ones, never another AI's.
 * Agents can only *propose* memories; the user approves them in Espera.
 */
const PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];

const TOOLS = [
  {
    name: 'memory_search',
    description: 'Search the memories the user approved (shared ones and your own private ones). Use before asking the user about preferences, constraints or project facts.',
    inputSchema: { type: 'object', properties: { query: { type: 'string', description: 'What to look for' }, limit: { type: 'integer', minimum: 1, maximum: 30, default: 10 } }, required: ['query'] },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'memory_propose',
    description: 'Propose a new long-term memory about the user or project. It stays pending until the user approves it in Espera. Do not propose secrets or credentials.',
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string', maxLength: 500, description: 'One self-contained sentence' },
        type: { type: 'string', enum: ['fact', 'preference', 'constraint', 'goal', 'project', 'relationship'] },
        importance: { type: 'integer', minimum: 1, maximum: 5, default: 3 },
        visibility: { type: 'string', enum: ['private', 'shared'], default: 'private', description: 'private = only you; shared = every Espera AI (the user still decides)' },
      },
      required: ['text', 'type'],
    },
  },
  {
    name: 'persona_get',
    description: 'Read your Espera persona and the user-wide principles you should follow.',
    inputSchema: { type: 'object', properties: {} },
    annotations: { readOnlyHint: true },
  },
];

const SECRET_PATTERN = /(sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16}|-----BEGIN [A-Z ]*PRIVATE KEY-----|xox[baprs]-[A-Za-z0-9-]{10,})/;

export function createMcpRoutes(db: D1Database, env: AiEnv & { ESPERA_MCP_SECRET?: string }) {
  const router = new Hono();
  const memories = new MemoryRepository(db);
  const personas = new PersonaRepository(db);
  const profiles = new AgentProfileRepository(db);
  const engine = new ContextEngine();

  router.get('/', (c) => c.json({ error: 'method_not_allowed' }, 405, { Allow: 'POST' }));
  router.delete('/', (c) => c.body(null, 405, { Allow: 'POST' }));

  router.post('/', async (c) => {
    const token = bearer(c.req.raw);
    const caller = env.ESPERA_MCP_SECRET && token ? await verifyMcpToken(env.ESPERA_MCP_SECRET, token) : null;
    if (!caller) return c.json({ jsonrpc: '2.0', id: null, error: { code: -32001, message: 'unauthorized' } }, 401, { 'WWW-Authenticate': 'Bearer' });
    const agentKey = caller.agentKey as AgentKey;

    const payload = await c.req.json().catch(() => null);
    if (Array.isArray(payload)) {
      const out = (await Promise.all(payload.map((m) => handle(m)))).filter(Boolean);
      return out.length ? c.json(out) : c.body(null, 202);
    }
    const result = await handle(payload);
    return result ? c.json(result) : c.body(null, 202);

    async function handle(msg: any): Promise<unknown> {
      if (!msg || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
        return { jsonrpc: '2.0', id: msg?.id ?? null, error: { code: -32600, message: 'invalid request' } };
      }
      const isNotification = msg.id === undefined || msg.id === null;
      const ok = (result: unknown) => (isNotification ? null : { jsonrpc: '2.0', id: msg.id, result });
      const fail = (code: number, message: string) => (isNotification ? null : { jsonrpc: '2.0', id: msg.id, error: { code, message } });
      switch (msg.method) {
        case 'initialize': {
          const requested = msg.params?.protocolVersion;
          return ok({
            protocolVersion: PROTOCOL_VERSIONS.includes(requested) ? requested : PROTOCOL_VERSIONS[0],
            capabilities: { tools: { listChanged: false } },
            serverInfo: { name: 'espera-memory', version: '2.0.0' },
            instructions: 'Espera memory for this user. Search before assuming; propose only durable, non-secret facts. Proposals need the user\'s approval.',
          });
        }
        case 'notifications/initialized':
        case 'notifications/cancelled':
          return null;
        case 'ping':
          return ok({});
        case 'tools/list':
          return ok({ tools: TOOLS });
        case 'tools/call':
          try {
            return ok(await callTool(String(msg.params?.name), msg.params?.arguments ?? {}));
          } catch (error) {
            return ok({ isError: true, content: [{ type: 'text', text: error instanceof Error ? error.message : 'tool failed' }] });
          }
        default:
          return fail(-32601, `method not found: ${msg.method}`);
      }
    }

    async function callTool(name: string, args: any) {
      const userId = caller!.userId;
      if (name === 'memory_search') {
        const query = String(args.query ?? '').slice(0, 500);
        const limit = Math.min(Math.max(Number(args.limit) || 10, 1), 30);
        const visible = await memories.getActiveMemories(userId, undefined, scopesVisibleTo(agentKey));
        const semantic = await semanticScores(env, userId, query);
        const ranked = engine.rankMemories(visible, query)
          .map((r) => ({ ...r, score: r.score + Math.round((semantic[r.memory.id] ?? 0) * 40) }))
          .sort((a, b) => b.score - a.score)
          .slice(0, limit);
        const text = ranked.length
          ? ranked.map(({ memory }) => `- [${memory.type}${memory.scope && memory.scope !== 'shared' ? ', private' : ''}] ${memory.canonicalText} (importance ${memory.importance})`).join('\n')
          : 'No approved memories matched.';
        return { content: [{ type: 'text', text }], structuredContent: { memories: ranked.map(({ memory }) => ({ id: memory.id, type: memory.type, text: memory.canonicalText, importance: memory.importance, scope: memory.scope ?? 'shared' })) } };
      }
      if (name === 'memory_propose') {
        const text = String(args.text ?? '').trim();
        if (!text || text.length > 500) throw new Error('text must be 1-500 characters');
        if (SECRET_PATTERN.test(text)) throw new Error('refused: looks like a secret or credential');
        const types = ['fact', 'preference', 'constraint', 'goal', 'project', 'relationship'];
        if (!types.includes(args.type)) throw new Error('invalid type');
        const created = await memories.createCandidate({
          userId,
          type: args.type,
          subject: 'user',
          predicate: 'noted_by_agent',
          valueJson: text,
          canonicalText: text,
          sourceKind: 'inferred_from_conversation',
          importance: Math.min(5, Math.max(1, Math.round(Number(args.importance) || 3))),
          confidence: 0.7,
          scope: args.visibility === 'shared' ? 'shared' : agentScope(agentKey),
          creationReason: `Proposed by ${agentKey} via MCP (work mode)`,
        });
        return { content: [{ type: 'text', text: `Proposed (pending user approval): ${created.id}` }] };
      }
      if (name === 'persona_get') {
        const [profile, persona] = await Promise.all([profiles.get(userId, agentKey), personas.getActivePersona(userId)]);
        const lines = [
          `# ${profile.displayName}`, profile.instructions, `Tone: ${profile.toneAndManner}`, ...profile.principles.map((p, i) => `${i + 1}. ${p}`),
          persona ? `\n# User-wide principles\n${persona.instructions}\nTone: ${persona.toneAndManner}\n${persona.principles.map((p, i) => `${i + 1}. ${p}`).join('\n')}` : '',
        ];
        return { content: [{ type: 'text', text: lines.filter(Boolean).join('\n') }] };
      }
      throw new Error(`unknown tool ${name}`);
    }
  });

  return router;
}
