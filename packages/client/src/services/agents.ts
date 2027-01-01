import { apiFetch } from './transport.js';
import type { AgentKey, AgentProfile, AgentProfileUpdate, AuthProbe, ChatSettings, Memory, Message, ModelChoice, ProviderStatus, ReplyStyle, RoomMode, RoomSettings } from '@espera/shared';
import { ApiError } from './api.js';
import { parseServerTime } from './time.js';

/** Espera 2.0 API: AI personas over subscription CLIs, rooms, work mode, backup. */

export const AGENT_META: Record<AgentKey, { name: string; color: string; initial: string }> = {
  claude: { name: 'Claude', color: '#d97757', initial: 'C' },
  gpt: { name: 'GPT', color: '#10a37f', initial: 'G' },
  gemini: { name: 'Gemini', color: '#4f7df3', initial: 'Ge' },
};

export interface Room {
  id: string;
  title: string;
  mode: RoomMode;
  participants: AgentKey[];
  projectId: string | null;
  /** Present on a single room (GET /api/rooms/:id), not in the list. */
  settings?: RoomSettings;
  createdAt: string;
  updatedAt: string;
}

export interface Orchestration { phase: 'conduct' | 'delegates' | 'final'; round: number; maxRounds: number; waitingWork: number }
export interface RoomState { status: 'idle' | 'running' | 'stopping'; turnsDone: number; maxTurns: number; pending: AgentKey[]; orchestration?: Orchestration | null }

export interface RoomSettingsPatch {
  models?: Partial<Record<AgentKey, ModelChoice | null>>;
  conductor?: AgentKey;
  maxRounds?: number;
  allowWork?: boolean;
}

export interface ServerStatus {
  connected: boolean;
  connectedAt?: number | null;
  lastSeenAt?: number | null;
  hello?: { agentdVersion?: string; providers?: ProviderStatus[]; paseo?: { connected?: boolean; version?: string | null; error?: string | null } | null; github?: AuthProbe | null; metrics?: HostMetrics } | null;
  metrics?: HostMetrics | null;
}

export type { HostMetrics } from '@espera/shared';
import type { HostMetrics } from '@espera/shared';

export interface UsageRow { agentKey: AgentKey; calls24h: number; calls7d: number; errors24h: number; avgMs: number | null; lastAt: string | null }

export interface WorkAgent {
  id: string;
  title: string | null;
  provider: string | null;
  model: string | null;
  status: string | null;
  cwd: string | null;
  labels: Record<string, string>;
  createdAt: string | null;
  updatedAt: string | null;
  archivedAt: string | null;
  lastError: string | null;
  pendingPermissions: Array<{ id: string; name: string; kind?: string; title: string | null; description: string | null; input: string | null }>;
}

export interface TimelineItem { type: string; text?: string; name?: string | null; status?: string | null; detail?: string | null; message?: string; items?: Array<{ text: string; status: string | null }> }

export interface WorkProvider {
  provider: string;
  available: boolean;
  error: string | null;
  models: Array<{ id: string; label: string; isDefault?: boolean; efforts: Array<{ id: string; label: string; isDefault?: boolean }> }>;
  modes: Array<{ id: string; label: string; description?: string; permissionTier?: string }>;
}

async function call<T>(path: string, init: RequestInit = {}): Promise<T> {
  const response = await apiFetch(path, {
    ...init,
    credentials: 'include',
    headers: { ...(init.body ? { 'Content-Type': 'application/json' } : {}), ...(init.headers || {}) },
  });
  if (response.status === 401) window.dispatchEvent(new CustomEvent('espera:auth-required'));
  const data: any = await response.json().catch(() => null);
  if (!response.ok) {
    const code = typeof data?.error === 'string' ? data.error : undefined;
    throw new ApiError(data?.message || code || `HTTP ${response.status}`, code, response.status);
  }
  return data as T;
}
const json = (body: unknown, method = 'POST'): RequestInit => ({ method, body: JSON.stringify(body) });

