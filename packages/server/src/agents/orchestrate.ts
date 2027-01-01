import { AGENT_KEYS, DEFAULT_WORK_ROOT, type AgentKey } from '@espera/shared';

/**
 * Orchestrate rooms: one AI (the conductor) plans, hands tasks to the other
 * AIs with <delegate> tags, reviews what comes back and reports. The control
 * plane, not the model, decides what actually runs: only room participants,
 * one task per AI per round, a fixed number of rounds, and work-mode tasks only
 * when the room allows them (they still wait for the user's approval in Paseo).
 */

export interface Delegation {
  agent: AgentKey;
  kind: 'chat' | 'work';
  task: string;
  /** Work only: folder under the work root on the agent server. */
  repo: string | null;
}

export interface OrchestrationState {
  round: number;
  phase: 'conduct' | 'delegates' | 'final';
  /** Identifies this batch even when another turn starts at the same round. */
  batchId?: string;
  creatingUntil?: number;
  chatPending: AgentKey[];
  work: OrchestrationWork[];
}

export interface OrchestrationWork {
  agentId: string;
  agentKey: AgentKey;
  messageId: string;
  title: string;
  startedAt: number;
  done: boolean;
  approvalNoticed?: boolean;
}

export const WORK_DELEGATION_TIMEOUT_MS = 3 * 3600_000;
export const WORK_POLL_MS = 60_000;
export const WORK_CREATE_MS = 120_000;

export interface PendingWorkStop {
  convId: string;
  work: OrchestrationWork;
  reason: 'user' | 'timeout' | 'interrupted';
  attempts: number;
  retryAt: number;
  accepted?: boolean;
}

export interface WorkInfo {
  agent: { id?: string; status?: string; pendingPermissions?: unknown[]; lastError?: string; archivedAt?: string } | null;
  timeline?: Array<Record<string, unknown>>;
}

export function workSettled(agent: WorkInfo['agent']): boolean {
  return !agent || !!agent.archivedAt || (['idle', 'error', 'closed', 'canceled'].includes(agent.status ?? '') && !agent.pendingPermissions?.length);
}
const MAX_TASK_CHARS = 6000;

const ALIASES: Record<string, AgentKey> = {
  claude: 'claude', '클로드': 'claude',
  gpt: 'gpt', codex: 'gpt', chatgpt: 'gpt', '지피티': 'gpt',
  gemini: 'gemini', agy: 'gemini', antigravity: 'gemini', '제미나이': 'gemini', '제미니': 'gemini',
};

const NAMES: Record<AgentKey, string> = { claude: 'Claude', gpt: 'GPT', gemini: 'Gemini' };

/** Reads <delegate to="gpt" kind="work" repo="x">task</delegate> blocks; at most one per AI (merged). */
export function parseDelegations(text: string, opts: { conductor: AgentKey; participants: AgentKey[]; allowWork: boolean }): { delegations: Delegation[]; dropped: string[] } {
  const byAgent = new Map<AgentKey, Delegation>();
  const dropped: string[] = [];
  for (const match of text.matchAll(/<delegate\b([^>]*)>([\s\S]*?)<\/delegate>/gi)) {
    // Start at a token boundary and consume complete quoted values, even for
    // unknown attributes. Only the three supported names influence delegation.
    const attrs: { to?: string; kind?: string; repo?: string } = {};
    for (const [, key, value] of match[1].matchAll(/(?:^|\s)([a-z][\w:-]{0,63})\s*=\s*"([^"]*)"/gi)) {
      const name = key.toLowerCase();
      if (name === 'to' || name === 'kind' || name === 'repo') attrs[name] = value.trim();
    }
    const agent = ALIASES[(attrs.to ?? '').toLowerCase()];
    const task = match[2].trim().slice(0, MAX_TASK_CHARS);
    if (!agent || !AGENT_KEYS.includes(agent)) { dropped.push(`알 수 없는 대상 "${attrs.to ?? ''}"`); continue; }
    if (agent === opts.conductor) { dropped.push('지휘자 자신에게는 위임할 수 없습니다'); continue; }
    if (!opts.participants.includes(agent)) { dropped.push(`${NAMES[agent]}은(는) 이 방의 참여자가 아닙니다`); continue; }
    if (!task) continue;
    let kind: Delegation['kind'] = (attrs.kind ?? '').toLowerCase() === 'work' ? 'work' : 'chat';
    if (kind === 'work' && !opts.allowWork) { dropped.push(`${NAMES[agent]} 작업 위임은 이 방에서 꺼져 있어 대화로 맡깁니다`); kind = 'chat'; }
    const repo = kind === 'work' && attrs.repo && /^[A-Za-z0-9._-]{1,100}$/.test(attrs.repo) && !attrs.repo.startsWith('.') ? attrs.repo : null;
    const previous = byAgent.get(agent);
    if (previous) {
      previous.task = `${previous.task}\n\n${task}`.slice(0, MAX_TASK_CHARS);
      if (kind === 'work') { previous.kind = 'work'; previous.repo = previous.repo ?? repo; }
    } else {
      byAgent.set(agent, { agent, kind, task, repo });
    }
  }
  return { delegations: [...byAgent.values()], dropped };
}

