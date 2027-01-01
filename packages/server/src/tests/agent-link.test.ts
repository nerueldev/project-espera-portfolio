import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { afterEach, expect, it, vi } from 'vitest';
import { AgentLink, type TurnPlan } from '../agents/link-do.js';
import { WORK_DELEGATION_TIMEOUT_MS, WORK_POLL_MS } from '../agents/orchestrate.js';
import { RoomRepository } from '../agents/rooms.js';
import { UserRepository } from '../db/repositories/user.repo.js';
import { createTestDatabase } from '../test-utils/test-db.js';

// Only the Worker runtime and remote services are simulated. Run the actual
// message/RPC handlers and retain the same SQLite databases across DO restarts.
vi.mock('cloudflare:workers', () => ({
  DurableObject: class {
    constructor(public ctx: unknown, public env: unknown) {}
  },
}));

const delegate = '<delegate to="claude" kind="work">check tests</delegate>';
const databases: DatabaseSync[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  for (const db of databases.splice(0)) db.close();
});

async function setup() {
  const db = await createTestDatabase();
  const userId = 'owner';
  await new UserRepository(db).ensureUser(userId);
  const rooms = new RoomRepository(db);
  const room = await rooms.create(userId, { mode: 'orchestrate', participants: ['gpt', 'claude', 'gemini'] });
  const sql = new DatabaseSync(':memory:');
  databases.push(sql);
  let now = Date.now();
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  vi.stubGlobal('WebSocketRequestResponsePair', class {});
  const extract = vi.fn(async (_model: string, _input: unknown) => ({ response: '[]' }));
  const pending: Promise<unknown>[] = [];
  const runs: string[] = [];
  const methods: string[] = [];
  const canceled: string[] = [];
  let delegationId: string | undefined;
  const remote = {
    online: true, stopFails: false, sendFails: false, status: 'running', permissions: [] as string[],
    create: async () => ({ agentId: 'job' }),
    get: async () => ({ agent: { id: 'job', status: remote.status, pendingPermissions: remote.permissions } }),
  };
  let link: AgentLink;
  const socket = {
    readyState: WebSocket.OPEN, deserializeAttachment: () => 0,
    send(raw: string) {
      const msg = JSON.parse(raw);
      if (msg.type === 'run.start') runs.push(msg.runId);
      if (msg.type === 'run.cancel') canceled.push(msg.runId);
      if (msg.type !== 'rpc') return;
      methods.push(msg.method);
      if (msg.method === 'work.create') delegationId = msg.params.delegationId;
      const result = msg.method === 'work.create' ? remote.create()
        : msg.method === 'work.findDelegation' ? Promise.resolve({ agentId: delegationId && msg.params.delegationId === delegationId ? 'job' : null })
        : msg.method === 'work.get' ? remote.get()
        : (msg.method === 'work.send' ? remote.sendFails : remote.stopFails) ? Promise.reject(new Error('RPC failed')) : Promise.resolve({ ok: true });
      const respond = (ok: boolean, value: unknown) => link.webSocketMessage(socket as unknown as WebSocket,
        JSON.stringify({ type: 'rpc.result', id: msg.id, ok, ...(ok ? { result: value } : { error: String(value) }) }));
      void result.then(value => respond(true, value), error => respond(false, error));
    },
  };
  const setAlarm = vi.fn(async (_when: number) => {});
  const ctx = {
    storage: { sql: { exec(query: string, ...args: SQLInputValue[]) {
      const rows = sql.prepare(query).all(...args);
      return { toArray: () => rows, [Symbol.iterator]: () => rows.values() };
    } }, setAlarm },
    waitUntil: (task: Promise<unknown>) => pending.push(task),
    getWebSockets: () => remote.online ? [socket] : [],
    setWebSocketAutoResponse() {},
  };
  function restart() {
    link = new AgentLink(ctx as unknown as DurableObjectState, { DB: db, AI: { run: extract }, ESPERA_EXTRACTION_MODEL: 'test' });
  }
  restart();
  const request = (action: string, body?: unknown) => link.fetch(new Request('https://local/rooms/' + room.id + '/' + action,
    { method: action === 'state' ? 'GET' : 'POST', body: JSON.stringify(body) }));
  async function start() {
    const user = await rooms.addUser(room.id, 'review this project');
    const plan: TurnPlan = {
      userId, conversationId: room.id, mode: 'orchestrate', participants: room.participants,
      targets: ['gpt'], replyStyle: 'sequential', maxTurns: 1, timeoutMs: 30000,
      memoryExtraction: true, userMessageId: user.id, overrides: {},
      orchestration: { conductor: 'gpt', allowWork: true, maxRounds: 1 },
    };
    expect((await request('turn', plan)).status).toBe(200);
  }
  await start();
  return {
    runs, canceled, methods, remote, restart, setAlarm, extract, start,
    hello: () => link.webSocketMessage(socket as unknown as WebSocket, JSON.stringify({
      type: 'hello', protocol: 1, agentdVersion: 'test', providers: [], metrics: null,
      paseo: { connected: true, version: null, error: null },
    })),
    followUp: () => link.fetch(new Request('https://local/rpc', {
      method: 'POST', body: JSON.stringify({ method: 'work.send', params: { agentId: 'job', text: 'new task' } }),
    })),
    async finish(text: string, runId = runs.at(-1)) {
      await link.webSocketMessage(socket as unknown as WebSocket, JSON.stringify({
        type: 'run.result', runId, text, status: 'ok', usage: null, effort: null, error: null, model: null, durationMs: 1,
      }));
      await Promise.all(pending);
    },
    async tick(ms = WORK_POLL_MS) {
      now += ms;
      const deadline = setAlarm.mock.calls.at(-1)?.[0];
      if (deadline !== undefined && deadline <= now) {
        setAlarm.mockClear();
        await link.alarm();
      }
    },
    async stop() {
      const response = await request('stop');
      expect(response.ok).toBe(true);
      await Promise.all(pending);
    },
    state: async () => (await request('state')).json() as Promise<{ status: string; orchestration: { waitingWork: number } | null }>,
    forget: async (id = userId) => {
      const response = await link.fetch(new Request('https://local/forget', { method: 'POST', body: JSON.stringify({ userId: id }) }));
      await Promise.all(pending);
      return response.json();
    },
    rows: (table: string) => sql.prepare('SELECT * FROM ' + table).all(),
    notes: async () => (await rooms.messages(room.id)).filter(m => m.agentKey === 'claude'),
  };
}

