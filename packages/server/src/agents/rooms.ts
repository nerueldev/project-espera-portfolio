import { RoomSettingsSchema, type AgentKey, type Message, type RoomMode, type RoomSettings } from '@espera/shared';
import type { D1Database } from '../db/d1-interface.js';

export interface Room {
  id: string;
  userId: string;
  projectId: string | null;
  title: string;
  mode: RoomMode;
  participants: AgentKey[];
  settings: RoomSettings;
  createdAt: string;
  updatedAt: string;
}

const MSG_SELECT = `SELECT id, conversation_id as conversationId, role, content, provider_id as providerId, model_id as modelId,
  token_count as tokenCount, created_at as createdAt, agent_key as agentKey, run_status as runStatus FROM messages`;

export class RoomRepository {
  constructor(private db: D1Database) {}

  async create(userId: string, input: { mode: RoomMode; participants: AgentKey[]; title?: string; projectId?: string | null; settings?: Partial<RoomSettings> }): Promise<Room> {
    const id = `conv_${crypto.randomUUID()}`;
    const settings = normalizeSettings(input.mode, input.participants, input.settings ?? {});
    const title = input.title?.trim() || defaultTitle(input.mode, input.participants, settings);
    await this.db.prepare(`INSERT INTO conversations (id, user_id, project_id, title, mode, participants_json, settings_json) VALUES (?, ?, ?, ?, ?, ?, ?)`)
      .bind(id, userId, input.projectId ?? null, title, input.mode, JSON.stringify(input.participants), JSON.stringify(settings)).run();
    return (await this.get(id, userId))!;
  }

  async get(id: string, userId: string): Promise<Room | null> {
    const row = await this.db.prepare(`SELECT id, user_id as userId, project_id as projectId, title, mode, participants_json as participantsJson,
      settings_json as settingsJson, created_at as createdAt, updated_at as updatedAt FROM conversations WHERE id = ? AND user_id = ?`).bind(id, userId).first<any>();
    if (!row || row.mode === 'byok') return null;
    let participants: AgentKey[] = [];
    try { participants = JSON.parse(row.participantsJson); } catch { /* keep empty */ }
    let stored: unknown = {};
    try { stored = JSON.parse(row.settingsJson ?? '{}'); } catch { /* defaults */ }
    const parsed = RoomSettingsSchema.partial().safeParse(stored);
    const settings = normalizeSettings(row.mode, participants, parsed.success ? parsed.data : {});
    return { id: row.id, userId: row.userId, projectId: row.projectId ?? null, title: row.title, mode: row.mode, participants, settings, createdAt: row.createdAt, updatedAt: row.updatedAt };
  }

  async setSettings(id: string, userId: string, settings: RoomSettings): Promise<void> {
    await this.db.prepare(`UPDATE conversations SET settings_json = ?, updated_at = datetime('now') WHERE id = ? AND user_id = ?`).bind(JSON.stringify(settings), id, userId).run();
  }

  async setProject(id: string, userId: string, projectId: string | null): Promise<void> {
    await this.db.prepare(`UPDATE conversations SET project_id = ?, updated_at = datetime('now') WHERE id = ? AND user_id = ?`).bind(projectId, id, userId).run();
  }

  /** A message written by the control plane for an AI (e.g. a work delegation card), not by a CLI run. */
  async addAgentNote(conversationId: string, agentKey: AgentKey, content: string, status: string): Promise<Message> {
    const id = `msg_${crypto.randomUUID()}`;
    await this.db.prepare(`INSERT INTO messages (id, conversation_id, role, content, agent_key, run_status) VALUES (?, ?, 'assistant', ?, ?, ?)`)
      .bind(id, conversationId, content, agentKey, status).run();
    await this.touch(conversationId);
    return (await this.message(id))!;
  }

  async setParticipants(id: string, userId: string, participants: AgentKey[]): Promise<void> {
    await this.db.prepare(`UPDATE conversations SET participants_json = ?, updated_at = datetime('now') WHERE id = ? AND user_id = ?`).bind(JSON.stringify(participants), id, userId).run();
  }

