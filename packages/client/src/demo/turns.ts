import { hasFocusTime } from './support.js';
import {
  AGENT_KEYS, DEFAULT_AGENT_PROVIDER, DEFAULT_CHAT_SETTINGS, DEFAULT_WORK_ROOT, parseMentions,
  type AgentKey, type Message, type RoomSettings, type RoomTurnInput,
} from '@espera/shared';
import type { Room, RoomState } from '../services/agents.js';
import { scenarios } from './scenarios.js';
import { changeJob, createJob, iso, progress, uid, type Job } from './work.js';

export type DemoRoom = Room & { settings: RoomSettings };
export interface Thread {
  room: DemoRoom;
  history: Message[];
  turn?: Turn;
}
export interface Store { threads: Thread[]; jobs: Job[] }

interface Reply {
  id: string;
  agentKey: AgentKey;
  modelId: string;
  text: string;
  start: number;
}
interface Turn {
  maxTurns: number;
  replies: Reply[];
  report?: Reply;
  jobId?: string;
}

const duration = 1250;
const names = { claude: 'Claude', gemini: 'Gemini', gpt: 'GPT' };
export function defaultTitle(room: DemoRoom) {
  const participants = room.participants.map(a => names[a]).join(' · ');
  if (room.mode === 'direct') return `${participants}와 대화`;
  if (room.mode === 'orchestrate') {
    const lead = room.settings.conductor!;
    return `지휘: ${names[lead]} → ${room.participants.filter(a => a !== lead).map(a => names[a]).join(' · ')}`;
  }
  return `${room.mode === 'debate' ? '토론' : '그룹'}: ${participants}`;
}

export function startTurn(store: Store, thread: Thread, input: RoomTurnInput, now: number) {
  const { room } = thread;
  const { mode, settings, participants } = room;
  const mentions = (input.mentions.length ? input.mentions : parseMentions(input.content)).filter(a => AGENT_KEYS.includes(a));
  const scenario = scenarios.find(s => s.prompt.trim() === input.content.trim())
    ?? scenarios.find(s => s.mode === (mode === 'group' ? 'debate' : mode)) ?? scenarios[0];
  // Some single-speaker scenarios intentionally leave the other voices empty.
  const voice = (a: AgentKey) => scenario[a] || scenario.gpt || scenario.report;
  const choice = (key: AgentKey) => ({ ...settings.models[key], ...input.overrides?.[key] });
  const reply = (agentKey: AgentKey, text: string, start: number): Reply => ({
    id: uid(), agentKey, text, start, modelId: choice(agentKey).model || `demo-${agentKey}-standard`,
  });
  const userMessage: Message = { id: uid(), role: 'user', conversationId: room.id, content: input.content, createdAt: iso(now) };
  thread.history = [...roomView(store, thread, now).messages, userMessage];
  room.updatedAt = iso(now);
  let targets = participants;
  const turn: Turn = { maxTurns: 0, replies: [] };
  if (mode === 'orchestrate') {
    const lead = settings.conductor!;
    targets = [lead];
    turn.maxTurns = settings.maxRounds;
    const others = participants.filter(a => a !== lead);
    const worker = settings.allowWork ? (others.includes('claude') ? 'claude' : others[0]) : undefined;
    const delegatesAt = now + duration;
    const task = scenario.task;
    const cards = others.map(a => a === worker
      ? `<delegate to="${a}" kind="work">${task}</delegate>`
      : `<delegate to="${a}" kind="chat">${scenario.title}에 대한 검토 의견과 주의할 점을 정리해 주세요.</delegate>`);
    const plan = worker && lead === 'gpt' && worker === 'claude' && others.includes('gemini')
      ? scenario.plan : `${scenario.title}에 대해 ${others.map(a => names[a]).join(' · ')}에게 ${worker ? '작업' : '검토'}을 맡기고 결과를 종합하겠습니다.`;
    turn.replies.push(reply(lead, [plan, ...cards].join('\n\n'), now));
    if (worker) {
      const job = createJob({ agentKey: worker, prompt: task, cwd: `${DEFAULT_WORK_ROOT}/demo`, worktree: true,
        title: task.slice(0, 60), ...choice(worker) }, delegatesAt, voice(worker));
      store.jobs.unshift(job);
      turn.jobId = job.id;
    }
    for (const a of others) if (a !== worker) turn.replies.push(reply(a, voice(a), delegatesAt));
    const report = worker
      ? scenario.report
      : `**최종 보고 · 대화 검토**\n\n${voice(lead)}\n\n작업 실행 없이 검토 의견만 종합했습니다.`;
    turn.report = reply(lead, report, delegatesAt + (turn.replies.length > 1 ? duration : 0));
  } else if (mode === 'debate') {
    targets = mentions.filter(a => participants.includes(a)).slice(0, 1);
    const first = Math.max(0, participants.indexOf(targets[0]));
    targets = [participants[first]];
    turn.maxTurns = input.maxTurns ?? DEFAULT_CHAT_SETTINGS.defaultMaxTurns;
    for (let i = 0; i < turn.maxTurns; i++) {
      const a = participants[(first + i) % participants.length];
      const text = i < participants.length ? voice(a) : i === turn.maxTurns - 1 ? scenario.report
        : `**${names[participants[(first + i - 1) % participants.length]]}의 의견에 덧붙이면**\n\n${i % 2 ? scenario.plan : scenario.task}`;
      turn.replies.push(reply(a, text, now + i * duration));
    }
  } else {
    if (mode === 'group' && mentions.length) {
      targets = [...new Set(mentions)];
      room.participants = [...new Set([...participants, ...targets])];
    }
    turn.maxTurns = targets.length;
    const applyFocus = mode === 'direct' && scenario.mode === mode && hasFocusTime();
    turn.replies = targets.map((a, i) => reply(a, applyFocus && a === 'gpt' ? scenario.report : voice(a),
      now + (input.replyStyle === 'parallel' ? 0 : i * duration)));
  }
  thread.turn = turn;
  return { ok: true, userMessage, maxTurns: turn.maxTurns, targets };
}

