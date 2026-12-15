import { version } from '../../package.json';
import {
  AGENT_KEYS, AgentProfileUpdateSchema, ChatSettingsSchema, DEFAULT_AGENT_PROVIDER, DEFAULT_CHAT_SETTINGS, UpdatePersonaSchema,
  type AgentKey, type AgentProfile, type ChatSettings, type Persona, type PersonaRevision, type ProviderStatus,
} from '@espera/shared';
import type { ServerStatus, UsageRow } from '../services/agents.js';

const probe = { authenticated: true, detail: '브라우저 데모' };
const providers: ProviderStatus[] = AGENT_KEYS.map((key) => {
  const provider = DEFAULT_AGENT_PROVIDER[key];
  return {
    provider, installed: true, version: 'demo', authenticated: true, authDetail: probe.detail,
    workAuth: probe, catalogSource: 'Espera 데모', error: null,
    models: ['standard', 'fast'].map((name, i) => ({
      id: `demo-${key}-${name}`, label: `Demo · ${name}`, isDefault: i === 0,
      efforts: ['low', 'medium', 'high'].map((level) => ({ id: level, label: level, isDefault: level === 'medium' })),
    })),
  };
});

const connectedAt = Date.now() - 8 * 3600_000;
function serverStatus(): ServerStatus {
  const lastSeenAt = Date.now();
  const metrics = {
    hostname: 'espera-demo', platform: 'browser', memTotalMb: 4096, memAvailableMb: 2870,
    swapTotalMb: 0, swapUsedMb: 0, load1: 0.18, uptimeSec: Math.floor((lastSeenAt - connectedAt) / 1000),
    diskTotalGb: 40, diskFreeGb: 31, activeRuns: 0, peakRssMb: {},
  };
  return {
    connected: true, connectedAt, lastSeenAt, metrics,
    hello: { agentdVersion: version + '-demo', providers, metrics, github: probe, paseo: { connected: true, version: 'demo', error: null } },
  };
}

const usage: UsageRow[] = AGENT_KEYS.map((agentKey, i) => ({
  agentKey, calls24h: [12, 8, 5][i], calls7d: [58, 39, 26][i], errors24h: 0,
  avgMs: [2600, 2100, 1500][i], lastAt: new Date(Date.now() - [4, 12, 26][i] * 60_000).toISOString(),
}));

interface Revision<T> {
  id: string;
  snapshot: T;
  version: number;
  changeReason: string;
  createdAt: string;
}

export interface Profiles {
  settings: ChatSettings;
  agents: Revision<AgentProfile>[];
  personas: Revision<Persona>[];
}

function revision<T extends AgentProfile | Persona>(snapshot: T, changeReason = '기본 설정'): Revision<T> {
  return { id: crypto.randomUUID(), snapshot, version: snapshot.version, changeReason, createdAt: snapshot.updatedAt };
}

export function seedProfiles(userId: string, createdAt: string): Profiles {
  function agent(agentKey: AgentKey, displayName: string, instructions: string, toneAndManner: string, principle: string) {
    return revision<AgentProfile>({
      agentKey, displayName, instructions, toneAndManner, principles: [principle], provider: DEFAULT_AGENT_PROVIDER[agentKey],
      enabled: true, chatModel: null, chatEffort: null, workModel: null, workEffort: null, dailyCallLimit: 100,
      version: 1, updatedAt: createdAt,
    });
  }
  return {
    settings: DEFAULT_CHAT_SETTINGS,
    agents: [
      agent('claude', 'Claude', '복잡한 일정을 우선순위별로 정리합니다.', '차분하고 친절하게', '확정된 약속을 먼저 반영합니다.'),
      agent('gpt', 'GPT', '계획을 실행 가능한 단계로 나눕니다.', '핵심부터 간결하게', '각 단계의 예상 소요 시간을 표시합니다.'),
      agent('gemini', 'Gemini', '일정이 겹칠 때 대안을 찾고 비교합니다.', '밝고 자연스럽게', '각 대안의 장단점을 함께 설명합니다.'),
    ],
    personas: [revision<Persona>({
      id: 'demo-persona', userId, name: 'Espera', version: 1, isActive: true, createdAt, updatedAt: createdAt,
      instructions: '사용자의 목표와 일정을 고려해 하루 계획을 세웁니다.', toneAndManner: '간결하고 다정한 존댓말',
      principles: ['확정된 일정과 제안을 구분합니다.', '불확실한 일정은 먼저 확인합니다.'],
    })],
  };
}

const invalid = () => Response.json({ error: 'invalid_settings', message: '설정값을 확인해 주세요.' }, { status: 400 });
const missing = () => Response.json({ error: 'revision_not_found' }, { status: 404 });

export function profileRequest(state: Profiles, method: string, path: string, body: any): Response | null {
  const now = new Date().toISOString();
  if (method === 'GET' && path === '/api/agents') {
    const agents = AGENT_KEYS.map((key) => state.agents.find((r) => r.snapshot.agentKey === key)!.snapshot);
    return Response.json({ agents, server: serverStatus(), usage });
  }
  if (method === 'POST' && path === '/api/agents/refresh') return Response.json({ providers });
  if (path === '/api/agents/settings') {
    if (method === 'GET') return Response.json({ settings: state.settings });
    if (method !== 'PUT') return null;
    const parsed = ChatSettingsSchema.safeParse(body);
    if (!parsed.success) return invalid();
    state.settings = parsed.data;
    return Response.json({ settings: state.settings });
  }

  const match = /^\/api\/(agents\/(claude|gpt|gemini)|persona)(\/revisions(?:\/(\d+)\/restore)?)?$/.exec(path);
  if (!match) return null;
  const [, , key, history, version] = match;
  if (history && method !== (version ? 'POST' : 'GET')) return null;
  if (!history && method !== 'GET' && method !== (key ? 'PATCH' : 'PUT')) return null;
  if (key) {
    const revisions = state.agents.filter((r) => r.snapshot.agentKey === key);
    const current = revisions[0].snapshot;
    if (method === 'GET') return Response.json(history ? { revisions } : { agent: current });
    const restored = revisions.find((r) => r.version === Number(version));
    if (version && !restored) return missing();
    const parsed = AgentProfileUpdateSchema.safeParse(restored?.snapshot ?? body);
    if (!parsed.success) return invalid();
    const { changeReason, ...patch } = parsed.data;
    const agent = { ...current, ...patch, version: current.version + 1, updatedAt: now };
    state.agents.unshift(revision(agent, version ? `v${version} 복원` : changeReason || '설정 수정'));
    return Response.json({ agent });
  }

  const current = state.personas[0].snapshot;
  if (method === 'GET') {
    if (!history) return Response.json({ persona: current });
    const revisions = state.personas.map(({ id, snapshot, version, changeReason, createdAt }): PersonaRevision => ({
      id, personaId: snapshot.id, version, changeReason, createdAt, instructions: snapshot.instructions,
      toneAndManner: snapshot.toneAndManner, principles: snapshot.principles,
    }));
    return Response.json({ revisions });
  }
  const restored = state.personas.find((r) => r.version === Number(version));
  if (version && !restored) return missing();
  const parsed = UpdatePersonaSchema.safeParse(restored?.snapshot ?? body);
  if (!parsed.success) return invalid();
  const { changeReason, ...fields } = parsed.data;
  const persona = { ...current, ...fields, version: current.version + 1, updatedAt: now };
  state.personas.unshift(revision(persona, version ? `v${version} 복원` : changeReason));
  return Response.json({ persona });
}
