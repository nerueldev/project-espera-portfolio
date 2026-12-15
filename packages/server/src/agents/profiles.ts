import {
  AGENT_KEYS,
  DEFAULT_AGENT_PROVIDER,
  DEFAULT_CHAT_SETTINGS,
  ChatSettingsSchema,
  type AgentKey,
  type AgentProfile,
  type AgentProfileUpdate,
  type ChatSettings,
} from '@espera/shared';
import type { D1Database } from '../db/d1-interface.js';

/** Starting personas. The user edits them freely; every change keeps a revision. */
export const DEFAULT_AGENT_PERSONAS: Record<AgentKey, { displayName: string; instructions: string; toneAndManner: string; principles: string[] }> = {
  claude: {
    displayName: 'Claude',
    instructions: '당신은 Espera 팀의 Claude입니다. 설계와 글쓰기, 꼼꼼한 검토를 맡습니다. 다른 AI의 의견에 근거를 들어 동의하거나 반박하세요.',
    toneAndManner: '차분하고 정확하게, 핵심부터 말합니다.',
    principles: ['모르는 것은 모른다고 말한다', '사용자가 승인한 기억만 사실로 취급한다'],
  },
  gpt: {
    displayName: 'GPT',
    instructions: '당신은 Espera 팀의 GPT(Codex)입니다. 구현 방법과 실용적인 해결책을 맡습니다. 다른 AI의 제안을 구체적인 실행 단계로 바꿔 보세요.',
    toneAndManner: '실용적이고 간결하게, 예시를 곁들입니다.',
    principles: ['실행 가능한 다음 단계를 제시한다', '사용자가 승인한 기억만 사실로 취급한다'],
  },
  gemini: {
    displayName: 'Gemini',
    instructions: '당신은 Espera 팀의 Gemini입니다. 대안 탐색과 넓은 시야의 비교를 맡습니다. 다른 AI가 놓친 관점을 찾아 보세요.',
    toneAndManner: '호기심 있게, 비교와 근거를 들어 말합니다.',
    principles: ['다른 관점을 하나 이상 제시한다', '사용자가 승인한 기억만 사실로 취급한다'],
  },
};

const SELECT = `SELECT agent_key as agentKey, display_name as displayName, provider, instructions, tone_and_manner as toneAndManner,
  principles_json as principlesJson, chat_model as chatModel, chat_effort as chatEffort, work_model as workModel, work_effort as workEffort,
  daily_call_limit as dailyCallLimit, enabled, version, updated_at as updatedAt FROM agent_profiles`;

function toProfile(row: any): AgentProfile {
  let principles: string[] = [];
  try { principles = JSON.parse(row.principlesJson); } catch { /* keep empty */ }
  return {
    agentKey: row.agentKey, displayName: row.displayName, provider: row.provider, instructions: row.instructions,
    toneAndManner: row.toneAndManner, principles, chatModel: row.chatModel ?? null, chatEffort: row.chatEffort ?? null,
    workModel: row.workModel ?? null, workEffort: row.workEffort ?? null, dailyCallLimit: Number(row.dailyCallLimit),
    enabled: Boolean(row.enabled), version: Number(row.version), updatedAt: row.updatedAt,
  };
}

export class AgentProfileRepository {
  constructor(private db: D1Database) {}

  async ensureDefaults(userId: string): Promise<void> {
    for (const key of AGENT_KEYS) {
      const d = DEFAULT_AGENT_PERSONAS[key];
      await this.db.prepare(`INSERT INTO agent_profiles (user_id, agent_key, display_name, provider, instructions, tone_and_manner, principles_json)
        VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(user_id, agent_key) DO NOTHING`)
        .bind(userId, key, d.displayName, DEFAULT_AGENT_PROVIDER[key], d.instructions, d.toneAndManner, JSON.stringify(d.principles)).run();
    }
  }

  async list(userId: string): Promise<AgentProfile[]> {
    await this.ensureDefaults(userId);
    const res = await this.db.prepare(`${SELECT} WHERE user_id = ? ORDER BY CASE agent_key WHEN 'claude' THEN 1 WHEN 'gpt' THEN 2 ELSE 3 END`).bind(userId).all<any>();
    return (res.results || []).map(toProfile);
  }

  async get(userId: string, key: AgentKey): Promise<AgentProfile> {
    await this.ensureDefaults(userId);
    const row = await this.db.prepare(`${SELECT} WHERE user_id = ? AND agent_key = ?`).bind(userId, key).first<any>();
    return toProfile(row);
  }

  async update(userId: string, key: AgentKey, patch: AgentProfileUpdate): Promise<AgentProfile> {
    const current = await this.get(userId, key);
    const next: AgentProfile = {
      ...current,
      ...Object.fromEntries(Object.entries(patch).filter(([k, v]) => v !== undefined && k !== 'changeReason')),
      version: current.version + 1,
    } as AgentProfile;
    await this.db.prepare(`INSERT INTO agent_profile_revisions (id, user_id, agent_key, version, snapshot_json, change_reason) VALUES (?, ?, ?, ?, ?, ?)`)
      .bind(`aprev_${crypto.randomUUID()}`, userId, key, current.version, JSON.stringify(current), patch.changeReason || 'Updated').run();
    await this.db.prepare(`UPDATE agent_profiles SET display_name = ?, provider = ?, instructions = ?, tone_and_manner = ?, principles_json = ?,
        chat_model = ?, chat_effort = ?, work_model = ?, work_effort = ?, daily_call_limit = ?, enabled = ?, version = ?, updated_at = datetime('now')
        WHERE user_id = ? AND agent_key = ?`)
      .bind(next.displayName, next.provider, next.instructions, next.toneAndManner, JSON.stringify(next.principles), next.chatModel, next.chatEffort,
        next.workModel, next.workEffort, next.dailyCallLimit, next.enabled ? 1 : 0, next.version, userId, key).run();
    return this.get(userId, key);
  }

