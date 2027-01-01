import { DurableObject } from 'cloudflare:workers';
import {
  AgentdToServerSchema,
  lowestEffort,
  defaultModel,
  scopesVisibleTo,
  agentScope,
  type AgentKey,
  type AgentProfile,
  type ProviderStatus,
  type ReplyStyle,
  type RoomMode,
  type RoomStreamEvent,
} from '@espera/shared';
import type { D1Database } from '../db/d1-interface.js';
import { AgentProfileRepository, AgentRunRepository, SettingsRepository } from './profiles.js';
import { RoomRepository } from './rooms.js';
import { composeAgentTurn, debateSpeaker } from './context.js';
import { PersonaRepository } from '../db/repositories/persona.repo.js';
import { MemoryRepository } from '../db/repositories/memory.repo.js';
import { ProjectRepository } from '../db/repositories/project.repo.js';
import { MemoryLifecycleCoordinator } from '../memory/lifecycle.js';
import { MemoryExtractor } from '../memory/extractor.js';
import { MemoryDeduplicator } from '../memory/deduplicator.js';
import { semanticScores, workersAiProvider, type AiEnv } from './ai.js';
import { mintMcpToken } from './tokens.js';
import {
  WORK_CREATE_MS, WORK_DELEGATION_TIMEOUT_MS, WORK_POLL_MS, lastAssistantText, orchestrationSection, parseDelegations, workCwd, workPrompt, workSettled,
  type Delegation, type OrchestrationState, type OrchestrationWork, type PendingWorkStop, type WorkInfo,
} from './orchestrate.js';

export interface LinkEnv extends AiEnv {
  DB: D1Database;
  ESPERA_MCP_SECRET?: string;
  ESPERA_PUBLIC_API_ORIGIN?: string;
  ESPERA_OWNER_GITHUB_ID?: string;
}

export interface TurnPlan {
  userId: string;
  conversationId: string;
  mode: RoomMode;
  participants: AgentKey[];
  targets: AgentKey[];
  replyStyle: ReplyStyle;
  maxTurns: number;
  timeoutMs: number;
  overrides: Partial<Record<AgentKey, { model?: string | null; effort?: string | null }>>;
  memoryExtraction: boolean;
  userMessageId: string;
  /** Orchestrate rooms only. */
  orchestration?: { conductor: AgentKey; maxRounds: number; allowWork: boolean };
}

interface RoomRow { conv_id: string; user_id: string; status: string; turns_done: number; max_turns: number; plan_json: string; queue_json: string }
interface RunRow { run_id: string; conv_id: string; user_id: string; message_id: string; agent_key: string; deadline: number }

const enc = new TextEncoder();
const NAMES: Record<AgentKey, string> = { claude: 'Claude', gpt: 'GPT', gemini: 'Gemini' };
export const LINK_PING = '{"type":"link.ping"}';
export const LINK_PONG = '{"type":"link.pong"}';

/**
 * One Durable Object (name "main") is the control plane for the personal
 * deployment. It holds the single outbound WebSocket from agentd (hibernatable),
 * runs the room state machine (persisted in DO SQLite, so it survives eviction),
 * streams events to browsers over SSE and forwards work-mode RPCs.
 */