export function workCwd(repo: string | null): string {
  return repo ? `${DEFAULT_WORK_ROOT}/${repo}` : DEFAULT_WORK_ROOT;
}

/** Instructions added to the system prompt for each role in an orchestrate room. */
export function orchestrationSection(input: {
  role: 'conductor' | 'final' | 'worker';
  self: AgentKey;
  conductor: AgentKey;
  participants: AgentKey[];
  allowWork: boolean;
  round: number;
  maxRounds: number;
}): string {
  const team = input.participants.filter((p) => p !== input.conductor).map((p) => `${NAMES[p]}(to="${p}")`).join(', ');
  if (input.role === 'worker') {
    return [
      '# 맡은 일 (지휘 모드)',
      `지휘자 ${NAMES[input.conductor]}이(가) 당신에게 일을 맡겼습니다. 대화 기록의 마지막 지휘자 메시지 중 당신 앞으로 온 <delegate> 내용이 당신의 일입니다.`,
      '- 맡은 일에 집중해 결과를 바로 쓰세요. 결과는 지휘자가 검토합니다.',
      '- 다른 AI에게 다시 위임하지 마세요(<delegate>를 쓰지 마세요).',
      '- 확실하지 않은 부분은 그렇다고 밝히세요.',
    ].join('\n');
  }
  if (input.role === 'final') {
    return [
      '# 지휘자 최종 보고',
      `당신은 이 방의 지휘자입니다. 위임 라운드(${input.maxRounds}회)를 모두 썼습니다.`,
      '- 더 이상 위임하지 마세요(<delegate>를 쓰지 마세요).',
      '- 대화 기록의 결과들을 검토해 틀리거나 빠진 점을 짚고, 사용자에게 최종 결과를 정리해 보고하세요.',
      '- 끝나지 않은 일이 있으면 무엇이 남았는지 분명히 적으세요.',
    ].join('\n');
  }
  const lines = [
    '# 지휘자 역할',
    '당신은 이 방의 지휘자입니다. 사용자의 요청을 이해하고, 필요하면 다른 AI에게 일을 나눠 맡긴 뒤 결과를 검토해 최종 답을 냅니다.',
    `팀: ${team}`,
    '',
    '## 위임 형식 (답 안에 그대로 쓰면 Espera가 실행합니다)',
    '<delegate to="gpt">맡길 일: 목표, 필요한 맥락, 원하는 결과 형식</delegate>',
  ];
  if (input.allowWork) {
    lines.push(
      '코드 수정, 테스트 실행처럼 실제 파일·명령이 필요한 일은 작업 모드로 맡깁니다:',
      '<delegate to="gemini" kind="work" repo="저장소폴더이름">구체적인 작업 지시와 완료 기준</delegate>',
      `- 작업 모드는 서버의 ${DEFAULT_WORK_ROOT}/<repo> 에서 새 브랜치(worktree)로 실행되고, 위험한 동작은 사용자 승인을 받은 뒤에만 진행됩니다. 오래 걸릴 수 있습니다.`,
    );
  } else {
    lines.push('- 이 방에서는 작업 모드(파일 수정·명령 실행) 위임이 꺼져 있습니다. 대화로만 맡기세요.');
  }
  lines.push(
    '',
    '## 규칙',
    '- 한 라운드에 AI마다 하나씩만 맡기세요. 단순한 질문이면 위임 없이 바로 답하세요.',
    '- <delegate>를 쓰지 않으면 이번 답이 최종 답이 됩니다.',
    `- 지금은 ${input.round}/${input.maxRounds} 라운드입니다. 결과는 다음 차례에 대화 기록으로 받습니다. 그대로 믿지 말고 검토하세요.`,
    '- 위임할 때는 무엇을 왜 맡기는지 사용자에게 한두 문장으로 먼저 설명하세요.',
  );
  return lines.join('\n');
}

export function workPrompt(input: { conductor: AgentKey; task: string; userRequest: string }): string {
  return [
    `Espera 지휘 모드에서 ${NAMES[input.conductor]}이(가) 맡긴 작업입니다.`,
    '',
    '## 작업',
    input.task,
    '',
    '## 원래 사용자 요청 (참고)',
    input.userRequest.slice(0, 4000),
    '',
    '끝나면 무엇을 바꿨는지, 테스트 결과, 남은 문제를 짧게 요약해 마지막 메시지로 남기세요.',
  ].join('\n');
}

export function lastAssistantText(timeline: Array<Record<string, unknown>> | undefined): string {
  const items = Array.isArray(timeline) ? timeline : [];
  for (let i = items.length - 1; i >= 0; i--) {
    if (items[i].type === 'assistant_message' && typeof items[i].text === 'string' && (items[i].text as string).trim()) return (items[i].text as string).trim();
  }
  return '';
}