  async revisions(userId: string, key: AgentKey): Promise<Array<{ id: string; version: number; changeReason: string; createdAt: string; snapshot: AgentProfile }>> {
    const res = await this.db.prepare(`SELECT id, version, snapshot_json as snapshotJson, change_reason as changeReason, created_at as createdAt
      FROM agent_profile_revisions WHERE user_id = ? AND agent_key = ? ORDER BY version DESC LIMIT 50`).bind(userId, key).all<any>();
    return (res.results || []).map((r) => ({ id: r.id, version: r.version, changeReason: r.changeReason, createdAt: r.createdAt, snapshot: JSON.parse(r.snapshotJson) }));
  }

  async restore(userId: string, key: AgentKey, version: number): Promise<AgentProfile | null> {
    const row = await this.db.prepare(`SELECT snapshot_json as s FROM agent_profile_revisions WHERE user_id = ? AND agent_key = ? AND version = ?`).bind(userId, key, version).first<{ s: string }>();
    if (!row) return null;
    const snap = JSON.parse(row.s) as AgentProfile;
    return this.update(userId, key, {
      displayName: snap.displayName, provider: snap.provider, instructions: snap.instructions, toneAndManner: snap.toneAndManner,
      principles: snap.principles, chatModel: snap.chatModel, chatEffort: snap.chatEffort, workModel: snap.workModel, workEffort: snap.workEffort,
      dailyCallLimit: snap.dailyCallLimit, enabled: snap.enabled, changeReason: `Restored version ${version}`,
    });
  }
}

export class SettingsRepository {
  constructor(private db: D1Database) {}
  async getChat(userId: string): Promise<ChatSettings> {
    const row = await this.db.prepare(`SELECT chat_settings_json as j FROM user_settings WHERE user_id = ?`).bind(userId).first<{ j: string }>();
    if (!row) return { ...DEFAULT_CHAT_SETTINGS };
    try { return ChatSettingsSchema.parse({ ...DEFAULT_CHAT_SETTINGS, ...JSON.parse(row.j) }); } catch { return { ...DEFAULT_CHAT_SETTINGS }; }
  }
  async putChat(userId: string, settings: ChatSettings): Promise<ChatSettings> {
    const value = ChatSettingsSchema.parse(settings);
    await this.db.prepare(`INSERT INTO user_settings (user_id, chat_settings_json) VALUES (?, ?)
      ON CONFLICT(user_id) DO UPDATE SET chat_settings_json = excluded.chat_settings_json, updated_at = datetime('now')`).bind(userId, JSON.stringify(value)).run();
    return value;
  }
}

export class AgentRunRepository {
  constructor(private db: D1Database) {}
  async create(run: { id: string; userId: string; conversationId: string | null; messageId: string | null; agentKey: AgentKey; provider: string; model: string | null; effort: string | null }): Promise<void> {
    await this.db.prepare(`INSERT INTO agent_runs (id, user_id, conversation_id, message_id, agent_key, provider, model, effort) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
      .bind(run.id, run.userId, run.conversationId, run.messageId, run.agentKey, run.provider, run.model, run.effort).run();
  }
  async finish(id: string, result: { status: string; error: string | null; usage: unknown; durationMs: number; model: string | null }): Promise<void> {
    await this.db.prepare(`UPDATE agent_runs SET status = ?, error = ?, usage_json = ?, duration_ms = ?, model = COALESCE(?, model), finished_at = datetime('now') WHERE id = ?`)
      .bind(result.status, result.error, result.usage ? JSON.stringify(result.usage) : null, result.durationMs, result.model, id).run();
  }
  /** Calls in the last 24 hours (rolling window, so no timezone edge cases). */
  async countLastDay(userId: string, agentKey: AgentKey): Promise<number> {
    const row = await this.db.prepare(`SELECT COUNT(*) as n FROM agent_runs WHERE user_id = ? AND agent_key = ? AND created_at > datetime('now', '-1 day') AND status != 'canceled'`)
      .bind(userId, agentKey).first<{ n: number }>();
    return Number(row?.n ?? 0);
  }
  async usage(userId: string): Promise<Array<{ agentKey: string; calls24h: number; calls7d: number; errors24h: number; avgMs: number | null; lastAt: string | null }>> {
    const res = await this.db.prepare(`SELECT agent_key as agentKey,
        SUM(CASE WHEN created_at > datetime('now', '-1 day') AND status != 'canceled' THEN 1 ELSE 0 END) as calls24h,
        SUM(CASE WHEN status != 'canceled' THEN 1 ELSE 0 END) as calls7d,
        SUM(CASE WHEN created_at > datetime('now', '-1 day') AND status NOT IN ('ok', 'canceled', 'running') THEN 1 ELSE 0 END) as errors24h,
        AVG(duration_ms) as avgMs, MAX(created_at) as lastAt
      FROM agent_runs WHERE user_id = ? AND created_at > datetime('now', '-7 days') GROUP BY agent_key`).bind(userId).all<any>();
    return (res.results || []).map((r) => ({ agentKey: r.agentKey, calls24h: Number(r.calls24h), calls7d: Number(r.calls7d), errors24h: Number(r.errors24h), avgMs: r.avgMs === null ? null : Math.round(r.avgMs), lastAt: r.lastAt }));
  }
}
