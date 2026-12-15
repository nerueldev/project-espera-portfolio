import {
  AGENT_KEYS, AgentProfileUpdateSchema, ChatSettingsSchema, CreateMemoryManualSchema, DEFAULT_CHAT_SETTINGS,
  MemoryScopeSchema, MemoryStatusSchema, UpdatePersonaSchema, type Project,
} from '@espera/shared';
import type { AuthState } from '../services/api.js';
import { demoStore } from './storage.js';
import { memoryRequest, seedMemories, type MemoryEntry } from './support-memories.js';
import { profileRequest, seedProfiles, type Profiles } from './support-profiles.js';

const storageKey = 'espera_demo_support_v1';
const userId = 'demo-guest';
const guest: AuthState = { required: false, configured: false, authenticated: false, user: { id: userId, name: '게스트' } };

interface SupportState {
  profiles: Profiles;
  projects: Project[];
  memories: MemoryEntry[];
}

function seed(): SupportState {
  const createdAt = new Date(Date.now() - 24 * 3600_000).toISOString();
  const project: Project = {
    id: 'demo-project', userId, name: '하루결 · 일정 플래너', status: 'active', createdAt, updatedAt: createdAt,
    description: '한 줄로 일정을 등록하고 겹치는 시간을 바로 확인하는 개인용 주간 플래너입니다.',
  };
  return { profiles: seedProfiles(userId, createdAt), projects: [project], memories: seedMemories(project) };
}

const text = (value: unknown): value is string => typeof value === 'string';

function validProject(p: Project) {
  return text(p?.id) && text(p.userId) && text(p.name) && text(p.description) && text(p.createdAt) && text(p.updatedAt)
    && ['active', 'archived', 'completed'].includes(p.status);
}

function validMemory(entry: MemoryEntry) {
  const m = entry?.memory;
  return text(m?.id) && text(m.userId) && (m.projectId === null || text(m.projectId)) && text(m.createdAt) && text(m.updatedAt)
    && Number.isFinite(m.confidence) && Number.isInteger(m.importance) && CreateMemoryManualSchema.safeParse(m).success
    && MemoryStatusSchema.safeParse(m.status).success && (m.scope === undefined || MemoryScopeSchema.safeParse(m.scope).success)
    && Array.isArray(entry.evidence) && entry.evidence.every(e => text(e?.id) && text(e.snippet) && text(e.createdAt)
      && text(e.messageId) && (e.conversationId === undefined || text(e.conversationId)))
    && Array.isArray(entry.revisions) && entry.revisions.every(r => text(r?.id) && text(r.createdAt) && text(r.changeReason)
      && text(r.newCanonicalText) && (r.previousCanonicalText === null || text(r.previousCanonicalText))
      && text(r.actor) && MemoryStatusSchema.safeParse(r.newStatus).success
      && (r.previousStatus === null || MemoryStatusSchema.safeParse(r.previousStatus).success));
}

function validRevision(r: Profiles['agents'][number] | Profiles['personas'][number]) {
  return text(r?.id) && text(r.createdAt) && text(r.changeReason) && Number.isSafeInteger(r.version)
    && r.snapshot?.version === r.version && text(r.snapshot.updatedAt);
}

