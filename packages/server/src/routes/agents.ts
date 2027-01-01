import { Hono, type Context } from 'hono';
import {
  AGENT_KEYS,
  AgentKeySchema,
  AgentProfileUpdateSchema,
  ChatSettingsSchema,
  CreateRoomSchema,
  DEFAULT_AGENT_PROVIDER,
  MemoryScopeSchema,
  RoomSettingsPatchSchema,
  RoomTurnSchema,
  WorkCreateSchema,
  WorkPermissionSchema,
  WorkSendSchema,
  parseMentions,
  type AgentKey,
  type Memory,
  type RoomSettings,
  type RoomTurnInput,
} from '@espera/shared';
import type { D1Database } from '../db/d1-interface.js';
import { requestUserId, type AuthMode } from '../auth/service.js';
import { UserRepository } from '../db/repositories/user.repo.js';
import { AgentProfileRepository, AgentRunRepository, SettingsRepository } from '../agents/profiles.js';
import { RoomRepository, normalizeSettings } from '../agents/rooms.js';
import { indexMemories, type AiEnv } from '../agents/ai.js';
import type { TurnPlan } from '../agents/link-do.js';

/** The subset of the Durable Object namespace binding these routes use. */
export interface AgentLinkNamespace {
  idFromName(name: string): unknown;
  get(id: unknown): { fetch(input: Request | string, init?: RequestInit): Promise<Response> };
}

export interface AgentRoutesEnv extends AiEnv {
  AGENT_LINK?: AgentLinkNamespace;
  /** `user_github_<id>`: only this account may drive the agent server. */
  ownerUserId?: string;
  authMode?: AuthMode;
  ESPERA_AGENTD_TOKEN?: string;
  ESPERA_PUBLIC_API_ORIGIN?: string;
}

const DO_ORIGIN = 'https://agent-link.internal';
/** Paseo modes that skip permission prompts (claude bypassPermissions, codex full-access, …). */
export const UNSAFE_WORK_MODES = /bypass|full[-_]?access|yolo|dangerous/i;

export function agentLink(env: AgentRoutesEnv) {
  if (!env.AGENT_LINK) return null;
  return env.AGENT_LINK.get(env.AGENT_LINK.idFromName('main'));
}

function mergeOverrides(room: RoomSettings['models'], turn: NonNullable<RoomTurnInput['overrides']>): TurnPlan['overrides'] {
  const out: TurnPlan['overrides'] = {};
  for (const key of AGENT_KEYS) {
    const merged = { ...(room[key] ?? {}), ...Object.fromEntries(Object.entries(turn[key] ?? {}).filter(([, v]) => v !== undefined)) };
    if (merged.model || merged.effort) out[key] = { model: merged.model ?? null, effort: merged.effort ?? null };
  }
  return out;
}

async function doJson(env: AgentRoutesEnv, path: string, init?: RequestInit): Promise<{ status: number; body: any }> {
  const stub = agentLink(env);
  if (!stub) return { status: 503, body: { error: 'agent_link_not_configured' } };
  const response = await stub.fetch(`${DO_ORIGIN}${path}`, init);
  const body = await response.json().catch(() => ({}));
  return { status: response.status, body };
}

/** Erases what the agent link stores about a user who is deleting their account. */
export async function forgetAgentUser(env: AgentRoutesEnv, userId: string): Promise<void> {
  if (!env.AGENT_LINK) return;
  const { status } = await doJson(env, '/forget', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ userId }) });
  if (status !== 200) throw new Error('agent_link_forget_failed');
}

export async function linkRpc(env: AgentRoutesEnv, method: string, params: unknown = {}, timeoutMs = 30_000): Promise<{ status: number; body: any }> {
  const res = await doJson(env, '/rpc', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ method, params, timeoutMs }) });
  if (res.body?.ok === false) {
    const offline = res.body.error === 'agent_server_offline';
    return { status: offline ? 503 : 502, body: { error: res.body.error, message: offline ? '에이전트 서버(EC2)가 연결되어 있지 않습니다.' : res.body.error } };
  }
  return res.status === 200 ? { status: 200, body: res.body.result } : res;
}