export class AgentLink extends DurableObject<LinkEnv> {
  private sql: SqlStorage;
  private roomSubscribers = new Map<string, Set<WritableStreamDefaultWriter<Uint8Array>>>();
  private workSubscribers = new Set<WritableStreamDefaultWriter<Uint8Array>>();
  private partial = new Map<string, { convId: string; agentKey: string; text: string }>();
  private launchingRooms = new Map<string, { count: number }>();
  private stoppingWork = new Set<string>();
  private sendingWork = new Map<string, number>();
  private completingRuns = new Set<string>();
  private socketGeneration: number;
  private pendingRpc = new Map<string, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout>; socketGeneration: number }>();
  private keepalive: ReturnType<typeof setInterval> | null = null;

  constructor(ctx: DurableObjectState, env: LinkEnv) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS rooms (conv_id TEXT PRIMARY KEY, user_id TEXT NOT NULL, status TEXT NOT NULL, turns_done INTEGER NOT NULL,
      max_turns INTEGER NOT NULL, plan_json TEXT NOT NULL, queue_json TEXT NOT NULL, updated_at INTEGER NOT NULL)`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS runs (run_id TEXT PRIMARY KEY, conv_id TEXT NOT NULL, user_id TEXT NOT NULL, message_id TEXT NOT NULL,
      agent_key TEXT NOT NULL, deadline INTEGER NOT NULL)`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT NOT NULL)`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS seq (conv_id TEXT PRIMARY KEY, n INTEGER NOT NULL)`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS work_stops (message_id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, retry_at INTEGER NOT NULL, payload TEXT NOT NULL)`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS work_creates (
      message_id TEXT PRIMARY KEY, conv_id TEXT NOT NULL, agent_key TEXT NOT NULL, title TEXT NOT NULL,
      started_at INTEGER NOT NULL, retry_at INTEGER NOT NULL, misses INTEGER NOT NULL DEFAULT 0)`);
    this.socketGeneration = this.kvGet<number>('socketGeneration') ?? 0;
    // agentd's liveness pings are answered by the runtime without waking this object.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair(LINK_PING, LINK_PONG));
  }

  // ---------------------------------------------------------------- helpers
  private get db(): D1Database { return this.env.DB; }
  private kvGet<T>(key: string): T | null {
    const row = this.sql.exec('SELECT v FROM kv WHERE k = ?', key).toArray()[0] as { v: string } | undefined;
    return row ? JSON.parse(row.v) as T : null;
  }
  private kvSet(key: string, value: unknown): void {
    this.sql.exec('INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v', key, JSON.stringify(value));
  }
  private generationOf(ws: WebSocket): number {
    return ws.deserializeAttachment() ?? 0;
  }
  private agentdSocket(): WebSocket | null {
    return this.ctx.getWebSockets('agentd').find((ws) => ws.readyState === WebSocket.OPEN && this.generationOf(ws) === this.socketGeneration) ?? null;
  }
  private sendAgentd(message: Record<string, unknown>, ws = this.agentdSocket()): boolean {
    if (!ws) return false;
    try { ws.send(JSON.stringify(message)); return true; } catch { return false; }
  }
  private nextSeq(convId: string): number {
    const row = this.sql.exec('INSERT INTO seq (conv_id, n) VALUES (?, 1) ON CONFLICT(conv_id) DO UPDATE SET n = n + 1 RETURNING n', convId).toArray()[0] as { n: number };
    return row.n;
  }
  private emit(convId: string, event: Omit<RoomStreamEvent, 'seq'> & { seq?: number }): void {
    if (!this.room(convId)) return; // forgotten while a turn was still finishing
    const full = { ...event, seq: this.nextSeq(convId) };
    const subscribers = this.roomSubscribers.get(convId);
    if (!subscribers?.size) return;
    const chunk = enc.encode(`event: ${full.type}\ndata: ${JSON.stringify(full)}\n\n`);
    for (const writer of subscribers) writer.write(chunk).catch(() => subscribers.delete(writer));
  }
  private notice(convId: string, level: 'info' | 'warn' | 'error', text: string): void {
    this.emit(convId, { type: 'room.notice', level, text } as any);
  }
  private orch(convId: string): OrchestrationState | null { return this.kvGet<OrchestrationState>(`orch:${convId}`); }
  private setOrch(convId: string, state: OrchestrationState | null): void {
    if (state) this.kvSet(`orch:${convId}`, state);
    else this.sql.exec('DELETE FROM kv WHERE k = ?', `orch:${convId}`);
    const rooms = new Set(this.kvGet<string[]>('orchRooms') ?? []);
    if (state?.phase === 'delegates' && (state.creatingUntil || state.work.length)) rooms.add(convId); else rooms.delete(convId);
    this.kvSet('orchRooms', [...rooms]);
  }
  private room(convId: string): RoomRow | null {
    return (this.sql.exec('SELECT * FROM rooms WHERE conv_id = ?', convId).toArray()[0] as unknown as RoomRow) ?? null;
  }
  private activeRuns(convId: string): RunRow[] {
    return this.sql.exec('SELECT * FROM runs WHERE conv_id = ?', convId).toArray() as unknown as RunRow[];
  }
  private emitState(convId: string): void {
    const room = this.room(convId);
    const active = this.activeRuns(convId);
    this.emit(convId, {
      type: 'room.state',
      status: (room?.status ?? 'idle') as 'idle',
      turnsDone: room?.turns_done ?? 0,
      maxTurns: room?.max_turns ?? 0,
      pending: active.map((r) => r.agent_key as AgentKey),
      orchestration: this.orchSummary(convId, room),
    } as any);
  }
  private orchSummary(convId: string, room: RoomRow | null) {
    const state = this.orch(convId);
    if (!state || !room || room.status === 'idle') return null;
    const plan = JSON.parse(room.plan_json) as TurnPlan;
    return { phase: state.phase, round: Math.min(state.round, plan.orchestration?.maxRounds ?? state.round), maxRounds: plan.orchestration?.maxRounds ?? 0, waitingWork: state.work.filter((w) => !w.done).length };
  }
  private ensureKeepalive(): void {
    if (this.keepalive) return;
    this.keepalive = setInterval(() => {
      const ping = enc.encode(': keepalive\n\n');
      let any = false;
      for (const set of this.roomSubscribers.values()) for (const w of set) { any = true; w.write(ping).catch(() => set.delete(w)); }
      for (const w of this.workSubscribers) { any = true; w.write(ping).catch(() => this.workSubscribers.delete(w)); }
      if (!any && this.keepalive) { clearInterval(this.keepalive); this.keepalive = null; }
    }, 20_000);
  }

  // ------------------------------------------------------------------ fetch
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;

    if (path === '/link') {
      if (request.headers.get('Upgrade') !== 'websocket') return new Response('expected websocket', { status: 426 });
      const previous = this.ctx.getWebSockets('agentd');
      const pair = new WebSocketPair();
      this.ctx.acceptWebSocket(pair[1], ['agentd']);
      pair[1].serializeAttachment(++this.socketGeneration);
      this.kvSet('socketGeneration', this.socketGeneration);
      for (const old of previous) { try { old.close(4000, 'replaced by a newer agentd connection'); } catch { /* gone */ } }
      this.kvSet('connectedAt', Date.now());
      return new Response(null, { status: 101, webSocket: pair[0] });
    }

    if (path === '/status') {
      const connected = Boolean(this.agentdSocket());
      return Response.json({
        connected,
        connectedAt: this.kvGet<number>('connectedAt'),
        lastSeenAt: this.kvGet<number>('lastSeenAt'),
        hello: this.kvGet('hello'),
        metrics: this.kvGet('metrics'),
      });
    }

    if (path === '/rpc' && request.method === 'POST') {
      const body = await request.json() as { method: string; params?: unknown; timeoutMs?: number };
      // Pause old stop retries while a manual follow-up is being submitted.
      const followUp = body.method === 'work.send' ? (body.params as { agentId?: string } | undefined)?.agentId : undefined;
      if (followUp) this.sendingWork.set(followUp, (this.sendingWork.get(followUp) ?? 0) + 1);
      try {
        const result = await this.rpc(body.method, body.params, body.timeoutMs ?? 30_000);
        if (followUp && (result as { ok?: boolean } | null)?.ok) this.supersedeStops(followUp);
        return Response.json({ ok: true, result });
      } catch (error) {
        return Response.json({ ok: false, error: error instanceof Error ? error.message : String(error) }, { status: 502 });
      } finally {
        if (followUp) {
          const remaining = this.sendingWork.get(followUp)! - 1;
          if (remaining) this.sendingWork.set(followUp, remaining);
          else this.sendingWork.delete(followUp);
        }
      }
    }

    if (path === '/work/stream') return this.subscribeWork(request);

    if (path === '/forget' && request.method === 'POST') {
      const { userId } = await request.json() as { userId: string };
      return Response.json(await this.forgetUser(userId));
    }

    const roomMatch = path.match(/^\/rooms\/([^/]+)\/(turn|stream|stop|state)$/);
    if (roomMatch) {
      const [, convId, action] = roomMatch;
      if (action === 'turn' && request.method === 'POST') return this.startTurn(await request.json() as TurnPlan);
      if (action === 'stop' && request.method === 'POST') return Response.json(await this.stopRoom(convId));
      if (action === 'stream') return this.subscribeRoom(convId, request);
      if (action === 'state') {
        const room = this.room(convId);
        return Response.json({ status: room?.status ?? 'idle', turnsDone: room?.turns_done ?? 0, maxTurns: room?.max_turns ?? 0, pending: this.activeRuns(convId).map((r) => r.agent_key), orchestration: this.orchSummary(convId, room) });
      }
    }
    return new Response('not found', { status: 404 });
  }

  private async rpc(method: string, params: unknown, timeoutMs: number): Promise<unknown> {
    const id = crypto.randomUUID();
    const ws = this.agentdSocket();
    if (!ws) throw new Error('agent_server_offline');
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pendingRpc.delete(id); reject(new Error('agent_server_timeout')); }, timeoutMs);
      this.pendingRpc.set(id, { resolve, reject, timer, socketGeneration: this.generationOf(ws) });
      if (!this.sendAgentd({ type: 'rpc', id, method, params }, ws)) {
        clearTimeout(timer);
        this.pendingRpc.delete(id);
        reject(new Error('agent_server_offline'));
      }
    });
  }

  private sseResponse(register: (writer: WritableStreamDefaultWriter<Uint8Array>) => void, unregister: (writer: WritableStreamDefaultWriter<Uint8Array>) => void, request: Request, initial: string[]): Response {
    const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
    const writer = writable.getWriter();
    register(writer);
    for (const chunk of initial) writer.write(enc.encode(chunk)).catch(() => undefined);
    request.signal.addEventListener('abort', () => { unregister(writer); writer.close().catch(() => undefined); });
    this.ensureKeepalive();
    return new Response(readable, { headers: { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' } });
  }

  private subscribeRoom(convId: string, request: Request): Response {
    const room = this.room(convId);
    const active = this.activeRuns(convId);
    const state = { type: 'room.state', seq: 0, status: room?.status ?? 'idle', turnsDone: room?.turns_done ?? 0, maxTurns: room?.max_turns ?? 0, pending: active.map((r) => r.agent_key), orchestration: this.orchSummary(convId, room) };
    const initial = [`event: room.state\ndata: ${JSON.stringify(state)}\n\n`];
    for (const run of active) {
      const p = this.partial.get(run.run_id);
      initial.push(`event: turn.snapshot\ndata: ${JSON.stringify({ type: 'turn.snapshot', seq: 0, runId: run.run_id, agentKey: run.agent_key, messageId: run.message_id, text: p?.text ?? '' })}\n\n`);
    }
    return this.sseResponse(
      (w) => { if (!this.roomSubscribers.has(convId)) this.roomSubscribers.set(convId, new Set()); this.roomSubscribers.get(convId)!.add(w); },
      (w) => this.roomSubscribers.get(convId)?.delete(w),
      request, initial,
    );
  }

  private subscribeWork(request: Request): Response {
    return this.sseResponse((w) => this.workSubscribers.add(w), (w) => this.workSubscribers.delete(w), request, [`event: hello\ndata: {"connected":${Boolean(this.agentdSocket())}}\n\n`]);
  }

  // ------------------------------------------------------------ room logic
  private async duringRoomLaunch(convId: string, launch: () => Promise<void>): Promise<void> {
    const launches = this.launchingRooms.get(convId) ?? { count: 0 };
    launches.count++;
    this.launchingRooms.set(convId, launches);
    try {
      await launch();
    } finally {
      launches.count--;
      if (!launches.count && this.launchingRooms.get(convId) === launches) this.launchingRooms.delete(convId);
    }
  }

  private async startTurn(plan: TurnPlan): Promise<Response> {
    const existing = this.room(plan.conversationId);
    const state = this.orch(plan.conversationId);
    const waitingWork = existing?.status === 'running' && state?.phase === 'delegates' && (state.creatingUntil || state.work.length);
    if (this.launchingRooms.has(plan.conversationId) || this.activeRuns(plan.conversationId).length || waitingWork) {
      return Response.json({ error: 'room_busy', message: '아직 답변 중입니다. 중지한 뒤 다시 보내세요.' }, { status: 409 });
    }
    if (!this.agentdSocket()) {
      return Response.json({ error: 'agent_server_offline', message: '에이전트 서버(EC2)가 연결되어 있지 않습니다.' }, { status: 503 });
    }
    const orchestrate = plan.mode === 'orchestrate' && plan.orchestration;
    const queue = plan.mode === 'debate' || orchestrate ? [] : [...plan.targets];
    const maxTurns = orchestrate ? plan.orchestration!.maxRounds : plan.mode === 'debate' ? plan.maxTurns : plan.targets.length;
    this.sql.exec(`INSERT INTO rooms (conv_id, user_id, status, turns_done, max_turns, plan_json, queue_json, updated_at) VALUES (?, ?, 'running', 0, ?, ?, ?, ?)
      ON CONFLICT(conv_id) DO UPDATE SET user_id = excluded.user_id, status = 'running', turns_done = 0, max_turns = excluded.max_turns, plan_json = excluded.plan_json, queue_json = excluded.queue_json, updated_at = excluded.updated_at`,
    plan.conversationId, plan.userId, maxTurns, JSON.stringify(plan), JSON.stringify(queue), Date.now());

    if (orchestrate) {
      this.setOrch(plan.conversationId, { round: 1, phase: 'conduct', chatPending: [], work: [] });
      this.sql.exec('UPDATE rooms SET turns_done = 1 WHERE conv_id = ?', plan.conversationId);
      this.emitState(plan.conversationId);
      await this.duringRoomLaunch(plan.conversationId, () => this.launch(plan, plan.orchestration!.conductor, null));
      return Response.json({ ok: true, maxTurns });
    }
    this.setOrch(plan.conversationId, null);
    const first: AgentKey[] = plan.mode === 'debate'
      ? [debateSpeaker(plan.participants, plan.targets[0] ?? null, 0)]
      : plan.replyStyle === 'parallel' ? this.takeQueue(plan.conversationId, queue.length) : this.takeQueue(plan.conversationId, 1);
    this.emitState(plan.conversationId);
    await this.duringRoomLaunch(plan.conversationId, async () => {
      for (const key of first) await this.launch(plan, key, plan.mode === 'debate' ? `토론 1/${plan.maxTurns}번째 발언` : null);
    });
    return Response.json({ ok: true, maxTurns });
  }

  private takeQueue(convId: string, n: number): AgentKey[] {
    const room = this.room(convId);
    if (!room) return [];
    const queue = JSON.parse(room.queue_json) as AgentKey[];
    const taken = queue.splice(0, n);
    this.sql.exec('UPDATE rooms SET queue_json = ?, updated_at = ? WHERE conv_id = ?', JSON.stringify(queue), Date.now(), convId);
    return taken;
  }

  private providerStatus(provider: string): ProviderStatus | null {
    const hello = this.kvGet<{ providers?: ProviderStatus[] }>('hello');
    return hello?.providers?.find((p) => p.provider === provider) ?? null;
  }

  /** Model/effort: per-turn override → profile setting → CLI default model + its lowest effort. */
  resolveModel(profile: AgentProfile, override?: { model?: string | null; effort?: string | null }): { model: string | null; effort: string | null } {
    const status = this.providerStatus(profile.provider);
    const model = override?.model ?? profile.chatModel ?? null;
    const catalogModel = status?.models.find((m) => m.id === model) ?? (model ? null : defaultModel(status?.models ?? []));
    let effort = override?.effort ?? profile.chatEffort ?? null;
    if (!effort && catalogModel) effort = lowestEffort(catalogModel.efforts);
    if (effort && catalogModel && catalogModel.efforts.length && !catalogModel.efforts.some((e) => e.id === effort)) effort = lowestEffort(catalogModel.efforts);
    return { model, effort };
  }

  private async launch(plan: TurnPlan, agentKey: AgentKey, directive: string | null): Promise<void> {
    const convId = plan.conversationId;
    const isRunning = () => this.room(convId)?.status === 'running';
    if (!isRunning()) return;
    const profiles = new AgentProfileRepository(this.db);
    const runsRepo = new AgentRunRepository(this.db);
    const rooms = new RoomRepository(this.db);
    const participants = (await profiles.list(plan.userId)).filter((p) => plan.participants.includes(p.agentKey));
    if (!isRunning()) return;
    const profile = participants.find((p) => p.agentKey === agentKey);
    if (!profile || !profile.enabled) {
      this.notice(convId, 'warn', `${profile?.displayName ?? agentKey}는 비활성화되어 있어 건너뜁니다.`);
      return this.afterTurn(plan, agentKey, 'skipped');
    }
    const used = await runsRepo.countLastDay(plan.userId, agentKey);
    if (!isRunning()) return;
    if (used >= profile.dailyCallLimit) {
      this.notice(convId, 'warn', `${profile.displayName} 하루 호출 한도(${profile.dailyCallLimit}회)에 도달했습니다. 설정에서 바꿀 수 있습니다.`);
      return this.afterTurn(plan, agentKey, 'limit');
    }
    const status = this.providerStatus(profile.provider);
    if (status && !status.installed) {
      this.notice(convId, 'error', `${profile.displayName}: 서버에 ${profile.provider} CLI가 설치되어 있지 않습니다.`);
      return this.afterTurn(plan, agentKey, 'error');
    }
    if (status && status.authenticated === false) {
      // Known signed-out CLI: answer at once instead of letting the CLI retry against the provider.
      this.notice(convId, 'error', `${profile.displayName}: 서버의 ${profile.provider} CLI가 로그인되어 있지 않습니다. EC2에서 'sudo espera-login ${profile.provider === 'antigravity' ? 'agy' : profile.provider}' 후 AI 설정에서 'CLI 다시 확인'을 누르세요.`);
      return this.afterTurn(plan, agentKey, 'auth_required');
    }

    const { model, effort } = this.resolveModel(profile, plan.overrides[agentKey]);
    const personaRepo = new PersonaRepository(this.db);
    const memoryRepo = new MemoryRepository(this.db);
    const projectRepo = new ProjectRepository(this.db);
    const room = await rooms.get(convId, plan.userId);
    const persona = await personaRepo.ensureDefaultPersona(plan.userId);
    const project = room?.projectId ? await projectRepo.get(room.projectId, plan.userId) : null;
    const scopes = plan.mode === 'direct' ? scopesVisibleTo(agentKey) : ['shared'];
    const memories = await memoryRepo.getActiveMemories(plan.userId, room?.projectId ?? null, scopes);
    const history = await rooms.messages(convId, 120);
    const lastUser = [...history].reverse().find((m) => m.role === 'user');
    const scores = await semanticScores(this.env, plan.userId, lastUser?.content ?? '');
    let roleSection: string | null = null;
    if (plan.mode === 'orchestrate' && plan.orchestration) {
      const state = this.orch(convId);
      const isConductor = agentKey === plan.orchestration.conductor;
      roleSection = orchestrationSection({
        role: !isConductor ? 'worker' : state?.phase === 'final' ? 'final' : 'conductor',
        self: agentKey, conductor: plan.orchestration.conductor, participants: plan.participants,
        allowWork: plan.orchestration.allowWork, round: state?.round ?? 1, maxRounds: plan.orchestration.maxRounds,
      });
    }
    const turn = composeAgentTurn({ agent: profile, participants, mode: plan.mode, persona, project, memories, semanticScores: scores, history, directive, roleSection });

    if (!isRunning()) return;
    const message = await rooms.addAgentPlaceholder(convId, agentKey, profile.provider, model);
    if (!isRunning()) {
      await rooms.finishAgentMessage(message.id, statusMessage('canceled', null), 'canceled', model);
      return;
    }
    const runId = `run_${crypto.randomUUID()}`;
    await runsRepo.create({ id: runId, userId: plan.userId, conversationId: convId, messageId: message.id, agentKey, provider: profile.provider, model, effort });
    const deadline = Date.now() + plan.timeoutMs + 30_000;
    this.sql.exec('INSERT INTO runs (run_id, conv_id, user_id, message_id, agent_key, deadline) VALUES (?, ?, ?, ?, ?, ?)', runId, convId, plan.userId, message.id, agentKey, deadline);
    if (!isRunning()) {
      await this.completeRun(runId, { status: 'canceled', text: '', error: null, usage: null, model, durationMs: 0 });
      return;
    }
    this.partial.set(runId, { convId, agentKey, text: '' });
    this.emit(convId, { type: 'turn.queued', runId, agentKey, messageId: message.id } as any);
    this.emitState(convId);

    const sent = this.sendAgentd({
      type: 'run.start', runId, provider: profile.provider, model, effort,
      systemPrompt: turn.systemPrompt, prompt: turn.prompt, timeoutMs: plan.timeoutMs,
    });
    if (!sent) await this.completeRun(runId, { status: 'offline', text: '', error: '에이전트 서버 연결이 끊겨 있습니다.', usage: null, model, durationMs: 0 });
    else await this.scheduleAlarm();
  }

  private async completeRun(runId: string, result: { status: string; text: string; error: string | null; usage: unknown; model: string | null; durationMs: number }): Promise<boolean> {
    const run = this.sql.exec('SELECT * FROM runs WHERE run_id = ?', runId).toArray()[0] as unknown as RunRow | undefined;
    if (!run) return true; // Already persisted, so it is safe to acknowledge a replay.
    if (this.completingRuns.has(runId)) return false;
    this.completingRuns.add(runId);
    const partial = this.partial.get(runId);
    const text = result.text || partial?.text || '';
    // Keep whatever streamed before a failure, and say why it stopped.
    const content = result.status === 'ok' ? text : text ? `${text}\n\n${statusMessage(result.status, null)}` : statusMessage(result.status, result.error);
    try {
      await new RoomRepository(this.db).finishAgentMessage(run.message_id, content, result.status, result.model);
      await new AgentRunRepository(this.db).finish(runId, { status: result.status, error: result.error, usage: result.usage, durationMs: result.durationMs, model: result.model });
      this.sql.exec('DELETE FROM runs WHERE run_id = ?', runId);
      this.partial.delete(runId);
    } finally {
      this.completingRuns.delete(runId);
    }
    this.emit(run.conv_id, { type: 'turn.done', runId, agentKey: run.agent_key as AgentKey, messageId: run.message_id, status: result.status, error: result.error } as any);
    const room = this.room(run.conv_id);
    if (!room || room.status === 'idle') return true;
    const plan = JSON.parse(room.plan_json) as TurnPlan;
    if (result.status === 'ok' && room.status === 'running' && plan.memoryExtraction) {
      // The run row is consumed before this point, so replayed results cannot
      // extract twice. An orchestrated turn may also finish in its first round.
      const orchestration = plan.orchestration;
      const phase = this.orch(run.conv_id)?.phase;
      const shouldExtract = plan.mode !== 'orchestrate' ? room.turns_done === 0
        : orchestration && run.agent_key === orchestration.conductor && !!text.trim() &&
          (phase === 'final' || (phase === 'conduct' && !parseDelegations(text, {
            conductor: orchestration.conductor, participants: plan.participants, allowWork: orchestration.allowWork,
          }).delegations.length));
      if (shouldExtract) this.ctx.waitUntil(this.extractMemories(plan, run, text));
    }
    await this.duringRoomLaunch(run.conv_id, () => this.afterTurn(plan, run.agent_key as AgentKey, result.status));
    return true;
  }

  private async afterTurn(plan: TurnPlan, agentKey: AgentKey, status: string): Promise<void> {
    const convId = plan.conversationId;
    const room = this.room(convId);
    if (!room) return;
    const turnsDone = room.turns_done + 1;
    this.sql.exec('UPDATE rooms SET turns_done = ?, updated_at = ? WHERE conv_id = ?', turnsDone, Date.now(), convId);
    const active = this.activeRuns(convId);
    if (room.status === 'stopping') {
      if (!active.length) this.setIdle(convId, '사용자가 중지했습니다.');
      else this.emitState(convId);
      return;
    }
    if (plan.mode === 'orchestrate' && plan.orchestration) return this.afterOrchestrateTurn(plan, agentKey, status);
    const fatal = ['auth_required', 'quota_exceeded', 'offline'].includes(status);
    if (plan.mode === 'debate') {
      const consensus = await this.debateConsensus(plan);
      if (this.room(convId)?.status !== 'running') return;
      if (fatal || status === 'limit' || turnsDone >= plan.maxTurns || consensus) {
        const why = consensus ? '모든 참여자가 [합의]했습니다.' : turnsDone >= plan.maxTurns ? `최대 ${plan.maxTurns}턴에 도달했습니다.` : 'AI 호출이 실패해 토론을 멈췄습니다.';
        this.setIdle(convId, why);
        return;
      }
      await this.launch(plan, debateSpeaker(plan.participants, plan.targets[0] ?? null, turnsDone), `토론 ${turnsDone + 1}/${plan.maxTurns}번째 발언`);
      return;
    }
    // Group/1:1: one AI failing (signed out, quota, error) must not silence the others.
    const stopAll = status === 'offline';
    if (plan.replyStyle === 'sequential' && !stopAll) {
      const next = this.takeQueue(convId, 1);
      if (next.length) { await this.launch(plan, next[0], null); return; }
    }
    const queueEmpty = (JSON.parse(this.room(convId)?.queue_json ?? '[]') as AgentKey[]).length === 0;
    // Finished when nothing runs and nothing is queued (parallel: every target answered or was skipped).
    if (!active.length && (stopAll || (queueEmpty && (plan.replyStyle === 'sequential' || turnsDone >= room.max_turns)))) this.setIdle(convId, null);
    else this.emitState(convId);
  }

  private async debateConsensus(plan: TurnPlan): Promise<boolean> {
    const history = await new RoomRepository(this.db).messages(plan.conversationId, 30);
    const lastBy = new Map<string, string>();
    for (const m of history) {
      if (m.role === 'user') lastBy.clear();
      else if (m.role === 'assistant' && m.agentKey) lastBy.set(m.agentKey, m.content);
    }
    return plan.participants.length > 1 && plan.participants.every((p) => (lastBy.get(p) ?? '').includes('[합의]'));
  }

  private setIdle(convId: string, reason: string | null): void {
    this.sql.exec(`UPDATE rooms SET status = 'idle', queue_json = '[]', updated_at = ? WHERE conv_id = ?`, Date.now(), convId);
    this.setOrch(convId, null);
    if (reason) this.notice(convId, 'info', reason);
    this.emitState(convId);
  }

  // ------------------------------------------------------------ orchestrate
  private async afterOrchestrateTurn(plan: TurnPlan, agentKey: AgentKey, status: string): Promise<void> {
    const convId = plan.conversationId;
    const orchestration = plan.orchestration!;
    const state = this.orch(convId);
    if (!state) { if (!this.activeRuns(convId).length) this.setIdle(convId, null); return; }
    this.sql.exec('UPDATE rooms SET turns_done = ? WHERE conv_id = ?', Math.min(state.round, orchestration.maxRounds), convId);
    if (status === 'offline') {
      await this.stopRoom(convId, 'interrupted');
      this.notice(convId, 'warn', '에이전트 서버 연결이 끊겨 지휘를 멈췄습니다.');
      return;
    }

    if (agentKey !== orchestration.conductor) {
      const index = state.chatPending.indexOf(agentKey);
      if (index >= 0) state.chatPending.splice(index, 1);
      this.setOrch(convId, state);
      await this.maybeNextConductorRound(plan);
      return;
    }

    // The conductor spoke.
    if (status !== 'ok') { this.setIdle(convId, '지휘자 호출이 실패해 멈췄습니다.'); return; }
    if (state.phase === 'final') { this.setIdle(convId, '지휘자가 최종 보고를 마쳤습니다.'); return; }
    const history = await new RoomRepository(this.db).messages(convId, 20);
    if (this.room(convId)?.status !== 'running' || !this.orch(convId)) return;
    const said = [...history].reverse().find((m) => m.role === 'assistant' && m.agentKey === agentKey)?.content ?? '';
    const { delegations, dropped } = parseDelegations(said, { conductor: orchestration.conductor, participants: plan.participants, allowWork: orchestration.allowWork });
    for (const reason of dropped) this.notice(convId, 'warn', `위임 무시: ${reason}`);
    if (!delegations.length) { this.setIdle(convId, state.round > 1 ? '지휘자가 결과를 정리했습니다.' : null); return; }

    const batchId = crypto.randomUUID();
    const work = delegations.filter((d) => d.kind === 'work');
    state.phase = 'delegates';
    state.batchId = batchId;
    // Reserve the whole batch before the first await. An alarm can recover a lost creator.
    if (work.length) state.creatingUntil = Date.now() + work.length * WORK_CREATE_MS + WORK_POLL_MS;
    state.chatPending = delegations.filter((d) => d.kind === 'chat').map((d) => d.agent);
    this.setOrch(convId, state);
    this.emitState(convId);
    this.notice(convId, 'info', `${state.round}라운드: ${delegations.map((d) => `${NAMES[d.agent]}${d.kind === 'work' ? '(작업)' : ''}`).join(', ')}에게 맡겼습니다.`);
    const userRequest = [...history].reverse().find((m) => m.role === 'user')?.content ?? '';
    if (work.length) {
      this.ensureWorkPoll();
      await this.scheduleAlarm();
      for (const d of work) {
        if (!this.currentBatch(convId, batchId)) return;
        await this.startWorkDelegation(plan, d, userRequest, batchId);
      }
      const current = this.currentBatch(convId, batchId);
      if (!current) return;
      delete current.creatingUntil;
      this.setOrch(convId, current);
    }
    for (const d of delegations.filter((x) => x.kind === 'chat')) {
      if (!this.currentBatch(convId, batchId)) return;
      await this.launch(plan, d.agent, `지휘자 ${NAMES[orchestration.conductor]}이(가) 맡긴 일`);
    }
    if (this.currentBatch(convId, batchId)) await this.maybeNextConductorRound(plan);
  }

  /** When every delegated task of this round has an answer, the conductor reviews (or reports, after the last round). */
  private async maybeNextConductorRound(plan: TurnPlan): Promise<void> {
    const convId = plan.conversationId;
    const state = this.orch(convId);
    const room = this.room(convId);
    if (!state || !room || room.status !== 'running' || state.phase !== 'delegates') { this.emitState(convId); return; }
    if (state.creatingUntil || state.chatPending.length || state.work.some((w) => !w.done) || this.activeRuns(convId).length) { this.emitState(convId); return; }
    state.round += 1;
    state.phase = state.round > plan.orchestration!.maxRounds ? 'final' : 'conduct';
    state.work = [];
    this.setOrch(convId, state);
    this.sql.exec('UPDATE rooms SET turns_done = ? WHERE conv_id = ?', Math.min(state.round, plan.orchestration!.maxRounds), convId);
    this.emitState(convId);
    await this.launch(plan, plan.orchestration!.conductor, state.phase === 'final' ? '최종 보고' : `${state.round}라운드 검토`);
  }

  private currentBatch(convId: string, batchId: string | undefined): OrchestrationState | null {
    const state = this.orch(convId);
    return state?.phase === 'delegates' && state.batchId === batchId && this.room(convId)?.status === 'running' ? state : null;
  }

  private ensureWorkPoll(): void {
    const pollAt = this.kvGet<number>('orchPollAt');
    if (!pollAt || pollAt < Date.now()) this.kvSet('orchPollAt', Date.now() + WORK_POLL_MS);
  }

  private async startWorkDelegation(plan: TurnPlan, d: Delegation, userRequest: string, batchId: string): Promise<void> {
    const convId = plan.conversationId;
    const rooms = new RoomRepository(this.db);
    const profile = await new AgentProfileRepository(this.db).get(plan.userId, d.agent);
    if (!this.currentBatch(convId, batchId)) return;
    const title = d.task.split('\n')[0].replace(/^[#\s*-]+/, '').slice(0, 60) || `${NAMES[d.agent]} 작업`;
    const status = this.providerStatus(profile.provider);
    if (status?.workAuth?.authenticated === false) {
      const cli = profile.provider === 'antigravity' ? 'agy' : profile.provider;
      const note = await rooms.addAgentNote(convId, d.agent, `🛠 작업 위임 실패: ${title}\n\n작업용 ${cli} 로그인이 필요합니다. 서버에서 \`sudo espera-login ${cli}${cli === 'claude' ? '' : ' work'}\` 를 실행하세요.`, 'error');
      this.emit(convId, { type: 'room.message', message: note } as any);
      return;
    }
    const note = await rooms.addAgentNote(convId, d.agent, `🛠 작업 위임: ${title}\n\n작업 에이전트를 시작하는 중…`, 'work_running');
    if (!this.currentBatch(convId, batchId)) {
      await this.rewriteNote(convId, note.id, `🛠 작업 위임 취소: ${title}\n\n작업을 시작하지 않았습니다.`, 'canceled');
      return;
    }
    this.emit(convId, { type: 'room.message', message: note } as any);
    const cwd = workCwd(d.repo);
    // Persist a correlation key before sending. If the remote job exists but
    // the reply is lost, rediscover it without ever replaying work.create.
    const started = Date.now();
    this.sql.exec('INSERT INTO work_creates (message_id, conv_id, agent_key, title, started_at, retry_at) VALUES (?, ?, ?, ?, ?, ?)',
      note.id, convId, d.agent, title, started, started + WORK_CREATE_MS + WORK_POLL_MS);
    let agentId: string;
    try {
      const result = await this.rpc('work.create', {
        delegationId: note.id, agentKey: d.agent, provider: profile.provider, model: profile.workModel, effort: profile.workEffort,
        cwd, title: `[지휘] ${title}`, prompt: workPrompt({ conductor: plan.orchestration!.conductor, task: d.task, userRequest }),
        worktree: Boolean(d.repo),
      }, WORK_CREATE_MS) as { agentId?: string };
      if (!result?.agentId) throw new Error('작업 에이전트 id를 받지 못했습니다');
      agentId = result.agentId;
    } catch (error) {
      const why = error instanceof Error ? error.message : String(error);
      await this.scheduleAlarm();
      await this.rewriteNote(convId, note.id, `🛠 작업 생성 미확인: ${title}\n\n작업이 시작됐는지 확인하고 있습니다. 중복 실행에 주의하세요.\n\n> ${why.slice(0, 500)}`, 'error');
      return;
    }
    this.sql.exec('DELETE FROM work_creates WHERE message_id = ?', note.id);
    // Take ownership before any further I/O, even when the originating turn is gone.
    const task = { agentId, agentKey: d.agent, messageId: note.id, title, startedAt: Date.now(), done: false };
    const state = this.currentBatch(convId, batchId);
    if (!state) {
      const stop = this.queueStop(convId, task, 'interrupted');
      await this.attemptStop(stop);
      return;
    }
    this.supersedeStops(agentId);
    state.work.push(task);
    this.setOrch(convId, state);
    await this.db.prepare(`INSERT INTO work_tasks (id, user_id, agent_key, title, cwd, prompt, last_status) VALUES (?, ?, ?, ?, ?, ?, 'created')`)
      .bind(agentId, plan.userId, d.agent, `[지휘] ${title}`, cwd, d.task).run().catch(() => this.notice(convId, 'warn', '작업 목록에 저장하지 못했습니다.'));
    if (!this.currentBatch(convId, batchId)?.work.some((w) => w.messageId === note.id && !w.done && !w.approvalNoticed)) return;
    await this.rewriteNote(convId, note.id, `🛠 작업 위임: ${title}\n\n작업 에이전트가 ${cwd}${d.repo ? ' (새 브랜치)' : ''}에서 진행 중입니다. 승인 요청과 진행 상황은 작업 탭에서 볼 수 있습니다.\n\n[작업 열기](#/work/${agentId})`, 'work_running');
  }

  private async recoverCreates(now: number): Promise<void> {
    const rows = this.sql.exec('SELECT * FROM work_creates WHERE retry_at <= ? ORDER BY retry_at LIMIT 8', now).toArray();
    await Promise.all(rows.map(async row => {
      const messageId = String(row.message_id);
      const convId = String(row.conv_id);
      const title = String(row.title);
      const result = await this.rpc('work.findDelegation', { delegationId: messageId }, 15_000)
        .catch(() => null) as { agentId?: string | null } | null;
      if (!this.sql.exec('SELECT 1 FROM work_creates WHERE message_id = ?', messageId).toArray().length) return;
      if (result?.agentId) {
        const work = { agentId: result.agentId, messageId, agentKey: row.agent_key as AgentKey, title, startedAt: Number(row.started_at), done: false };
        const stop = this.queueStop(convId, work, 'interrupted');
        this.sql.exec('DELETE FROM work_creates WHERE message_id = ?', messageId);
        await this.attemptStop(stop, true);
        return;
      }
      // A lost connection is not evidence that creation failed.
      const misses = Number(row.misses) + (result?.agentId === null ? 1 : 0);
      if (misses >= 3) {
        await this.rewriteNote(convId, messageId, `🛠 작업 생성 미확인: ${title}\n\n세 차례 조회에서 작업을 찾지 못했습니다. 다시 실행하기 전에 작업 탭을 확인하세요.`, 'error');
        this.sql.exec('DELETE FROM work_creates WHERE message_id = ?', messageId);
      } else {
        this.sql.exec('UPDATE work_creates SET misses = ?, retry_at = ? WHERE message_id = ?', misses, now + 5 * WORK_POLL_MS, messageId);
      }
    }));
  }

  private async pollWorkDelegations(): Promise<void> {
    for (const convId of this.kvGet<string[]>('orchRooms') ?? []) {
      const state = this.orch(convId);
      const room = this.room(convId);
      if (!state || !room || room.status !== 'running') { this.setOrch(convId, null); continue; }
      if (state.creatingUntil && state.creatingUntil <= Date.now()) {
        await this.stopRoom(convId, 'interrupted');
        this.notice(convId, 'warn', '작업 생성 기한이 지나 지휘를 멈췄습니다.');
        continue;
      }
      const plan = JSON.parse(room.plan_json) as TurnPlan;
      for (const snapshot of state.work.filter((w) => !w.done)) {
        if (!this.currentBatch(convId, state.batchId)) break;
        const info = await this.getWork(snapshot.agentId);
        // Never put a pre-RPC snapshot back: stops, other creations and chat
        // completions can all commit while a lookup is outstanding.
        const current = this.currentBatch(convId, state.batchId);
        const work = current?.work.find((w) => w.messageId === snapshot.messageId && w.agentId === snapshot.agentId && !w.done);
        if (!current || !work) continue;
        const agent = info?.agent;
        const age = Date.now() - work.startedAt;
        const timedOut = age >= WORK_DELEGATION_TIMEOUT_MS;
        const settled = info && workSettled(info.agent) && (!agent || age > 20_000);
        if (timedOut && !settled) {
          const stop = this.queueStop(convId, work, 'timeout');
          work.done = true;
          this.setOrch(convId, current);
          await this.attemptStop(stop);
          continue;
        }
        if (!settled && agent?.pendingPermissions?.length && !work.approvalNoticed) {
          work.approvalNoticed = true;
          this.setOrch(convId, current);
          await this.rewriteNote(convId, work.messageId, `🛠 작업 위임: ${work.title}\n\n⏸ 승인을 기다리는 중입니다. 작업 탭에서 허용하거나 거절하세요.\n\n[작업 열기](#/work/${work.agentId})`, 'work_running');
        }
        if (!settled) continue;
        work.done = true;
        this.setOrch(convId, current);
        const summary = lastAssistantText(info?.timeline) || (agent?.lastError ? `오류: ${agent.lastError}` : '(작업 에이전트가 요약을 남기지 않았습니다)');
        const ok = agent && agent.status !== 'error' && agent.status !== 'canceled' && !timedOut;
        const head = timedOut ? '시간 초과' : !agent ? '작업 에이전트를 찾을 수 없습니다' : !ok ? '오류로 끝났습니다' : '끝났습니다';
        await this.rewriteNote(convId, work.messageId, `🛠 작업 결과: ${work.title} — ${head}\n\n${summary.slice(0, 6000)}\n\n[작업 열기](#/work/${work.agentId})`, ok ? 'ok' : 'error');
        await this.db.prepare(`UPDATE work_tasks SET last_status = ?, updated_at = datetime('now') WHERE id = ?`).bind(ok ? 'done' : 'error', work.agentId).run().catch(() => undefined);
      }
      if (this.currentBatch(convId, state.batchId)) await this.duringRoomLaunch(convId, () => this.maybeNextConductorRound(plan));
    }
  }

  private async getWork(agentId: string): Promise<WorkInfo | null> {
    const info = await this.rpc('work.get', { agentId, limit: 60 }, 30_000).catch(() => null) as WorkInfo | null;
    if (info?.agent === undefined || (info.agent?.id && info.agent.id !== agentId)) return null;
    return info;
  }

  // These rows belong to individual work cards, never to the room's current turn.
  private queueStop(convId: string, work: OrchestrationWork, reason: PendingWorkStop['reason']): PendingWorkStop {
    const stop = { convId, work: { ...work }, reason, attempts: 0, retryAt: Date.now() };
    if (!this.room(convId)) stop.work.title = '';
    this.sql.exec('INSERT INTO work_stops (message_id, agent_id, retry_at, payload) VALUES (?, ?, ?, ?)', work.messageId, work.agentId, stop.retryAt, JSON.stringify(stop));
    return stop;
  }

  private supersedeStops(agentId: string): void {
    this.sql.exec('DELETE FROM work_stops WHERE agent_id = ?', agentId);
  }

  private async attemptStop(stop: PendingWorkStop, recovered = false): Promise<void> {
    const { convId, work, reason } = stop;
    const { agentId, messageId, title } = work;
    const pending = () => this.sql.exec('SELECT 1 FROM work_stops WHERE message_id = ?', messageId).toArray().length > 0;
    if (this.stoppingWork.has(messageId) || !pending()) return;
    this.stoppingWork.add(messageId);
    try {
      const first = stop.attempts === 0;
      stop.retryAt = Date.now() + Math.min(15, 2 ** Math.min(stop.attempts, 4)) * WORK_POLL_MS;
      stop.attempts++;
      const save = () => {
        if (!this.room(convId)) work.title = '';
        this.sql.exec('UPDATE work_stops SET retry_at = ?, payload = ? WHERE message_id = ?', stop.retryAt, JSON.stringify(stop), messageId);
      };
      save();
      await this.scheduleAlarm();
      // A stop acknowledgement only means the request was accepted. On retry,
      // check for completion first; never blindly cancel an unreachable agent.
      const immediate = first && !recovered;
      const info = immediate ? null : await this.getWork(agentId);
      if (!pending()) return;
      const settled = info && workSettled(info.agent);
      const laterTask = (info?.timeline?.filter((item) => item.type === 'user_message').length ?? 0) > 1 ||
        (this.kvGet<string[]>('orchRooms') ?? []).some((id) => this.orch(id)?.work.some((w) => w.agentId === agentId && w.messageId !== messageId));
      if (!stop.accepted && !laterTask && !settled && !this.sendingWork.has(agentId) && (immediate || info?.agent?.status)) {
        const reply = await this.rpc('work.stop', { agentId }, 45_000).catch(() => null) as { ok?: boolean } | null;
        if (!pending()) return;
        if (reply?.ok) { stop.accepted = true; save(); }
      }
      if (!first && !settled && !laterTask) return;
      const canceled = !laterTask && reason !== 'timeout' && settled && info.agent &&
        (info.agent.status === 'canceled' || (stop.accepted && ['idle', 'closed'].includes(info.agent.status ?? '')));
      const head = reason === 'timeout' ? '시간 초과' : canceled ? '작업 중지됨' : '작업 중지 요청';
      const detail = laterTask ? '다른 작업이 시작되어 중지 요청을 종료했습니다.' : canceled ? '작업 중지를 확인했습니다.'
        : settled ? '작업이 더 이상 실행 중이지 않습니다. 취소 여부는 확인되지 않았습니다.' : '원격 중지를 확인하지 못했습니다. 작업 상태를 다시 확인합니다.';
      await this.rewriteNote(convId, messageId, `🛠 ${head}: ${title}\n\n${detail}\n\n[작업 열기](#/work/${agentId})`, canceled ? 'canceled' : 'error');
      if (!pending()) return;
      if (settled || laterTask) this.sql.exec('DELETE FROM work_stops WHERE message_id = ?', messageId);
      if (!laterTask) await this.db.prepare(`UPDATE work_tasks SET last_status = ?, updated_at = datetime('now') WHERE id = ?`).bind(canceled ? 'canceled' : 'error', agentId).run().catch(() => undefined);
    } finally {
      this.stoppingWork.delete(messageId);
    }
  }

  private async rewriteNote(convId: string, messageId: string, content: string, status: 'work_running' | 'error' | 'canceled' | 'ok'): Promise<void> {
    const rooms = new RoomRepository(this.db);
    await rooms.finishAgentMessage(messageId, content, status, null);
    const message = await rooms.message(messageId);
    if (message) this.emit(convId, { type: 'room.message', message } as any);
  }

  private async stopRoom(convId: string, reason: PendingWorkStop['reason'] = 'user'): Promise<{ ok: true; canceled: number }> {
    const state = this.orch(convId);
    const stops = state?.work.filter((w) => !w.done).map((w) => this.queueStop(convId, w, reason)) ?? [];
    if (state) {
      if (state.creatingUntil) this.launchingRooms.delete(convId);
      this.setOrch(convId, null);
    }
    const active = this.activeRuns(convId);
    this.sql.exec(`UPDATE rooms SET status = ?, queue_json = '[]', updated_at = ? WHERE conv_id = ?`, active.length ? 'stopping' : 'idle', Date.now(), convId);
    if (active.length) {
      this.sql.exec('UPDATE runs SET deadline = MIN(deadline, ?) WHERE conv_id = ?', Date.now() + 15_000, convId);
      await this.scheduleAlarm();
    }
    // The RPC can take 45 seconds. Persist the retry alarm before returning
    // control to the room; work cards report the eventual remote outcome.
    if (stops.length) {
      await this.scheduleAlarm();
      this.ctx.waitUntil(Promise.all(stops.map(stop => this.attemptStop(stop))));
    }
    for (const run of active) {
      const delivered = this.sendAgentd({ type: 'run.cancel', runId: run.run_id });
      if (!delivered) await this.completeRun(run.run_id, { status: 'offline', text: '', error: '원격 중지를 확인하지 못했습니다.', usage: null, model: null, durationMs: 0 });
    }
    // If agentd never answers the cancel, the alarm closes the run at its deadline.
    this.emitState(convId);
    return { ok: true, canceled: active.length };
  }

  /**
   * Account deletion: stop this user's turns and erase their rooms. A delegated
   * job that is still running keeps only its ids here, until its stop is confirmed.
   */
  private async forgetUser(userId: string): Promise<{ ok: true; rooms: number }> {
    const convIds = this.sql.exec('SELECT conv_id FROM rooms WHERE user_id = ? UNION SELECT conv_id FROM runs WHERE user_id = ?', userId, userId)
      .toArray().map((row) => String(row.conv_id));
    const stops: PendingWorkStop[] = [];
    for (const convId of convIds) {
      const unfinished = this.orch(convId)?.work.filter((w) => !w.done) ?? [];
      const runs = this.activeRuns(convId);
      this.setOrch(convId, null);
      for (const table of ['rooms', 'runs', 'seq']) this.sql.exec(`DELETE FROM ${table} WHERE conv_id = ?`, convId);
      this.sql.exec(`UPDATE work_creates SET title = '' WHERE conv_id = ?`, convId);
      for (const { payload } of this.sql.exec('SELECT payload FROM work_stops').toArray()) {
        const stop = JSON.parse(String(payload)) as PendingWorkStop;
        if (stop.convId !== convId) continue;
        stop.work.title = '';
        this.sql.exec('UPDATE work_stops SET payload = ? WHERE message_id = ?', JSON.stringify(stop), stop.work.messageId);
      }
      stops.push(...unfinished.map((work) => this.queueStop(convId, work, 'user')));
      for (const run of runs) {
        this.partial.delete(run.run_id);
        this.sendAgentd({ type: 'run.cancel', runId: run.run_id });
      }
      this.launchingRooms.delete(convId);
      for (const writer of this.roomSubscribers.get(convId) ?? []) writer.close().catch(() => undefined);
      this.roomSubscribers.delete(convId);
    }
    if (stops.length) {
      await this.scheduleAlarm();
      this.ctx.waitUntil(Promise.all(stops.map((stop) => this.attemptStop(stop))));
    }
    return { ok: true, rooms: convIds.length };
  }

  private async extractMemories(plan: TurnPlan, run: RunRow, assistantText: string): Promise<void> {
    const provider = workersAiProvider(this.env);
    if (!provider) return;
    try {
      const rooms = new RoomRepository(this.db);
      const userMessage = await rooms.message(plan.userMessageId);
      if (!userMessage) return;
      const coordinator = new MemoryLifecycleCoordinator(new MemoryRepository(this.db), new MemoryExtractor(), new MemoryDeduplicator());
      const created = await coordinator.processTurn({
        userId: plan.userId, projectId: (await rooms.get(plan.conversationId, plan.userId))?.projectId ?? null, messageId: run.message_id,
        userMessage: userMessage.content, assistantMessage: assistantText, provider, modelId: this.env.ESPERA_EXTRACTION_MODEL,
        // Private 1:1 talk stays private to that AI until the user shares it.
        scope: plan.mode === 'direct' ? agentScope(run.agent_key as AgentKey) : 'shared',
      });
      if (created.length) this.notice(plan.conversationId, 'info', `기억 후보 ${created.length}개가 Memory 검토함에 추가되었습니다.`);
    } catch (error) {
      console.error('[extract] failed', error instanceof Error ? error.name : 'unknown');
    }
  }

  // ------------------------------------------------------------- websocket
  async webSocketMessage(ws: WebSocket, raw: string | ArrayBuffer): Promise<void> {
    if (typeof raw !== 'string') return;
    let data: unknown;
    try { data = JSON.parse(raw); } catch { return; }
    const parsed = AgentdToServerSchema.safeParse(data);
    if (!parsed.success) return;
    const message = parsed.data;
    this.kvSet('lastSeenAt', Date.now());
    switch (message.type) {
      case 'hello': {
        this.kvSet('hello', { agentdVersion: message.agentdVersion, protocol: message.protocol, providers: message.providers, paseo: message.paseo, github: message.github, at: Date.now() });
        if (message.metrics) this.kvSet('metrics', message.metrics);
        this.sql.exec('UPDATE work_stops SET retry_at = MIN(retry_at, ?)', Date.now() + 1000);
        await this.scheduleAlarm();
        await this.sendConfig();
        return;
      }
      case 'providers': {
        const hello = this.kvGet<Record<string, unknown>>('hello') ?? {};
        this.kvSet('hello', { ...hello, providers: message.providers, github: message.github ?? (hello as any).github ?? null, at: Date.now() });
        return;
      }
      case 'metrics': this.kvSet('metrics', message.metrics); return;
      case 'pong': return;
      case 'rpc.result': {
        const pending = this.pendingRpc.get(message.id);
        if (!pending || pending.socketGeneration !== this.generationOf(ws)) return;
        clearTimeout(pending.timer);
        this.pendingRpc.delete(message.id);
        if (message.ok) pending.resolve(message.result); else pending.reject(new Error(message.error || 'rpc failed'));
        return;
      }
      case 'work.event': {
        const chunk = enc.encode(`event: work\ndata: ${JSON.stringify(message.event)}\n\n`);
        for (const w of this.workSubscribers) w.write(chunk).catch(() => this.workSubscribers.delete(w));
        return;
      }
      case 'run.event': {
        if (message.outboxId !== undefined) ws.send(JSON.stringify({ type: 'ack', outboxIds: [message.outboxId] }));
        const run = this.sql.exec('SELECT * FROM runs WHERE run_id = ?', message.runId).toArray()[0] as unknown as RunRow | undefined;
        if (!run) return;
        if (message.kind === 'delta' && message.text) {
          const p = this.partial.get(message.runId) ?? { convId: run.conv_id, agentKey: run.agent_key, text: '' };
          p.text += message.text;
          this.partial.set(message.runId, p);
          this.emit(run.conv_id, { type: 'turn.delta', runId: message.runId, agentKey: run.agent_key as AgentKey, text: message.text } as any);
        } else if (message.kind === 'status' && message.text) {
          this.notice(run.conv_id, 'info', `${run.agent_key}: ${message.text === 'queued' ? '서버에서 순서를 기다리는 중' : message.text}`);
        }
        return;
      }
      case 'run.result': {
        const persisted = await this.completeRun(message.runId, message);
        if (persisted && message.outboxId !== undefined) this.sendAgentd({ type: 'ack', outboxIds: [message.outboxId] }, ws);
        return;
      }
    }
  }

  async webSocketClose(ws: WebSocket, code: number): Promise<void> {
    const generation = this.generationOf(ws);
    if (generation === this.socketGeneration) this.kvSet('disconnectedAt', Date.now());
    try { ws.close(code === 1005 ? 1000 : code, 'closed'); } catch { /* already closed */ }
    for (const [id, pending] of this.pendingRpc) {
      if (pending.socketGeneration !== generation) continue;
      clearTimeout(pending.timer);
      this.pendingRpc.delete(id);
      pending.reject(new Error('agent_server_offline'));
    }
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    if (this.generationOf(ws) === this.socketGeneration) this.kvSet('disconnectedAt', Date.now());
  }

  private async sendConfig(): Promise<void> {
    const secret = this.env.ESPERA_MCP_SECRET;
    const origin = this.env.ESPERA_PUBLIC_API_ORIGIN;
    const owner = this.env.ESPERA_OWNER_GITHUB_ID ? `user_github_${this.env.ESPERA_OWNER_GITHUB_ID}` : null;
    if (!secret || !origin || !owner) { this.sendAgentd({ type: 'config', mcpUrl: null, mcpTokens: {} }); return; }
    const tokens: Record<string, string> = {};
    for (const key of ['claude', 'gpt', 'gemini']) tokens[key] = await mintMcpToken(secret, owner, key);
    this.sendAgentd({ type: 'config', mcpUrl: `${origin}/mcp`, mcpTokens: tokens });
  }

  // ------------------------------------------------------------------ alarm
  private async scheduleAlarm(): Promise<void> {
    const row = this.sql.exec('SELECT MIN(deadline) as d FROM runs').toArray()[0] as { d: number | null };
    const pollAt = (this.kvGet<string[]>('orchRooms') ?? []).length ? (this.kvGet<number>('orchPollAt') ?? Date.now() + WORK_POLL_MS) : null;
    const stopAt = this.sql.exec('SELECT MIN(retry_at) as d FROM work_stops').toArray()[0]?.d;
    const createAt = this.sql.exec('SELECT MIN(retry_at) as d FROM work_creates').toArray()[0]?.d;
    const next = [row?.d ?? null, pollAt, stopAt, createAt].filter((v): v is number => typeof v === 'number');
    if (next.length) await this.ctx.storage.setAlarm(Math.min(...next));
  }

  async alarm(): Promise<void> {
    const now = Date.now();
    const recovery = this.recoverCreates(now);
    const due = this.sql.exec('SELECT payload FROM work_stops WHERE retry_at <= ? ORDER BY retry_at LIMIT 16', now).toArray();
    const cleanup = Promise.all(due.map(({ payload }) => this.attemptStop(JSON.parse(String(payload))).catch((error) => console.error('[orchestrate] stop failed', error))));
    const expired = this.sql.exec('SELECT * FROM runs WHERE deadline <= ?', now).toArray() as unknown as RunRow[];
    for (const run of expired) {
      this.sendAgentd({ type: 'run.cancel', runId: run.run_id });
      const stopping = this.room(run.conv_id)?.status === 'stopping';
      await this.completeRun(run.run_id, { status: stopping ? 'error' : 'timeout', text: '',
        error: stopping ? '중지 확인 시간이 지났습니다. 원격 실행 여부는 확인되지 않았습니다.' : '시간 안에 답이 오지 않아 중단했습니다.',
        usage: null, model: null, durationMs: 0 });
    }
    const pollAt = this.kvGet<number>('orchPollAt');
    if ((this.kvGet<string[]>('orchRooms') ?? []).length && (!pollAt || pollAt <= now)) {
      this.kvSet('orchPollAt', now + WORK_POLL_MS);
      await this.pollWorkDelegations().catch((error) => console.error('[orchestrate] poll failed', error instanceof Error ? error.message : error));
    }
    // Keep the link warm: agentd answers pings; a dead socket surfaces as close.
    this.sendAgentd({ type: 'ping', t: now });
    await Promise.all([cleanup, recovery]);
    await this.scheduleAlarm();
  }
}

function statusMessage(status: string, error: string | null): string {
  const base: Record<string, string> = {
    auth_required: '⚠️ 이 AI의 CLI가 서버에서 로그인되어 있지 않습니다. 설정 가이드의 로그인 단계를 진행해 주세요.',
    quota_exceeded: '⚠️ 구독 사용 한도에 도달했습니다. 유료 API로 자동 전환하지 않습니다. 한도가 풀린 뒤 다시 시도하세요.',
    timeout: '⏱️ 시간 안에 답이 오지 않아 중단했습니다.',
    canceled: '⏹️ 중지됨',
    offline: '⚠️ 에이전트 서버 연결이 끊겨 있습니다.',
    error: '⚠️ CLI 실행 중 오류가 발생했습니다.',
  };
  const text = base[status] ?? base.error;
  const detail = error?.trim();
  return detail && status !== 'canceled' && !text.includes(detail) ? `${text}\n\n> ${detail.slice(0, 500)}` : text;
}
