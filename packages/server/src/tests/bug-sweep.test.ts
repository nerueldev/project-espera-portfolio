import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Memory, MemoryCandidate, Message, Persona } from '@espera/shared';
import { Hono } from 'hono';
import { createApp } from '../app.js';
import { composeAgentTurn } from '../agents/context.js';
import { ContextEngine } from '../context/engine.js';
import type { D1Database } from '../db/d1-interface.js';
import { ConversationRepository } from '../db/repositories/conversation.repo.js';
import { MemoryRepository } from '../db/repositories/memory.repo.js';
import { ProjectRepository } from '../db/repositories/project.repo.js';
import { UserRepository } from '../db/repositories/user.repo.js';
import { MemoryDeduplicator } from '../memory/deduplicator.js';
import { MemoryLifecycleCoordinator } from '../memory/lifecycle.js';
import { AnthropicProvider } from '../providers/anthropic.provider.js';
import { GeminiProvider } from '../providers/gemini.provider.js';
import { normalizeBaseUrl, setEndpointPolicy } from '../providers/http.js';
import { OpenAIProvider } from '../providers/openai.provider.js';
import { createAgentRoutes } from '../routes/agents.js';
import { createTestDatabase } from '../test-utils/test-db.js';

const credential = { apiKey: 'test-key' };
const ask = (extra: object = {}) => ({ modelId: 'm', messages: [{ role: 'user' as const, content: 'hi' }], credential, ...extra });
const sse = (body: string) => vi.stubGlobal('fetch', vi.fn(async () => new Response(body, { status: 200 })));
const sent = (call = 0) => {
  const init = (globalThis.fetch as unknown as ReturnType<typeof vi.fn>).mock.calls[call][1] as RequestInit;
  return { init, body: JSON.parse(String(init.body)) };
};
async function read(stream: AsyncIterable<{ delta: string }>) {
  let text = '';
  for await (const chunk of stream) text += chunk.delta;
  return text;
}

afterEach(() => { vi.unstubAllGlobals(); setEndpointPolicy(undefined); });

describe('provider streams', () => {
  it('reads Gemini events framed with CRLF', async () => {
    sse('data: {"candidates":[{"content":{"parts":[{"text":"hello "}]}}]}\r\n\r\ndata: {"candidates":[{"content":{"parts":[{"text":"world"}]}}]}\r\n\r\n');
    expect(await read(new GeminiProvider().stream(ask()))).toBe('hello world');
  });

  it('keeps a last event that has no trailing newline', async () => {
    sse('data: {"candidates":[{"content":{"parts":[{"text":"tail"}]}}]}');
    expect(await read(new GeminiProvider().stream(ask()))).toBe('tail');
    sse('data: {"choices":[{"delta":{"content":"tail"}}]}');
    expect(await read(new OpenAIProvider().stream(ask()))).toBe('tail');
    sse('data: {"type":"content_block_delta","delta":{"text":"tail"}}');
    expect(await read(new AnthropicProvider().stream(ask()))).toBe('tail');
  });

  it('reports an error event instead of ending as a complete answer', async () => {
    sse('data: {"choices":[{"delta":{"content":"par"}}]}\n\ndata: {"error":{"type":"server_error","message":"x"}}\n\n');
    await expect(read(new OpenAIProvider().stream(ask()))).rejects.toMatchObject({ code: 'provider_unavailable' });
    sse('event: error\ndata: {"type":"error","error":{"type":"overloaded_error","message":"x"}}\n\n');
    await expect(read(new AnthropicProvider().stream(ask()))).rejects.toMatchObject({ code: 'provider_unavailable' });
    sse('data: {"error":{"code":429,"status":"RESOURCE_EXHAUSTED"}}\r\n\r\n');
    await expect(read(new GeminiProvider().stream(ask()))).rejects.toMatchObject({ code: 'rate_limited' });
  });

  it('forwards the abort signal so a cancelled turn stops upstream', async () => {
    const signal = new AbortController().signal;
    for (const provider of [new OpenAIProvider(), new AnthropicProvider(), new GeminiProvider()]) {
      sse('');
      await read(provider.stream(ask({ signal })));
      expect(sent().init.signal).toBe(signal);
    }
  });
});