it('does not leave a chat stuck when the cancel response never arrives', async () => {
  const h = await setup();
  await h.stop();
  expect((await h.state()).status).toBe('stopping');
  await h.tick(15_000);
  expect((await h.state()).status).toBe('idle');
  await h.start();
  await h.finish('late result', h.runs[0]);
  expect((await h.state()).status).toBe('running');
  expect(h.extract).not.toHaveBeenCalled();
});

it('locates an unacknowledged creation after eviction without replaying it', async () => {
  const h = await setup();
  h.remote.create = async () => { throw new Error('agent_server_timeout'); };
  await h.finish(delegate);
  await h.finish('could not verify');
  h.restart();
  await h.tick(3 * WORK_POLL_MS);
  expect(h.methods).toEqual(['work.create', 'work.findDelegation', 'work.get', 'work.stop']);
  expect((await h.state()).status).toBe('idle');
});

it('does not lose the deadline when work.get stays offline across a restart', async () => {
  const h = await setup();
  await h.finish(delegate);
  h.remote.online = false;
  h.restart();
  await h.tick(WORK_DELEGATION_TIMEOUT_MS - 1);
  expect((await h.state()).orchestration?.waitingWork).toBe(1);
  await h.tick();
  expect((await h.state()).status).toBe('idle');
  expect((await h.notes())[0].runStatus).toBe('error');
  expect((await h.notes())[0].content).toMatch(/시간|기한/);
});

it('records failed cancellation, then reconciles after restart without blocking the next turn', async () => {
  const h = await setup();
  await h.finish(delegate);
  h.remote.stopFails = true;
  await h.stop();
  h.remote.sendFails = true;
  expect((await h.followUp()).status).toBe(502);
  expect((await h.notes())[0].runStatus).not.toBe('canceled');
  expect((await h.state()).status).toBe('idle');
  h.restart();
  await h.start();
  await h.finish('new request finished');
  h.remote.stopFails = false;
  await h.tick(5 * WORK_POLL_MS);
  expect(h.methods.filter(method => method === 'work.stop').length).toBeGreaterThan(1);
  h.remote.status = 'idle';
  await h.tick(10 * WORK_POLL_MS);
  expect((await h.notes())[0].runStatus).toBe('canceled');
  expect(h.runs).toHaveLength(2);
});

it('does not claim a remote cancellation while the agent still runs', async () => {
  const h = await setup();
  await h.finish(delegate);
  await h.stop();
  expect((await h.notes())[0].runStatus).not.toBe('canceled');
  expect(h.methods).toContain('work.stop');
  await h.tick();
  expect(h.methods.filter(m => m === 'work.stop')).toHaveLength(1);
  expect((await h.notes())[0].runStatus).not.toBe('canceled');
});

it('rechecks pending stops on agentd hello instead of waiting through backoff', async () => {
  const h = await setup();
  await h.finish(delegate);
  h.remote.online = false;
  await h.stop();
  await h.tick();
  h.restart();
  h.remote.online = true;
  await h.hello();
  const alarm = h.setAlarm.mock.calls.at(-1)![0];
  expect(alarm - Date.now()).toBeLessThanOrEqual(1000);
  await h.tick(1000);
  expect(h.methods.slice(-2)).toEqual(['work.get', 'work.stop']);
  h.remote.status = 'idle';
  await h.tick(5 * WORK_POLL_MS);
  expect((await h.notes())[0].runStatus).toBe('canceled');
});

