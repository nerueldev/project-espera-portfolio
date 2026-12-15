-- Espera 2.0: AI personas backed by subscription CLIs, multi-agent rooms,
-- scoped memory (shared vs. private to one AI), usage accounting, work index.

-- Rooms reuse conversations. 'byok' = 1.0 API-key chat (kept working).
ALTER TABLE conversations ADD COLUMN mode TEXT NOT NULL DEFAULT 'byok';
ALTER TABLE conversations ADD COLUMN participants_json TEXT NOT NULL DEFAULT '[]';

-- Which AI wrote an assistant message, and how its CLI run ended.
ALTER TABLE messages ADD COLUMN agent_key TEXT;
ALTER TABLE messages ADD COLUMN run_status TEXT;

-- Memory visibility: 'shared' (every AI) or 'agent:<key>' (one AI only).
-- Everything carried over from 1.0 stays shared, as it was.
ALTER TABLE memories ADD COLUMN scope TEXT NOT NULL DEFAULT 'shared';
CREATE INDEX IF NOT EXISTS idx_memories_scope ON memories(user_id, scope, status);

CREATE TABLE IF NOT EXISTS agent_profiles (
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    agent_key TEXT NOT NULL CHECK(agent_key IN ('claude', 'gpt', 'gemini')),
    display_name TEXT NOT NULL,
    provider TEXT NOT NULL CHECK(provider IN ('claude', 'codex', 'antigravity')),
    instructions TEXT NOT NULL DEFAULT '',
    tone_and_manner TEXT NOT NULL DEFAULT '',
    principles_json TEXT NOT NULL DEFAULT '[]',
    chat_model TEXT,
    chat_effort TEXT,
    work_model TEXT,
    work_effort TEXT,
    daily_call_limit INTEGER NOT NULL DEFAULT 100 CHECK(daily_call_limit >= 0),
    enabled INTEGER NOT NULL DEFAULT 1,
    version INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (user_id, agent_key)
);

CREATE TABLE IF NOT EXISTS agent_profile_revisions (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    agent_key TEXT NOT NULL,
    version INTEGER NOT NULL,
    snapshot_json TEXT NOT NULL,
    change_reason TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_agent_profile_revisions ON agent_profile_revisions(user_id, agent_key, version);

-- One row per CLI call: quota enforcement and the usage dashboard.
CREATE TABLE IF NOT EXISTS agent_runs (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    conversation_id TEXT REFERENCES conversations(id) ON DELETE SET NULL,
    message_id TEXT,
    agent_key TEXT NOT NULL,
    provider TEXT NOT NULL,
    model TEXT,
    effort TEXT,
    status TEXT NOT NULL DEFAULT 'running',
    error TEXT,
    usage_json TEXT,
    duration_ms INTEGER,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    finished_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_agent_runs_quota ON agent_runs(user_id, agent_key, created_at);

CREATE TABLE IF NOT EXISTS user_settings (
    user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    chat_settings_json TEXT NOT NULL DEFAULT '{}',
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Index of work-mode agents started from Espera (Paseo stores the real state).
CREATE TABLE IF NOT EXISTS work_tasks (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    agent_key TEXT NOT NULL,
    title TEXT NOT NULL,
    cwd TEXT NOT NULL,
    prompt TEXT NOT NULL,
    last_status TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_work_tasks_user ON work_tasks(user_id, created_at);