function proxyStream(env: AgentRoutesEnv, path: string, request: Request): Promise<Response> | Response {
  const stub = agentLink(env);
  if (!stub) return Response.json({ error: 'agent_link_not_configured' }, { status: 503 });
  return stub.fetch(new Request(`${DO_ORIGIN}${path}`, { signal: request.signal }));
}

function ownerGuard(env: AgentRoutesEnv) {
  return async (c: Context, next: () => Promise<void>) => {
    if (env.ownerUserId ? requestUserId(c) !== env.ownerUserId : env.authMode === 'required') {
      return c.json({ error: 'owner_only' }, 403);
    }
    await next();
  };
}

const send = (c: Context, res: { status: number; body: any }) => c.json(res.body, res.status as any);

// ---------------------------------------------------------------- /api/agents
export function createAgentRoutes(db: D1Database, env: AgentRoutesEnv) {
  const router = new Hono();
  const profiles = new AgentProfileRepository(db);
  const settings = new SettingsRepository(db);
  const runs = new AgentRunRepository(db);
  const users = new UserRepository(db);
  router.use('*', ownerGuard(env));

  router.get('/', async (c) => {
    const userId = requestUserId(c);
    await users.ensureUser(userId, 'Espera User');
    await profiles.ensureDefaults(userId);
    const [list, status, usage] = await Promise.all([profiles.list(userId), doJson(env, '/status').catch(() => ({ status: 503, body: null })), runs.usage(userId)]);
    return c.json({ agents: list, server: status.status === 200 ? status.body : { connected: false }, usage });
  });

  router.get('/settings', async (c) => c.json({ settings: await settings.getChat(requestUserId(c)) }));
  router.put('/settings', async (c) => {
    const parsed = ChatSettingsSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: 'Validation failed', details: parsed.error.flatten() }, 400);
    return c.json({ settings: await settings.putChat(requestUserId(c), parsed.data) });
  });

  /**
   * One-line AWS CloudShell command that provisions the agent server. It
   * contains the agentd token, so only the owner can read it.
   */
  router.get('/install', async (c) => {
    if (!env.ownerUserId) return c.json({ error: 'owner_not_configured', message: 'ESPERA_OWNER_GITHUB_ID가 설정되어야 설치 명령을 볼 수 있습니다.' }, 403);
    const origin = env.ESPERA_PUBLIC_API_ORIGIN;
    const token = env.ESPERA_AGENTD_TOKEN;
    if (!origin || !token) return c.json({ error: 'agentd_not_configured' }, 503);
    const user = await db.prepare('SELECT email FROM users WHERE id = ?').bind(requestUserId(c)).first<{ email: string | null }>();
    const email = user?.email ?? 'you@example.com';
    const region = 'ap-southeast-2';
    const command = `curl -fsSL -H "Authorization: Bearer ${token}" ${origin}/agentd/provision.sh | ESPERA_REGION=${region} ESPERA_AGENTD_TOKEN=${token} ESPERA_API_ORIGIN=${origin} ESPERA_ALERT_EMAIL=${shellQuote(email)} bash`;
    return c.json({ command, region, apiOrigin: origin });
  });

  router.get('/usage', async (c) => c.json({ usage: await runs.usage(requestUserId(c)) }));
  router.get('/server', async (c) => send(c, await doJson(env, '/status')));
  router.post('/refresh', async (c) => send(c, await linkRpc(env, 'providers.refresh', {}, 120_000)));

  router.patch('/:key', async (c) => {
    const key = AgentKeySchema.safeParse(c.req.param('key'));
    if (!key.success) return c.json({ error: 'unknown_agent' }, 404);
    const parsed = AgentProfileUpdateSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: 'Validation failed', details: parsed.error.flatten() }, 400);
    const userId = requestUserId(c);
    await users.ensureUser(userId, 'Espera User');
    await profiles.ensureDefaults(userId);
    return c.json({ agent: await profiles.update(userId, key.data, parsed.data) });
  });

  router.get('/:key/revisions', async (c) => {
    const key = AgentKeySchema.safeParse(c.req.param('key'));
    if (!key.success) return c.json({ error: 'unknown_agent' }, 404);
    return c.json({ revisions: await profiles.revisions(requestUserId(c), key.data) });
  });

  router.post('/:key/revisions/:version/restore', async (c) => {
    const key = AgentKeySchema.safeParse(c.req.param('key'));
    const version = Number(c.req.param('version'));
    if (!key.success || !Number.isInteger(version)) return c.json({ error: 'not_found' }, 404);
    const restored = await profiles.restore(requestUserId(c), key.data, version);
    return restored ? c.json({ agent: restored }) : c.json({ error: 'revision_not_found' }, 404);
  });

  return router;
}

