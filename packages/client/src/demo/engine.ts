import {
  AGENT_KEYS, CreateRoomSchema, RoomSettingsPatchSchema, RoomSettingsSchema, RoomTurnSchema, WorkCreateSchema,
  type AgentKey, type Message, type RoomStreamEvent,
} from '@espera/shared';
import { demoStore } from './storage.js';
import { defaultTitle, roomView, startTurn, stopTurn, type DemoRoom, type Store, type Thread } from './turns.js';
import { changeJob, createJob, iso, jobView, progress, providers, uid, type Job } from './work.js';

const key = 'espera_demo_engine_v1';
const text = (value: unknown): value is string => typeof value === 'string';
// Leave room for progress() to add the completion delay before formatting ISO dates.
const time = (value: number) => Number.isFinite(value) && Math.abs(value) <= 8.64e15 - 1450;

function validJob(job: Job) {
  return text(job?.id) && text(job.result) && time(job.updated) && (job.archived === undefined || time(job.archived))
    && WorkCreateSchema.safeParse(job.input).success && Array.isArray(job.assignments) && job.assignments.length > 0
    && job.assignments.every(a => time(a?.start) && text(a.prompt) && text(a.requestId)
      && Array.isArray(a.instructions) && a.instructions.every(text)
      && (a.approved === undefined || time(a.approved))
      && (a.canceled === undefined || (time(a.canceled?.at) && text(a.canceled.reason))));
}

function validReply(reply: NonNullable<Thread['turn']>['replies'][number]) {
  return text(reply?.id) && AGENT_KEYS.includes(reply.agentKey) && text(reply.modelId) && text(reply.text) && time(reply.start);
}

function validMessage(m: Message) {
  return text(m?.id) && text(m.conversationId) && text(m.content) && text(m.createdAt)
    && ['user', 'assistant', 'system'].includes(m.role) && (m.agentKey == null || AGENT_KEYS.includes(m.agentKey as AgentKey))
    && (m.modelId === undefined || text(m.modelId)) && (m.providerId === undefined || text(m.providerId))
    && (m.runStatus == null || ['ok', 'running', 'work_running', 'canceled'].includes(m.runStatus));
}

function validThread(thread: Thread) {
  const room = thread?.room;
  if (!text(room?.id) || !text(room.title) || !text(room.createdAt) || !text(room.updatedAt)
    || !CreateRoomSchema.safeParse(room).success || !Array.isArray(thread.history) || !thread.history.every(validMessage)) return false;
  const settings = RoomSettingsSchema.safeParse(room.settings);
  if (!settings.success || (room.mode === 'orchestrate' && !settings.data.conductor)) return false;
  room.settings = settings.data;
  const turn = thread.turn;
  return turn === undefined || (Number.isSafeInteger(turn?.maxTurns) && Array.isArray(turn.replies) && turn.replies.length > 0
    && turn.replies.every(validReply) && (turn.report === undefined || validReply(turn.report))
    && (turn.jobId === undefined || text(turn.jobId)));
}

const { load, save: persist } = demoStore<Store>(key, () => ({ threads: [], jobs: [] }), data => ({
  threads: Array.isArray(data?.threads) ? data.threads.filter(validThread) : [],
  jobs: Array.isArray(data?.jobs) ? data.jobs.filter(validJob) : [],
}));

function save(store: Store, data: unknown, status = 200) {
  persist(store);
  refresh(store);
  return Response.json(data, { status });
}

const error = (error: string, status = 400) => Response.json({ error }, { status });

function editRoom(body: any, now: number, prior?: DemoRoom): DemoRoom | null {
  const patch = RoomSettingsPatchSchema.safeParse(body?.settings ?? {});
  if (!patch.success) return null;
  const models = { ...prior?.settings.models };
  for (const a of AGENT_KEYS) {
    const pick = patch.data.models?.[a];
    if (pick === undefined) continue;
    if (pick?.model || pick?.effort) models[a] = pick;
    else delete models[a];
  }
  const parsed = CreateRoomSchema.safeParse({ ...prior, ...body, mode: prior?.mode ?? body?.mode,
    settings: { ...prior?.settings, ...patch.data, models } });
  if (!parsed.success) return null;
  const { mode, participants, projectId, title } = parsed.data;
  if (prior && mode === 'direct' && participants[0] !== prior.participants[0]) return null;
  const settings = RoomSettingsSchema.parse(parsed.data.settings);
  if (mode === 'orchestrate') {
    if (!settings.conductor || !participants.includes(settings.conductor)) settings.conductor = participants.includes('gpt') ? 'gpt' : participants[0];
  }
  else delete settings.conductor;
  const room: DemoRoom = { id: prior?.id ?? uid(), mode, participants, settings, projectId: projectId ?? null,
    title: title?.trim() || prior?.title || '', createdAt: prior?.createdAt ?? iso(now), updatedAt: iso(now) };
  room.title ||= defaultTitle(room);
  return room;
}

