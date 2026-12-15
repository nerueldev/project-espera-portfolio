import { AGENT_KEYS, DEFAULT_AGENT_PROVIDER, WorkPermissionSchema, WorkSendSchema, type WorkCreateInput } from '@espera/shared';
import type { TimelineItem, WorkAgent, WorkProvider } from '../services/agents.js';

export const iso = (at: number) => new Date(at).toISOString();
export const uid = () => crypto.randomUUID();
export const providers: WorkProvider[] = AGENT_KEYS.map(key => ({
  provider: DEFAULT_AGENT_PROVIDER[key], available: true, error: null,
  models: ['standard', 'fast'].map((name, i) => ({
    id: `demo-${key}-${name}`, label: `Demo · ${name}`, isDefault: i === 0,
    efforts: ['low', 'medium', 'high'].map(id => ({ id, label: id })),
  })),
  modes: [{ id: 'default', label: '승인 요청 (데모)' }],
}));

// Only the initial assignment belongs to the room. Later instructions in WorkView
// have their own lifecycle and cannot reopen an already reported delegation.
interface Assignment {
  start: number;
  prompt: string;
  requestId: string;
  approved?: number;
  canceled?: { at: number; reason: '거부' | '중지' | '보관' };
  instructions: string[];
}

export interface Job {
  id: string;
  input: WorkCreateInput;
  assignments: Assignment[];
  archived?: number;
  updated: number;
  result: string;
}

function assignment(prompt: string, start: number): Assignment {
  return { start, prompt, requestId: uid(), instructions: [] };
}

export function createJob(input: WorkCreateInput, start: number, result = '요청하신 변경과 검증을 시뮬레이션했습니다. 실제 파일은 변경하지 않았습니다.'): Job {
  return { id: uid(), input, assignments: [assignment(input.prompt, start)], updated: start, result };
}

export function progress(task: Assignment, now: number) {
  const ready = task.start + 550;
  if (task.canceled) return { phase: 'canceled', at: task.canceled.at, text: `작업이 ${task.canceled.reason}되었습니다.` } as const;
  if (task.approved !== undefined) {
    const end = task.approved + 1450;
    return now >= end
      ? { phase: 'done', at: end, text: '작업 완료' } as const
      : { phase: 'running', at: task.approved, text: '승인됨 · 변경 사항을 검증하고 있습니다.' } as const;
  }
  return now >= ready
    ? { phase: 'waiting', at: ready, text: '승인 대기 · 작업을 열어 허용하거나 거부하세요.' } as const
    : { phase: 'preparing', at: task.start, text: '작업 범위를 확인하고 있습니다.' } as const;
}

export function jobView(job: Job, now: number) {
  const { input, assignments, id } = job;
  const current = assignments.at(-1)!;
  const step = progress(current, now);
  const agent: WorkAgent = {
    id, title: input.title || input.prompt.slice(0, 60), cwd: input.cwd,
    provider: DEFAULT_AGENT_PROVIDER[input.agentKey], model: input.model || `demo-${input.agentKey}-standard`,
    labels: { agent: input.agentKey }, lastError: null,
    createdAt: iso(assignments[0].start), updatedAt: iso(Math.max(job.updated, step.at)),
    archivedAt: job.archived === undefined ? null : iso(job.archived),
    status: job.archived !== undefined ? 'closed' : ['done', 'canceled'].includes(step.phase) ? 'idle' : 'running',
    pendingPermissions: step.phase === 'waiting' ? [{
      id: current.requestId, name: 'demo.apply', title: '변경 적용 및 검증',
      description: '데모에서만 실행됩니다. 실제 파일이나 명령에는 영향을 주지 않습니다.', input: current.prompt,
    }] : [],
  };
  const timeline: TimelineItem[] = [];
  for (const task of assignments) {
    const state = progress(task, now);
    timeline.push({ type: 'user_message', text: task.prompt });
    for (const text of task.instructions) timeline.push({ type: 'user_message', text });
    timeline.push({ type: 'tool_call', name: '변경 적용 및 검증 (데모)', status: state.text, detail: input.cwd });
    if (state.phase === 'done') timeline.push({ type: 'assistant_message', text: task === assignments[0] ? job.result : '추가 지시를 반영해 다시 검증했습니다. (데모)' });
    if (state.phase === 'canceled') timeline.push({ type: 'assistant_message', text: state.text });
  }
  return { agent, timeline };
}

export function changeJob(job: Job, action: string, body: unknown, now: number): string | null {
  if (job.archived !== undefined) return 'work_archived';
  const task = job.assignments.at(-1)!;
  const step = progress(task, now);
  const finished = step.phase === 'done' || step.phase === 'canceled';
  if (action === 'permission') {
    const parsed = WorkPermissionSchema.safeParse(body);
    if (!parsed.success) return 'invalid_permission';
    if (step.phase !== 'waiting' || parsed.data.requestId !== task.requestId) return 'permission_not_pending';
    if (parsed.data.decision === 'allow') task.approved = now;
    else task.canceled = { at: now, reason: '거부' };
  } else if (action === 'send') {
    const parsed = WorkSendSchema.safeParse(body);
    if (!parsed.success || !parsed.data.text.trim()) return 'invalid_instruction';
    if (finished) job.assignments.push(assignment(parsed.data.text, now));
    else task.instructions.push(parsed.data.text);
  } else {
    if (action === 'archive') job.archived = now;
    if (!finished) task.canceled = { at: now, reason: action === 'archive' ? '보관' : '중지' };
  }
  job.updated = now;
  return null;
}