// ----------------------------------------------------------------- /api/rooms
export function createRoomRoutes(db: D1Database, env: AgentRoutesEnv) {
  const router = new Hono();
  const rooms = new RoomRepository(db);
  const profiles = new AgentProfileRepository(db);
  const settings = new SettingsRepository(db);
  const users = new UserRepository(db);
  const ownsProject = async (projectId: string, userId: string) =>
    Boolean(await db.prepare(`SELECT id FROM projects WHERE id = ? AND user_id = ?`).bind(projectId, userId).first());
  router.use('*', ownerGuard(env));

  router.get('/', async (c) => {
    const res = await db.prepare(`SELECT id, title, mode, participants_json as participantsJson, project_id as projectId, created_at as createdAt, updated_at as updatedAt
      FROM conversations WHERE user_id = ? AND mode != 'byok' ORDER BY updated_at DESC LIMIT 200`).bind(requestUserId(c)).all<any>();
    const list = (res.results || []).map((r) => ({ ...r, participants: safeParse(r.participantsJson), participantsJson: undefined }));
    return c.json({ rooms: list });
  });

  router.post('/', async (c) => {
    const parsed = CreateRoomSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: 'Validation failed', details: parsed.error.flatten() }, 400);
    const userId = requestUserId(c);
    await users.ensureUser(userId, 'Espera User');
    await profiles.ensureDefaults(userId);
    if (parsed.data.projectId && !(await ownsProject(parsed.data.projectId, userId))) return c.json({ error: 'project_not_found' }, 404);
    return c.json({ room: await rooms.create(userId, parsed.data) }, 201);
  });

  router.get('/:id', async (c) => {
    const userId = requestUserId(c);
    const room = await rooms.get(c.req.param('id'), userId);
    if (!room) return c.json({ error: 'room_not_found' }, 404);
    const [messages, state] = await Promise.all([
      rooms.messages(room.id, pageLimit(c.req.query('limit'), 200, 500)),
      doJson(env, `/rooms/${encodeURIComponent(room.id)}/state`).catch(() => ({ status: 503, body: null })),
    ]);
    return c.json({ room, messages, state: state.status === 200 ? state.body : null });
  });

  router.patch('/:id', async (c) => {
    const userId = requestUserId(c);
    const room = await rooms.get(c.req.param('id'), userId);
    if (!room) return c.json({ error: 'room_not_found' }, 404);
    const body = await c.req.json().catch(() => ({})) as { participants?: unknown; title?: unknown; settings?: unknown; projectId?: unknown };
    if (body.settings !== undefined) {
      const patch = RoomSettingsPatchSchema.safeParse(body.settings);
      if (!patch.success) return c.json({ error: 'Validation failed', details: patch.error.flatten() }, 400);
      const models = { ...room.settings.models };
      for (const [key, choice] of Object.entries(patch.data.models ?? {})) {
        if (choice === null) delete models[key as AgentKey];
        else models[key as AgentKey] = choice;
      }
      const conductor = patch.data.conductor ?? room.settings.conductor;
      if (room.mode === 'orchestrate' && conductor && !room.participants.includes(conductor)) return c.json({ error: 'conductor_not_participant' }, 400);
      await rooms.setSettings(room.id, userId, normalizeSettings(room.mode, room.participants, { ...room.settings, ...patch.data, models, conductor }));
    }
    if (body.projectId !== undefined) {
      if (body.projectId !== null && typeof body.projectId !== 'string') return c.json({ error: 'Validation failed' }, 400);
      if (typeof body.projectId === 'string') {
        if (!(await ownsProject(body.projectId, userId))) return c.json({ error: 'project_not_found' }, 404);
      }
      await rooms.setProject(room.id, userId, body.projectId as string | null);
    }
    if (body.participants !== undefined) {
      const parsed = CreateRoomSchema.safeParse({ mode: room.mode, participants: body.participants });
      if (room.mode === 'direct' && (!parsed.success || parsed.data.participants[0] !== room.participants[0])) {
        return c.json({ error: 'direct_participants_immutable' }, 400);
      }
      if (!parsed.success) return c.json({ error: 'Validation failed', details: parsed.error.flatten() }, 400);
      if (room.mode === 'orchestrate' && room.settings.conductor && !parsed.data.participants.includes(room.settings.conductor)) {
        return c.json({ error: 'conductor_not_participant', message: '지휘자는 참여자에서 뺄 수 없습니다. 먼저 지휘자를 바꾸세요.' }, 400);
      }
      if (room.mode !== 'direct') await rooms.setParticipants(room.id, userId, parsed.data.participants);
    }
    if (typeof body.title === 'string' && body.title.trim()) {
      await db.prepare(`UPDATE conversations SET title = ?, updated_at = datetime('now') WHERE id = ? AND user_id = ?`).bind(body.title.trim().slice(0, 200), room.id, userId).run();
    }
    return c.json({ room: await rooms.get(room.id, userId) });
  });

  router.post('/:id/turns', async (c) => {
    const userId = requestUserId(c);
    const room = await rooms.get(c.req.param('id'), userId);
    if (!room) return c.json({ error: 'room_not_found' }, 404);
    const parsed = RoomTurnSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: 'Validation failed', details: parsed.error.flatten() }, 400);
    const input = parsed.data;
    const mentions = input.mentions.length ? input.mentions : parseMentions(input.content);

    let participants = room.participants;
    let targets: AgentKey[];
    if (room.mode === 'direct') {
      targets = [...participants];
    } else if (room.mode === 'group') {
      const added = mentions.filter((m) => !participants.includes(m));
      if (added.length) { participants = [...participants, ...added]; await rooms.setParticipants(room.id, userId, participants); }
      targets = mentions.length ? mentions : [...participants];
    } else if (room.mode === 'orchestrate') {
      // The conductor always takes the user's message; it decides whom to involve.
      if (participants.length < 2) return c.json({ error: 'orchestrate_needs_two', message: '지휘 모드에는 지휘자 외에 AI가 하나 이상 필요합니다.' }, 400);
      targets = [room.settings.conductor ?? participants[0]];
    } else {
      if (participants.length < 2) return c.json({ error: 'debate_needs_two', message: '토론에는 AI가 둘 이상 필요합니다.' }, 400);
      // AI-to-AI talk only runs because the user started this debate turn; the first mention speaks first.
      targets = mentions.filter((m) => participants.includes(m)).slice(0, 1);
    }

    const chat = await settings.getChat(userId);
    const userMessage = await rooms.addUser(room.id, input.content);
    const plan: TurnPlan = {
      userId,
      conversationId: room.id,
      mode: room.mode,
      participants,
      targets,
      replyStyle: input.replyStyle,
      maxTurns: room.mode === 'debate' ? (input.maxTurns ?? chat.defaultMaxTurns) : targets.length,
      timeoutMs: chat.runTimeoutSec * 1000,
      // Room picks, then this message's picks.
      overrides: mergeOverrides(room.settings.models, input.overrides ?? {}),
      orchestration: room.mode === 'orchestrate'
        ? { conductor: targets[0], maxRounds: room.settings.maxRounds, allowWork: room.settings.allowWork }
        : undefined,
      memoryExtraction: chat.memoryExtraction,
      userMessageId: userMessage.id,
    };
    const res = await doJson(env, `/rooms/${encodeURIComponent(room.id)}/turn`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(plan) });
    if (res.status !== 200) {
      // Nothing ran: do not leave an unanswered user message behind.
      await db.prepare(`DELETE FROM messages WHERE id = ?`).bind(userMessage.id).run();
      return send(c, res);
    }
    return c.json({ ok: true, userMessage, maxTurns: res.body.maxTurns, targets }, 202);
  });

  router.get('/:id/stream', async (c) => {
    const room = await rooms.get(c.req.param('id'), requestUserId(c));
    if (!room) return c.json({ error: 'room_not_found' }, 404);
    return proxyStream(env, `/rooms/${encodeURIComponent(room.id)}/stream`, c.req.raw);
  });

  router.post('/:id/stop', async (c) => {
    const room = await rooms.get(c.req.param('id'), requestUserId(c));
    if (!room) return c.json({ error: 'room_not_found' }, 404);
    return send(c, await doJson(env, `/rooms/${encodeURIComponent(room.id)}/stop`, { method: 'POST' }));
  });

  return router;
}