describe('provider requests', () => {
  it('sends every system message to Anthropic', async () => {
    sse('');
    await read(new AnthropicProvider().stream(ask({ messages: [
      { role: 'system', content: 'PERSONA' }, { role: 'system', content: 'EARLIER SUMMARY' }, { role: 'user', content: 'hi' },
    ] })));
    expect(sent().body.system).toBe('PERSONA\n\nEARLIER SUMMARY');
  });

  it('leaves temperature out unless it was asked for, and leaves room for the answer', async () => {
    for (const provider of [new OpenAIProvider(), new AnthropicProvider()]) {
      sse('');
      await read(provider.stream(ask()));
      expect(sent().body).not.toHaveProperty('temperature');
      sse('');
      await read(provider.stream(ask({ temperature: 0.2 })));
      expect(sent().body.temperature).toBe(0.2);
    }
    sse('');
    await read(new AnthropicProvider().stream(ask()));
    expect(sent().body.max_tokens).toBeGreaterThanOrEqual(16000);
  });

  it('never repeats the Anthropic key in a network error', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('failed with test-key'); }));
    await expect(new AnthropicProvider().generate(ask())).rejects.toMatchObject({ code: 'network_error', message: 'failed with [REDACTED]' });
  });
});

describe('endpoint policy for IPv6 literals', () => {
  it.each(['https://[::1]/v1', 'https://[fd00::1]/v1', 'https://[fe80::1]/v1', 'https://[::ffff:127.0.0.1]/v1', 'https://[::ffff:169.254.169.254]/v1', 'https://[2606:4700::1111]/v1'])('blocks %s', (url) => {
    setEndpointPolicy('public-https');
    expect(() => normalizeBaseUrl(url, '')).toThrow(/not allowed/);
  });
});

describe('context selection', () => {
  const memory = (id: string, text: string, importance: number) => ({ id, type: 'fact', status: 'active', subject: 's', predicate: 'p', canonicalText: text, importance, confidence: 1, createdAt: '2020-01-01', updatedAt: '2020-01-01' }) as unknown as Memory;
  const message = (id: string, role: 'user' | 'assistant', content: string) => ({ id, role, content }) as unknown as Message;
  const persona = { name: 'E', version: 1, instructions: '', toneAndManner: '', principles: [] } as unknown as Persona;
  const compose = (recentMessages: Message[], activeMemories: Memory[] = []) => new ContextEngine().compose({
    userId: 'u', conversationId: 'c', currentQuery: recentMessages.at(-1)!.content, persona, project: null, activeMemories, recentMessages, providerId: 'mock', modelId: 'm',
  });

  it('skips a memory that is too long and keeps the ones after it', () => {
    const long = memory('long', 'x'.repeat(50_000), 5);
    const short = memory('short', 'likes tea', 1);
    expect(compose([message('1', 'user', 'hello')], [long, short]).contextRun.selectedMemoryIds).toEqual(['short']);
    const agent = { agentKey: 'claude', displayName: 'C', version: 1, instructions: '', toneAndManner: '', principles: [] };
    const turn = composeAgentTurn({ agent, profiles: [agent], participants: ['claude'], mode: 'direct', persona, project: null, history: [], memories: [long, short], directive: null } as any);
    expect(JSON.stringify(turn)).toContain('likes tea');
  });

  it('never starts the turn list with an assistant reply', () => {
    const long = Array.from({ length: 21 }, (_, i) => message(String(i), i % 2 ? 'assistant' : 'user', 'y'.repeat(4000)));
    const truncated = [message('a', 'assistant', 'cut off here'), message('b', 'user', 'next'), message('c', 'assistant', 'ok'), message('d', 'user', 'now')];
    for (const history of [long, long.slice(0, 20).concat(message('z', 'user', 'end')), truncated]) {
      const turns = compose(history).messages.filter((m) => m.role !== 'system');
      expect(turns[0].role).toBe('user');
      expect(turns.at(-1)).toMatchObject({ role: 'user', content: history.at(-1)!.content });
    }
  });
});