export const agentsApi = {
  overview: () => call<{ agents: AgentProfile[]; server: ServerStatus; usage: UsageRow[] }>('/api/agents'),
  update: (key: AgentKey, patch: AgentProfileUpdate) => call<{ agent: AgentProfile }>(`/api/agents/${key}`, json(patch, 'PATCH')),
  revisions: (key: AgentKey) => call<{ revisions: Array<{ id: string; version: number; changeReason: string; createdAt: string; snapshot: AgentProfile }> }>(`/api/agents/${key}/revisions`),
  restore: (key: AgentKey, version: number) => call<{ agent: AgentProfile }>(`/api/agents/${key}/revisions/${version}/restore`, { method: 'POST' }),
  install: () => call<{ command: string; region: string; apiOrigin: string }>('/api/agents/install'),
  refresh: () => call<{ providers: ProviderStatus[] }>('/api/agents/refresh', { method: 'POST' }),
  getSettings: () => call<{ settings: ChatSettings }>('/api/agents/settings'),
  putSettings: (settings: ChatSettings) => call<{ settings: ChatSettings }>('/api/agents/settings', json(settings, 'PUT')),

  rooms: () => call<{ rooms: Room[] }>('/api/rooms'),
  createRoom: (input: { mode: RoomMode; participants: AgentKey[]; title?: string; projectId?: string | null; settings?: Partial<RoomSettings> }) => call<{ room: Room }>('/api/rooms', json(input)),
  room: (id: string) => call<{ room: Room; messages: Message[]; state: RoomState | null }>(`/api/rooms/${encodeURIComponent(id)}`),
  updateRoom: (id: string, patch: { participants?: AgentKey[]; title?: string; settings?: RoomSettingsPatch; projectId?: string | null }) => call<{ room: Room }>(`/api/rooms/${encodeURIComponent(id)}`, json(patch, 'PATCH')),
  deleteRoom: (id: string) => call<unknown>(`/api/conversations/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  sendTurn: (id: string, input: { content: string; mentions?: AgentKey[]; replyStyle?: ReplyStyle; maxTurns?: number; overrides?: Partial<Record<AgentKey, ModelChoice>> }) =>
    call<{ ok: true; userMessage: Message; maxTurns: number; targets: AgentKey[] }>(`/api/rooms/${encodeURIComponent(id)}/turns`, json(input)),
  stop: (id: string) => call<{ ok: true; canceled: number }>(`/api/rooms/${encodeURIComponent(id)}/stop`, { method: 'POST' }),
  roomStreamUrl: (id: string) => `/api/rooms/${encodeURIComponent(id)}/stream`,

  workProviders: () => call<{ providers: WorkProvider[] }>('/api/work/providers'),
  work: () => call<{ agents: WorkAgent[]; serverError: { error?: string; message?: string } | null; tasks: Array<{ id: string; agentKey: AgentKey; title: string; cwd: string; prompt: string; lastStatus: string | null; createdAt: string }> }>('/api/work'),
  workAgent: (id: string) => call<{ agent: WorkAgent | null; timeline?: TimelineItem[] }>(`/api/work/${encodeURIComponent(id)}`),
  createWork: (input: { agentKey: AgentKey; prompt: string; cwd: string; model?: string | null; effort?: string | null; modeId?: string | null; worktree: boolean; title?: string }) =>
    call<{ agentId: string }>('/api/work', json(input)),
  sendWork: (id: string, text: string) => call<{ ok: true }>(`/api/work/${encodeURIComponent(id)}/send`, json({ text })),
  permission: (id: string, requestId: string, decision: 'allow' | 'deny') => call<{ ok: true }>(`/api/work/${encodeURIComponent(id)}/permission`, json({ requestId, decision })),
  stopWork: (id: string) => call<{ ok: true }>(`/api/work/${encodeURIComponent(id)}/stop`, { method: 'POST' }),
  archiveWork: (id: string) => call<{ ok: true }>(`/api/work/${encodeURIComponent(id)}/archive`, { method: 'POST' }),
  pair: () => call<Record<string, unknown>>('/api/work/pair', { method: 'POST' }),
  workStreamUrl: () => '/api/work/stream',

  setMemoryScope: (id: string, scope: string) => call<{ memory: Memory }>(`/api/memories/${encodeURIComponent(id)}/scope`, json({ scope }, 'PATCH')),
  exportBackup: async () => {
    const response = await apiFetch('/api/backup/export', { credentials: 'include' });
    if (!response.ok) throw new ApiError(`HTTP ${response.status}`, undefined, response.status);
    return response.blob();
  },
  importBackup: (data: unknown) => call<{ ok: true; agents: number; memories: number }>('/api/backup/import', json(data)),
};

export function errorText(error: unknown, fallback = '요청을 처리하지 못했습니다.'): string {
  if (error instanceof ApiError) {
    if (error.code === 'agent_server_offline') return '에이전트 서버(EC2)가 연결되어 있지 않습니다. 서버 상태를 확인하세요.';
    if (error.code === 'room_busy') return '아직 답변 중입니다. 중지한 뒤 다시 보내세요.';
    if (error.code === 'owner_only') return '이 기능은 소유자 계정만 쓸 수 있습니다.';
    if (error.code === 'work_auth_required') return error.message;
    return error.message || fallback;
  }
  return error instanceof Error ? error.message : fallback;
}

export function formatAgo(value: number | string | null | undefined): string {
  if (!value) return '—';
  const time = typeof value === 'number' ? value : parseServerTime(value).getTime();
  const seconds = Math.round((Date.now() - time) / 1000);
  if (seconds < 60) return '방금';
  if (seconds < 3600) return `${Math.floor(seconds / 60)}분 전`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}시간 전`;
  return `${Math.floor(seconds / 86400)}일 전`;
}