function restore(data: SupportState): SupportState | undefined {
  if (!data?.profiles && !Array.isArray(data?.projects) && !Array.isArray(data?.memories)) return undefined;
  let defaults: SupportState | undefined;
  const examples = () => defaults ??= seed();
  const profiles = data.profiles;
  const agents = Array.isArray(profiles?.agents) ? profiles.agents.filter(r => {
    if (!validRevision(r)) return false;
    const a = r.snapshot;
    return AGENT_KEYS.includes(a.agentKey) && text(a.displayName) && text(a.provider) && text(a.instructions)
      && text(a.toneAndManner) && Array.isArray(a.principles) && AgentProfileUpdateSchema.safeParse(a).success;
  }) : [];
  // profileRequest needs a current snapshot for every agent, even if just one
  // revision was damaged. Keep surviving edits in their original order.
  for (const key of AGENT_KEYS) {
    if (!agents.some(r => r.snapshot.agentKey === key)) {
      agents.push(...examples().profiles.agents.filter(r => r.snapshot.agentKey === key));
    }
  }
  const personas = Array.isArray(profiles?.personas) ? profiles.personas.filter(r => validRevision(r)
    && text(r.snapshot.id) && UpdatePersonaSchema.safeParse(r.snapshot).success) : [];
  const settings = ChatSettingsSchema.safeParse(profiles?.settings);
  const projects = Array.isArray(data.projects) ? data.projects.filter(validProject) : [];
  const memories = Array.isArray(data.memories) ? data.memories.filter(validMemory) : [];
  return {
    profiles: { agents, personas: personas.length ? personas : examples().profiles.personas,
      settings: settings.success ? settings.data : DEFAULT_CHAT_SETTINGS },
    // Preserve intentionally empty lists after the user deleted all examples.
    projects: projects.length || data.projects?.length === 0 ? projects : examples().projects,
    memories: memories.length || data.memories?.length === 0 ? memories : examples().memories,
  };
}

const { load, save } = demoStore(storageKey, seed, restore, /* persistSeed */ true);

function projectRequest(state: SupportState, method: string, path: string, body: any): Response | null {
  const match = /^\/api\/projects(?:\/([^/]+)(\/contents)?)?$/.exec(path);
  if (!match) return null;
  const [, id, contents] = match;
  if (!id && method === 'GET') return Response.json({ projects: state.projects });
  if (!id && method !== 'POST') return null;
  if (contents && method !== 'GET') return null;
  if (id && !['GET', 'PUT', 'PATCH', 'DELETE'].includes(method)) return null;
  const index = state.projects.findIndex((p) => p.id === id);
  const current = state.projects[index];
  if (id && !current) return Response.json({ error: 'project_not_found' }, { status: 404 });
  if (contents) {
    const memories = state.memories.map((e) => e.memory).filter((m) => m.projectId === id && m.status !== 'deleted')
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    return Response.json({ conversations: [], memories });
  }
  if (method === 'GET') return Response.json({ project: current });
  if (method === 'DELETE') {
    state.projects.splice(index, 1);
    for (const { memory } of state.memories) if (memory.projectId === id) memory.projectId = null;
    return new Response(null, { status: 204 });
  }
  const name = body?.name ?? current?.name;
  const description = body?.description ?? current?.description ?? '';
  const status = body?.status ?? current?.status ?? 'active';
  if (typeof name !== 'string' || !name.trim() || name.trim().length > 100 || typeof description !== 'string'
    || description.trim().length > 2000 || !['active', 'archived', 'completed'].includes(status)) {
    return Response.json({ error: 'invalid_project' }, { status: 400 });
  }
  const now = new Date().toISOString();
  const project: Project = {
    id: id ?? `project_${crypto.randomUUID()}`, userId, name: name.trim(), description: description.trim(),
    status, createdAt: current?.createdAt ?? now, updatedAt: now,
  };
  if (current) state.projects.splice(index, 1);
  state.projects.unshift(project);
  return Response.json({ project }, { status: current ? 200 : 201 });
}

export function supportRequest(method: string, url: URL, body: any): Response | null {
  method = method.toUpperCase();
  const path = url.pathname;
  if (method === 'GET' && path === '/api/auth/me') return Response.json(guest);
  if (!/^\/api\/(agents|persona|projects|memories)(?:\/|$)/.test(path)) return null;
  const state = load();
  const result = path.startsWith('/api/memories') ? memoryRequest(state.memories, state.projects, userId, method, url, body)
    : path.startsWith('/api/projects') ? projectRequest(state, method, path, body)
    : profileRequest(state.profiles, method, path, body);
  if (result?.ok && method !== 'GET' && path !== '/api/agents/refresh') save(state);
  return result;
}

export function hasFocusTime() {
  return load().memories.some(({ memory }) => memory.id === 'demo-focus-time' && memory.status === 'active'
    && (memory.scope === 'shared' || memory.scope === 'agent:gpt') && memory.canonicalText.includes('오전 9시부터 11시'));
}