describe('API input handling', () => {
  let db: D1Database;
  let app: ReturnType<typeof createApp>;
  const call = (path: string, init?: RequestInit) => app.fetch(new Request(`http://localhost${path}`, init));
  const send = (method: string, path: string, body: unknown) => call(path, { method, headers: { 'Content-Type': 'application/json' }, body: typeof body === 'string' ? body : JSON.stringify(body) });
  const upserts: any[] = [];
  const agentEnv = {
    ESPERA_AGENTD_TOKEN: 'a'.repeat(40), ESPERA_PUBLIC_API_ORIGIN: 'https://api.example.com', ESPERA_EMBEDDING_MODEL: 'e',
    AI: { run: async (_: string, input: any) => ({ data: input.text.map(() => [1]) }) },
    VECTORIZE: { upsert: async (rows: any[]) => { upserts.push(...rows); }, deleteByIds: async () => undefined, query: async () => ({ matches: [] }) },
  } as any;
  beforeEach(async () => {
    upserts.length = 0;
    db = await createTestDatabase();
    app = createApp(db, undefined, { mode: 'disabled', agentEnv });
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
  });
  afterEach(() => { vi.restoreAllMocks(); });

  it.each([['POST', '/api/memories'], ['POST', '/api/memories/x/edit-and-approve'], ['PUT', '/api/persona'], ['POST', '/api/providers/validate'], ['POST', '/api/providers/models'], ['POST', '/api/projects'], ['PUT', '/api/projects/x'], ['POST', '/api/providers/connections'], ['POST', '/api/rooms'], ['POST', '/api/chat']])(
    'answers 400 to a body that is not a JSON object: %s %s', async (method, path) => {
      for (const body of ['{', 'null', '[]']) expect((await send(method, path, body)).status).toBe(400);
    });

  it('still accepts an empty body where none is needed', async () => {
    expect(await (await call('/api/memories/missing/approve', { method: 'POST' })).text()).not.toContain('invalid_json_body');
  });

  it('answers 400 to an unknown provider', async () => {
    expect((await send('POST', '/api/providers/models', { providerId: 'nope', credential })).status).toBe(400);
    expect((await send('POST', '/api/providers/validate', { providerId: 'nope', credential })).status).toBe(400);
  });

  it('treats a malformed session cookie as no session', async () => {
    const required = createApp(db, undefined, { mode: 'required' });
    const res = await required.fetch(new Request('http://localhost/api/projects', { headers: { Cookie: 'espera_session=%' } }));
    expect(res.status).toBe(401);
  });

  it('rejects a room in a project the user does not own', async () => {
    await new UserRepository(db).ensureUser('other', 'Other');
    const foreign = await new ProjectRepository(db).create('other', 'Private', '');
    expect((await send('POST', '/api/rooms', { mode: 'direct', participants: ['claude'], projectId: foreign.id })).status).toBe(404);
  });

  it('does not read a negative limit as "everything"', async () => {
    const { room } = await (await send('POST', '/api/rooms', { mode: 'direct', participants: ['claude'] })).json() as any;
    for (let i = 0; i < 205; i++) await db.prepare(`INSERT INTO messages (id, conversation_id, role, content) VALUES (?, ?, 'user', 'x')`).bind(`m${i}`, room.id).run();
    expect(((await (await call(`/api/rooms/${room.id}?limit=-1`)).json()) as any).messages).toHaveLength(200);
  });

  it('quotes the e-mail in the install command', async () => {
    await new UserRepository(db).ensureUser('owner', 'E');
    await db.prepare(`UPDATE users SET email = ? WHERE id = 'owner'`).bind("a$(id)'b@example.com").run();
    const owner = new Hono();
    owner.use('*', async (c, next) => { (c as any).set('userId', 'owner'); await next(); });
    owner.route('/', createAgentRoutes(db, { ...agentEnv, ownerUserId: 'owner' }));
    const { command } = await (await owner.fetch(new Request('http://localhost/install'))).json() as any;
    expect(command).toContain(`ESPERA_ALERT_EMAIL='a$(id)'\\''b@example.com' bash`);
  });

  it('indexes restored memories and tolerates a broken confidence', async () => {
    const row = (id: string, status: string) => ({ id, type: 'fact', canonical_text: id, status, confidence: 'high' });
    const res = await send('POST', '/api/backup/import', { format: 'espera-backup', memories: [row('on', 'active'), row('off', 'retracted')] });
    expect(await res.json()).toMatchObject({ memories: 2 });
    expect(upserts.map((u) => u.id)).toEqual(['on']);
    expect((await db.prepare(`SELECT confidence FROM memories WHERE id = 'on'`).first<any>())?.confidence).toBe(1);
  });
});