// ------------------------------------------------------------------ /api/work
export function createWorkRoutes(db: D1Database, env: AgentRoutesEnv) {
  const router = new Hono();
  const profiles = new AgentProfileRepository(db);
  const users = new UserRepository(db);
  router.use('*', ownerGuard(env));

  router.get('/providers', async (c) => send(c, await linkRpc(env, 'work.providers', {}, 60_000)));
  router.get('/stream', (c) => proxyStream(env, '/work/stream', c.req.raw));
  router.post('/pair', async (c) => send(c, await linkRpc(env, 'paseo.pair', {}, 45_000)));

  router.get('/', async (c) => {
    const [live, tasks] = await Promise.all([
      linkRpc(env, 'work.list'),
      db.prepare(`SELECT id, agent_key as agentKey, title, cwd, prompt, last_status as lastStatus, created_at as createdAt, updated_at as updatedAt FROM work_tasks WHERE user_id = ? ORDER BY created_at DESC LIMIT 200`).bind(requestUserId(c)).all<any>(),
    ]);
    return c.json({ agents: live.status === 200 ? live.body.agents : [], serverError: live.status === 200 ? null : live.body, tasks: tasks.results || [] });
  });

  router.post('/', async (c) => {
    const parsed = WorkCreateSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: 'Validation failed', details: parsed.error.flatten() }, 400);
    // Risky actions must wait for the user's approval: never start an agent in a mode that skips it.
    if (parsed.data.modeId && UNSAFE_WORK_MODES.test(parsed.data.modeId)) {
      return c.json({ error: 'unsafe_mode', message: '승인 없이 모든 동작을 허용하는 모드는 Espera에서 시작할 수 없습니다.' }, 400);
    }
    const userId = requestUserId(c);
    await users.ensureUser(userId, 'Espera User');
    await profiles.ensureDefaults(userId);
    const profile = await profiles.get(userId, parsed.data.agentKey);
    const provider = profile.provider ?? DEFAULT_AGENT_PROVIDER[parsed.data.agentKey];
    // Work runs as the Paseo user, whose sign-in is separate from the chat user's.
    const status = await doJson(env, '/status').catch(() => null);
    const workAuth = (status?.body?.hello?.providers as any[] | undefined)?.find((p) => p.provider === provider)?.workAuth;
    if (workAuth?.authenticated === false) {
      const cli = provider === 'antigravity' ? 'agy' : provider;
      return c.json({ error: 'work_auth_required', message: `작업용 ${cli} 로그인이 필요합니다. 서버에서 sudo espera-login ${cli}${cli === 'claude' ? '' : ' work'} 를 실행하세요.` }, 409);
    }
    const params = {
      ...parsed.data,
      provider,
      model: parsed.data.model ?? profile.workModel,
      effort: parsed.data.effort ?? profile.workEffort,
    };
    const res = await linkRpc(env, 'work.create', params, 120_000);
    if (res.status !== 200) return send(c, res);
    await db.prepare(`INSERT INTO work_tasks (id, user_id, agent_key, title, cwd, prompt, last_status) VALUES (?, ?, ?, ?, ?, ?, 'created')`)
      .bind(String(res.body.agentId), userId, parsed.data.agentKey, parsed.data.title ?? parsed.data.prompt.slice(0, 60), parsed.data.cwd, parsed.data.prompt).run();
    return c.json({ agentId: res.body.agentId }, 201);
  });

  router.get('/:id', async (c) => send(c, await linkRpc(env, 'work.get', { agentId: c.req.param('id'), limit: pageLimit(c.req.query('limit'), 120, 500) })));

  router.post('/:id/send', async (c) => {
    const parsed = WorkSendSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: 'Validation failed' }, 400);
    return send(c, await linkRpc(env, 'work.send', { agentId: c.req.param('id'), text: parsed.data.text }));
  });

  router.post('/:id/permission', async (c) => {
    const parsed = WorkPermissionSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: 'Validation failed' }, 400);
    return send(c, await linkRpc(env, 'work.permission', { agentId: c.req.param('id'), ...parsed.data }));
  });

  router.post('/:id/stop', async (c) => send(c, await linkRpc(env, 'work.stop', { agentId: c.req.param('id') }, 45_000)));

  router.post('/:id/archive', async (c) => {
    const res = await linkRpc(env, 'work.archive', { agentId: c.req.param('id') });
    if (res.status === 200) await db.prepare(`UPDATE work_tasks SET last_status = 'archived', updated_at = datetime('now') WHERE id = ? AND user_id = ?`).bind(c.req.param('id'), requestUserId(c)).run();
    return send(c, res);
  });

  return router;
}