  async messages(conversationId: string, limit = 200): Promise<Message[]> {
    const res = await this.db.prepare(`${MSG_SELECT} WHERE conversation_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?`).bind(conversationId, limit).all<Message>();
    return (res.results || []).reverse();
  }

  async message(id: string): Promise<Message | null> {
    return this.db.prepare(`${MSG_SELECT} WHERE id = ?`).bind(id).first<Message>();
  }

  async addUser(conversationId: string, content: string): Promise<Message> {
    const id = `msg_${crypto.randomUUID()}`;
    await this.db.prepare(`INSERT INTO messages (id, conversation_id, role, content) VALUES (?, ?, 'user', ?)`).bind(id, conversationId, content).run();
    await this.touch(conversationId);
    return (await this.message(id))!;
  }

  async addAgentPlaceholder(conversationId: string, agentKey: AgentKey, provider: string, model: string | null): Promise<Message> {
    const id = `msg_${crypto.randomUUID()}`;
    await this.db.prepare(`INSERT INTO messages (id, conversation_id, role, content, provider_id, model_id, agent_key, run_status) VALUES (?, ?, 'assistant', '', ?, ?, ?, 'running')`)
      .bind(id, conversationId, provider, model, agentKey).run();
    await this.touch(conversationId);
    return (await this.message(id))!;
  }

  async finishAgentMessage(id: string, content: string, status: string, model: string | null): Promise<void> {
    await this.db.prepare(`UPDATE messages SET content = ?, run_status = ?, model_id = COALESCE(?, model_id) WHERE id = ?`).bind(content, status, model, id).run();
  }

  /** Marks messages left 'running' (e.g. after a control-plane restart) as interrupted. */
  async failStale(conversationId: string, keepIds: string[]): Promise<number> {
    const res = await this.db.prepare(`SELECT id FROM messages WHERE conversation_id = ? AND run_status = 'running'`).bind(conversationId).all<{ id: string }>();
    let n = 0;
    for (const row of res.results || []) {
      if (keepIds.includes(row.id)) continue;
      await this.db.prepare(`UPDATE messages SET run_status = 'interrupted' WHERE id = ?`).bind(row.id).run();
      n++;
    }
    return n;
  }

  private async touch(conversationId: string): Promise<void> {
    await this.db.prepare(`UPDATE conversations SET updated_at = datetime('now') WHERE id = ?`).bind(conversationId).run();
  }
}

const NAMES: Record<AgentKey, string> = { claude: 'Claude', gpt: 'GPT', gemini: 'Gemini' };

function defaultTitle(mode: RoomMode, participants: AgentKey[], settings: RoomSettings): string {
  const names = participants.map((p) => NAMES[p]).join(' · ');
  if (mode === 'orchestrate' && settings.conductor) {
    return `지휘: ${NAMES[settings.conductor]} → ${participants.filter((p) => p !== settings.conductor).map((p) => NAMES[p]).join(' · ')}`;
  }
  return mode === 'direct' ? `${names}와 대화` : mode === 'debate' ? `토론: ${names}` : `그룹: ${names}`;
}

/** Fills defaults; an orchestrate room always has a conductor among its participants. */
export function normalizeSettings(mode: RoomMode, participants: AgentKey[], input: Partial<RoomSettings>): RoomSettings {
  const models: RoomSettings['models'] = {};
  for (const [key, choice] of Object.entries(input.models ?? {})) {
    if (choice && (choice.model || choice.effort)) models[key as AgentKey] = { model: choice.model ?? null, effort: choice.effort ?? null };
  }
  const settings: RoomSettings = { models, maxRounds: input.maxRounds ?? 3, allowWork: input.allowWork ?? true };
  if (mode === 'orchestrate') settings.conductor = input.conductor && participants.includes(input.conductor) ? input.conductor : participants[0];
  return settings;
}