it('cleans up a late creation without starting the next delegation', async () => {
  const h = await setup();
  let release!: (result: { agentId: string }) => void;
  let creates = 0;
  h.remote.create = async () => creates++ ? { agentId: 'second' } : new Promise<{ agentId: string }>(resolve => { release = resolve; });
  const creating = h.finish(delegate + '<delegate to="gemini" kind="work">second</delegate>');
  await vi.waitFor(() => expect(release).toBeDefined());
  await h.stop();
  await h.start();
  release({ agentId: 'job' });
  await creating;
  expect(h.methods.filter(method => method === 'work.create')).toHaveLength(1);
  expect(h.methods).toContain('work.stop');
  expect((await h.state()).orchestration?.waitingWork).toBe(0);
  expect(h.runs).toHaveLength(2);
  await h.finish('second turn complete');
  expect((await h.state()).status).toBe('idle');
});

it('ignores a delayed work.get when the next turn has already started', async () => {
  const h = await setup();
  await h.finish(delegate);
  let release!: (info: Awaited<ReturnType<typeof h.remote.get>>) => void;
  const oldSnapshot = await h.remote.get();
  h.remote.get = () => new Promise(resolve => { release = resolve; });
  const polling = h.tick();
  await vi.waitFor(() => expect(release).toBeDefined());
  await h.stop();
  await h.start();
  release({ agent: { ...oldSnapshot.agent, status: 'idle' } });
  await polling;
  expect((await h.state()).orchestration?.waitingWork).toBe(0);
  expect(h.runs).toHaveLength(2);
  expect((await h.notes())[0].runStatus).not.toBe('ok');
});

it('does not stop a new instruction sent to an old work agent after reconciliation', async () => {
  const h = await setup();
  await h.finish(delegate);
  await h.stop();
  h.remote.status = 'idle';
  expect((await h.followUp()).ok).toBe(true);
  h.remote.status = 'running';
  h.restart();
  await h.tick(5 * WORK_POLL_MS);
  expect(h.methods.filter(m => m === 'work.stop')).toHaveLength(1);
});

it('extracts only the conductor answer when no delegates are needed', async () => {
  const h = await setup();
  await h.finish('self-contained answer');
  expect(h.extract).toHaveBeenCalledTimes(1);
  expect((await h.state()).status).toBe('idle');
});

it('waits for approval and extracts memory once from the final conductor report, even on replay', async () => {
  const h = await setup();
  await h.finish(delegate);
  h.remote.status = 'idle';
  h.remote.permissions = ['approval'];
  await h.tick();
  expect(h.runs).toHaveLength(1);
  expect(h.extract).not.toHaveBeenCalled();
  h.remote.permissions = [];
  await h.tick();
  expect(h.runs).toHaveLength(2);
  await h.finish('final report');
  await h.finish('replay');
  expect(h.extract).toHaveBeenCalledTimes(1);
  expect(JSON.stringify(h.extract.mock.calls)).toContain('final report');
  expect((await h.state()).status).toBe('idle');
});

it('forgets a deleted user: cancels the turn, ignores its late result and keeps nothing', async () => {
  const h = await setup();
  expect(await h.forget('someone-else')).toEqual({ ok: true, rooms: 0 });
  expect(h.rows('rooms')).toHaveLength(1);
  expect(await h.forget()).toEqual({ ok: true, rooms: 1 });
  expect(h.canceled).toEqual(h.runs);
  await h.finish('late result', h.runs[0]);
  for (const table of ['rooms', 'runs', 'seq', 'work_stops', 'work_creates']) expect(h.rows(table), table).toEqual([]);
  expect(h.rows('kv').filter((row) => String(row.k).startsWith('orch:'))).toEqual([]);
  expect(h.extract).not.toHaveBeenCalled();
});

it('still stops delegated work of a deleted user, without keeping what the work was about', async () => {
  const h = await setup();
  await h.finish(delegate);
  h.remote.stopFails = true;
  await h.forget();
  expect(h.methods).toContain('work.stop');
  expect(h.rows('work_stops')).toHaveLength(1);
  expect(JSON.stringify([...h.rows('work_stops'), ...h.rows('kv')])).not.toContain('check tests');
  h.restart();
  h.remote.stopFails = false;
  await h.tick(5 * WORK_POLL_MS);
  h.remote.status = 'idle';
  await h.tick(10 * WORK_POLL_MS);
  for (const table of ['rooms', 'runs', 'seq', 'work_stops', 'work_creates']) expect(h.rows(table), table).toEqual([]);
});

it('drops the title of work whose creation was still waiting when the user was deleted', async () => {
  const h = await setup();
  let release!: (value: { agentId: string }) => void;
  h.remote.create = () => new Promise((resolve) => { release = resolve; });
  const finishing = h.finish(delegate);
  await vi.waitFor(() => expect(h.methods).toContain('work.create'));
  expect(JSON.stringify(h.rows('work_creates'))).toContain('check tests');
  h.remote.stopFails = true;
  await h.forget();
  release({ agentId: 'job' });
  await finishing;
  expect(h.methods).toContain('work.stop');
  expect(h.rows('work_stops')).toHaveLength(1);
  expect(JSON.stringify([...h.rows('work_stops'), ...h.rows('work_creates'), ...h.rows('kv')])).not.toContain('check tests');
});