describe('chat turns', () => {
  const body = { content: 'hello', providerId: 'openai', modelId: 'm' };
  const post = (app: ReturnType<typeof createApp>, stream: boolean) => app.fetch(new Request('http://localhost/api/chat', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Espera-Credential': JSON.stringify(credential) }, body: JSON.stringify({ ...body, stream }) }));
  const roles = async (db: D1Database) => ((await db.prepare('SELECT role FROM messages ORDER BY role').all<any>()).results || []).map((r) => r.role);
  beforeEach(() => { vi.spyOn(console, 'error').mockImplementation(() => undefined); });
  afterEach(() => { vi.restoreAllMocks(); });

  it('keeps a finished answer when memory extraction fails', async () => {
    vi.spyOn(MemoryLifecycleCoordinator.prototype, 'processTurn').mockRejectedValue(new Error('boom'));
    for (const stream of [false, true]) {
      const db = await createTestDatabase();
      vi.stubGlobal('fetch', vi.fn(async () => (stream ? new Response('data: {"choices":[{"delta":{"content":"ok"}}]}\n\n') : Response.json({ choices: [{ message: { content: 'ok' } }] }))));
      const res = await post(createApp(db, undefined, { mode: 'disabled' }), stream);
      const text = await res.text();
      expect(res.status).toBe(200);
      expect(text).not.toContain('"error"');
      expect(await roles(db)).toEqual(['assistant', 'user']);
    }
  });

  it('does not save an empty answer', async () => {
    for (const stream of [false, true]) {
      const db = await createTestDatabase();
      vi.stubGlobal('fetch', vi.fn(async () => (stream ? new Response('data: [DONE]\n\n') : Response.json({ choices: [{ message: { content: '' } }] }))));
      expect(await (await post(createApp(db, undefined, { mode: 'disabled' }), stream)).text()).toContain('invalid_response');
      expect(await roles(db)).toEqual([]);
    }
  });

  it('reports a rejected key as 422, not 500', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('', { status: 401 })));
    expect((await post(createApp(await createTestDatabase(), undefined, { mode: 'disabled' }), false)).status).toBe(422);
  });
});

it('stores a fact once when one reply yields it twice', async () => {
  const db = await createTestDatabase();
  await new UserRepository(db).ensureUser('u', 'U');
  const conversations = new ConversationRepository(db);
  const conversation = await conversations.createConversation('u', 'c');
  const message = await conversations.addMessage({ conversationId: conversation.id, role: 'assistant', content: 'x' });
  const candidate = { type: 'preference', subject: 'user', predicate: 'likes', valueJson: '"tea"', canonicalText: 'User likes green tea', sourceKind: 'inferred_from_conversation', confidence: 0.9, importance: 3, sensitivity: 'low', snippet: 'tea' } as unknown as MemoryCandidate;
  const coordinator = new MemoryLifecycleCoordinator(new MemoryRepository(db), { extract: async () => [candidate, { ...candidate }] } as any, new MemoryDeduplicator());
  const created = await coordinator.processTurn({ userId: 'u', messageId: message.id, userMessage: '', assistantMessage: '', provider: {} as any });
  expect(created).toHaveLength(1);
});