function workList(store: Store, now: number) {
  const jobs = store.jobs.filter(j => j.assignments[0].start <= now);
  const agents = jobs.map(job => jobView(job, now).agent);
  const tasks = jobs.map(({ id, input }, i) => ({ id, agentKey: input.agentKey, prompt: input.prompt, cwd: input.cwd,
    title: agents[i].title, createdAt: agents[i].createdAt, lastStatus: agents[i].archivedAt ? 'archived' : agents[i].status }));
  return { agents, tasks, serverError: null };
}

export function demoRequest(method: string, url: URL, body: any): Response | null {
  const path = url.pathname;
  const now = Date.now();
  if (path === '/api/rooms') {
    const store = load();
    if (method === 'GET') {
      const rooms = store.threads.map(({ room: { settings, ...room } }) => room).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
      return Response.json({ rooms });
    }
    if (method !== 'POST') return null;
    const room = editRoom(body, now);
    if (!room) return error('invalid_room');
    store.threads.unshift({ room, history: [] });
    return save(store, { room }, 201);
  }

  const deletion = method === 'DELETE' && /^\/api\/conversations\/([^/]+)$/.exec(path);
  const roomPath = deletion || /^\/api\/rooms\/([^/]+)(?:\/(turns|stop))?$/.exec(path);
  if (roomPath) {
    const [, id, action] = roomPath;
    if (!deletion && !(action ? method === 'POST' : method === 'GET' || method === 'PATCH')) return null;
    const store = load();
    const thread = store.threads.find(t => t.room.id === id);
    if (!thread) return error('room_not_found', 404);
    if (deletion) {
      stopTurn(store, thread, now);
      store.threads.splice(store.threads.indexOf(thread), 1);
      return save(store, { ok: true });
    }
    if (method === 'GET') {
      // A reload must not get ahead of the stream cursor: RoomScreen appends
      // the next delta to the content returned by this snapshot.
      if (listeners.size) refresh(store, now);
      return Response.json(roomView(store, thread, now));
    }
    if (method === 'PATCH') {
      const room = editRoom(body, now, thread.room);
      if (!room) return error('invalid_room');
      thread.room = room;
      return save(store, { room });
    }
    if (action === 'stop') return save(store, { ok: true, canceled: stopTurn(store, thread, now) });
    const parsed = RoomTurnSchema.safeParse(body);
    if (!parsed.success || !parsed.data.content.trim()) return error('invalid_turn');
    if (thread.room.mode === 'debate' && thread.room.participants.length < 2) return error('debate_needs_two');
    if (roomView(store, thread, now).state.status !== 'idle') return error('room_busy', 409);
    return save(store, startTurn(store, thread, parsed.data, now), 202);
  }

  if (path === '/api/work') {
    const store = load();
    if (method === 'GET') return Response.json(workList(store, now));
    if (method !== 'POST') return null;
    const parsed = WorkCreateSchema.safeParse(body);
    if (!parsed.success || !parsed.data.prompt.trim()) return error('invalid_work');
    const job = createJob(parsed.data, now);
    store.jobs.unshift(job);
    return save(store, { agentId: job.id }, 201);
  }
  if (path === '/api/work/providers') return method === 'GET' ? Response.json({ providers }) : null;
  if (path === '/api/work/pair') return method === 'POST' ? Response.json({ demo: true, message: '데모에서는 기기를 연결하지 않습니다.' }) : null;
  if (path === '/api/work/stream') return null;
  const workPath = /^\/api\/work\/([^/]+)(?:\/(send|permission|stop|archive))?$/.exec(path);
  if (!workPath) return null;
  const [, id, action] = workPath;
  if (method !== (action ? 'POST' : 'GET')) return null;
  const store = load();
  const job = store.jobs.find(j => j.id === id && j.assignments[0].start <= now);
  if (!job) return error('work_not_found', 404);
  if (!action) return Response.json(jobView(job, now));
  const issue = changeJob(job, action, body, now);
  return issue ? error(issue, issue.startsWith('invalid') ? 400 : 409) : save(store, { ok: true });
}