// Timestamps, not timer callbacks, determine the exact visible prefix. Replaying a
// turn after sleep or reload produces stable message IDs and never repeats work.
function renderReply(reply: Reply, conversationId: string, now: number): Message {
  const { id, start, text, agentKey, modelId } = reply;
  const elapsed = Math.max(0, now - start);
  const done = elapsed >= duration;
  const chars = Array.from(text);
  return { id, conversationId, role: 'assistant', agentKey, modelId, providerId: DEFAULT_AGENT_PROVIDER[agentKey],
    createdAt: iso(start), runStatus: done ? 'ok' : 'running',
    content: done ? text : chars.slice(0, Math.floor(chars.length * elapsed / duration)).join('') };
}

function workNote(job: Job, conversationId: string, now: number): Message {
  const task = job.assignments[0];
  const step = progress(task, now);
  return { id: job.id, role: 'assistant', agentKey: job.input.agentKey, conversationId, createdAt: iso(task.start),
    runStatus: step.phase === 'done' ? 'ok' : step.phase === 'canceled' ? 'canceled' : 'work_running',
    content: `🛠 ${step.text}\n\n${step.phase === 'done' ? job.result : task.prompt}\n\n[작업 열기](#/work/${job.id})` };
}

export function roomView(store: Store, thread: Thread, now: number) {
  const { room, turn, history } = thread;
  const state: RoomState = { status: 'idle', turnsDone: 0, maxTurns: turn?.maxTurns ?? 0, pending: [] };
  const messages = history.slice();
  if (!turn) return { room, state, messages };
  const job = turn.jobId ? store.jobs.find(j => j.id === turn.jobId) : undefined;
  const work = job && progress(job.assignments[0], now);
  const waiting = work && work.phase !== 'done' && work.phase !== 'canceled';
  const replies = turn.replies.slice();
  if (turn.report && !waiting) {
    const start = Math.max(turn.report.start, work?.at ?? 0);
    const text = work?.phase === 'canceled' ? `**최종 보고**\n\n${work.text} 변경 사항을 적용하지 않고 여기서 마칩니다.` : turn.report.text;
    replies.push({ ...turn.report, start, text });
  }
  for (const r of replies) {
    if (r.start > now) continue;
    const msg = renderReply(r, room.id, now);
    messages.push(msg);
    if (msg.runStatus === 'running') state.pending.push(r.agentKey);
    else state.turnsDone++;
    if (job && r === replies[0] && now >= job.assignments[0].start) messages.push(workNote(job, room.id, now));
  }
  if (waiting || state.turnsDone < replies.length) state.status = 'running';
  if (turn.report) {
    state.turnsDone = 1;
    const phase = now < replies[0].start + duration ? 'conduct' : !waiting && now >= turn.report.start ? 'final' : 'delegates';
    if (state.status === 'running') state.orchestration = { phase, maxRounds: turn.maxTurns, round: 1, waitingWork: phase === 'delegates' && waiting ? 1 : 0 };
  }
  return { room, state, messages };
}

export function stopTurn(store: Store, thread: Thread, now: number) {
  const { state, messages } = roomView(store, thread, now);
  if (state.status === 'idle') return 0;
  const job = store.jobs.find(j => j.id === thread.turn?.jobId);
  if (job && job.assignments[0].start > now) store.jobs.splice(store.jobs.indexOf(job), 1);
  else if (job && state.orchestration?.waitingWork) changeJob(job, 'stop', null, now);
  thread.history = messages.map(m => {
    if (m.runStatus === 'work_running' && job) return workNote(job, thread.room.id, now);
    return m.runStatus === 'running' ? { ...m, runStatus: 'canceled' } : m;
  });
  thread.turn = undefined;
  thread.room.updatedAt = iso(now);
  return state.pending.length + (state.orchestration?.waitingWork ?? 0);
}