// ---------------------------------------------------------------- /api/backup
const BACKUP_FORMAT = 'espera-backup';
const MEMORY_TYPES = ['fact', 'preference', 'constraint', 'goal', 'project', 'relationship'];
const MEMORY_STATUSES = ['pending', 'active', 'superseded', 'retracted', 'rejected', 'expired', 'deleted'];
const MEMORY_SOURCES = ['explicit_user_statement', 'user_confirmed', 'inferred_from_conversation', 'imported', 'system_generated'];

export function createBackupRoutes(db: D1Database, env: AgentRoutesEnv) {
  const router = new Hono();
  const profiles = new AgentProfileRepository(db);
  const settings = new SettingsRepository(db);
  const users = new UserRepository(db);
  router.use('*', ownerGuard(env));

  router.get('/export', async (c) => {
    const userId = requestUserId(c);
    const all = async (sql: string) => (await db.prepare(sql).bind(userId).all<any>()).results || [];
    const body = {
      format: BACKUP_FORMAT,
      version: 2,
      exportedAt: new Date().toISOString(),
      agents: await profiles.list(userId),
      agentRevisions: await all(`SELECT agent_key as agentKey, version, snapshot_json as snapshotJson, change_reason as changeReason, created_at as createdAt FROM agent_profile_revisions WHERE user_id = ?`),
      chatSettings: await settings.getChat(userId),
      personas: await all(`SELECT * FROM personas WHERE user_id = ?`),
      projects: await all(`SELECT * FROM projects WHERE user_id = ?`),
      memories: await all(`SELECT * FROM memories WHERE user_id = ?`),
      conversations: await all(`SELECT * FROM conversations WHERE user_id = ?`),
      messages: await all(`SELECT m.* FROM messages m JOIN conversations c ON c.id = m.conversation_id WHERE c.user_id = ?`),
    };
    c.header('Content-Disposition', `attachment; filename="espera-backup-${body.exportedAt.slice(0, 10)}.json"`);
    return c.json(body);
  });

  /**
   * Restores personas of the three AIs, chat settings and memories. Existing
   * rows are never overwritten (memories are inserted only when their id is new).
   */
  router.post('/import', async (c) => {
    const userId = requestUserId(c);
    const body = await c.req.json().catch(() => null) as any;
    if (!body || body.format !== BACKUP_FORMAT) return c.json({ error: 'not_an_espera_backup' }, 400);
    const memoryRows = [];
    for (const m of Array.isArray(body.memories) ? body.memories.slice(0, 5000) : []) {
      if (typeof m?.id !== 'string' || typeof m?.canonical_text !== 'string') continue;
      const scope = MemoryScopeSchema.default('shared').safeParse(m.scope);
      if (!scope.success) return c.json({ error: 'invalid_memory_scope' }, 400);
      if (MEMORY_TYPES.includes(m.type)) memoryRows.push({ m, scope: scope.data });
    }
    await users.ensureUser(userId, 'Espera User');
    await profiles.ensureDefaults(userId);
    let agents = 0;
    let memories = 0;
    const restored: Array<Pick<Memory, 'id' | 'canonicalText' | 'scope' | 'userId'>> = [];
    for (const agent of Array.isArray(body.agents) ? body.agents : []) {
      const key = AgentKeySchema.safeParse(agent?.agentKey);
      const patch = AgentProfileUpdateSchema.safeParse({
        displayName: agent?.displayName, instructions: agent?.instructions, toneAndManner: agent?.toneAndManner, principles: agent?.principles,
        chatModel: agent?.chatModel ?? null, chatEffort: agent?.chatEffort ?? null, workModel: agent?.workModel ?? null, workEffort: agent?.workEffort ?? null,
        dailyCallLimit: agent?.dailyCallLimit, enabled: agent?.enabled, changeReason: 'Restored from backup',
      });
      if (key.success && patch.success) { await profiles.update(userId, key.data, patch.data); agents++; }
    }
    const chat = ChatSettingsSchema.safeParse(body.chatSettings);
    if (chat.success) await settings.putChat(userId, chat.data);
    for (const { m, scope } of memoryRows) {
      const pick = (v: unknown, allowed: string[], fallback: string) => (typeof v === 'string' && allowed.includes(v) ? v : fallback);
      const res = await db.prepare(`INSERT OR IGNORE INTO memories (id, user_id, project_id, type, subject, predicate, value_json, canonical_text, confidence, importance, sensitivity, status, source_kind, scope, created_at, updated_at)
        VALUES (?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, COALESCE(?, datetime('now')), datetime('now'))`)
        .bind(m.id, userId, m.type, String(m.subject ?? 'user'), String(m.predicate ?? 'note'), String(m.value_json ?? m.canonical_text), m.canonical_text,
          restoredConfidence(m.confidence), Math.min(5, Math.max(1, Math.round(Number(m.importance) || 3))), pick(m.sensitivity, ['low', 'medium', 'high'], 'medium'),
          pick(m.status, MEMORY_STATUSES, 'pending'), pick(m.source_kind, MEMORY_SOURCES, 'imported'),
          scope, m.created_at ?? null).run();
      if ((res as any)?.meta?.changes) {
        memories++;
        if (m.status === 'active') restored.push({ id: m.id, canonicalText: m.canonical_text, scope, userId });
      }
    }
    // Without this, restored memories never match by meaning, only by keyword.
    await indexMemories(env, restored);
    return c.json({ ok: true, agents, memories });
  });

  return router;
}

/** `?limit=`: SQLite reads a negative LIMIT as "no limit", so clamp both ends. */
function pageLimit(value: string | undefined, fallback: number, max: number): number {
  const limit = Math.trunc(Number(value));
  return limit >= 1 ? Math.min(limit, max) : fallback;
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function restoredConfidence(value: unknown): number {
  const confidence = Number(value ?? 1);
  return Number.isFinite(confidence) ? Math.min(1, Math.max(0, confidence)) : 1;
}

function safeParse(json: string): AgentKey[] {
  try { return (JSON.parse(json) as string[]).filter((k): k is AgentKey => (AGENT_KEYS as readonly string[]).includes(k)); } catch { return []; }
}