type Emit = (event: string, data: unknown) => void;
type Listener = (store: Store, now: number) => boolean;
const listeners = new Set<Listener>();
let timer: ReturnType<typeof setTimeout> | undefined;

// Work links open a second tab. Both tabs render from the same persisted plan;
// only explicit user actions write storage. Waiting for permission has no timer.
function refresh(store = load(), now = Date.now()) {
  clearTimeout(timer);
  let active = false;
  for (const listener of listeners) if (listener(store, now)) active = true;
  if (active) timer = setTimeout(refresh, 70);
}

function storageChanged(event: StorageEvent) {
  if (event.key === key || event.key === null) refresh();
}

function workListener(emit: Emit): Listener {
  let last: string | undefined;
  return (store, now) => {
    let active = false;
    const version = store.jobs.map(job => {
      const task = job.assignments.at(-1)!;
      const phase = now < task.start ? 'scheduled' : progress(task, now).phase;
      if (phase === 'scheduled' || phase === 'preparing' || phase === 'running') active = true;
      return [job.id, job.updated, phase, task.instructions.length, job.archived];
    });
    const stamp = JSON.stringify(version);
    if (last === undefined) emit('hello', { connected: true });
    if (stamp !== last) {
      last = stamp;
      emit('work', workList(store, now));
    }
    return active;
  };
}

function roomListener(id: string, emit: Emit): Listener {
  let previous: Map<string, Message> | undefined;
  let lastState = '';
  let seq = 0;
  function send(event: RoomStreamEvent) { emit(event.type, event); }
  return (store, now) => {
    const thread = store.threads.find(t => t.room.id === id);
    if (!thread) return false;
    const { state, messages } = roomView(store, thread, now);
    const stamp = JSON.stringify(state);
    if (!previous) send({ type: 'room.state', seq: seq++, ...state });
    for (const message of messages) {
      const before = previous?.get(message.id);
      const running = message.runStatus === 'running';
      const agentKey = message.agentKey as AgentKey;
      const run = { runId: message.id, messageId: message.id, agentKey };
      if (!previous) {
        if (running) emit('turn.snapshot', { type: 'turn.snapshot', seq: seq++, ...run, text: message.content });
        continue;
      }
      if (before && before.runStatus === message.runStatus && before.content === message.content) continue;
      const streamed = before?.runStatus === 'running' || (!before && message.role === 'assistant' && !message.content.startsWith('🛠'));
      if (streamed) {
        if (!before) send({ type: 'turn.queued', seq: seq++, ...run });
        const text = message.content.slice(before?.content.length ?? 0);
        if (text) send({ type: 'turn.delta', seq: seq++, ...run, text });
        if (!running) send({ type: 'turn.done', seq: seq++, ...run, status: message.runStatus ?? 'ok', error: null });
      }
      if (!running) send({ type: 'room.message', seq: seq++, message });
    }
    if (previous && stamp !== lastState) send({ type: 'room.state', seq: seq++, ...state });
    previous = new Map(messages.map(m => [m.id, m]));
    lastState = stamp;
    if (state.pending.length) return true;
    if (!state.orchestration?.waitingWork) return false;
    const job = store.jobs.find(j => j.id === thread.turn?.jobId);
    return !!job && progress(job.assignments[0], now).phase !== 'waiting';
  };
}

export function subscribe(path: string, emit: Emit): () => void {
  const match = /^\/api\/rooms\/([^/]+)\/stream$/.exec(path);
  const listener = match ? roomListener(match[1], emit) : path === '/api/work/stream' ? workListener(emit) : null;
  if (!listener) return () => {};
  if (!listeners.size && typeof window !== 'undefined') window.addEventListener('storage', storageChanged);
  listeners.add(listener);
  refresh();
  return () => {
    listeners.delete(listener);
    if (!listeners.size) {
      clearTimeout(timer);
      if (typeof window !== 'undefined') window.removeEventListener('storage', storageChanged);
    }
  };
}

export function roomForJob(id: string) {
  return load().threads.find(t => t.turn?.jobId === id || t.history.some(m => m.id === id))?.room.id;
}
