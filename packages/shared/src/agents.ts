/**
 * Espera 2.0 agent domain + the wire protocol between the Cloudflare control
 * plane (AgentLink Durable Object) and agentd (the CLI runner on the agent
 * server). Nothing here is specific to one vendor: models and effort levels are
 * whatever the installed CLI reports at runtime.
 */
import { z } from 'zod';
import type { Message } from './types/domain.js';

/** Persona slots. Each slot is backed by one CLI provider (configurable). */
export const AGENT_KEYS = ['claude', 'gpt', 'gemini'] as const;
export const AgentKeySchema = z.enum(AGENT_KEYS);
export type AgentKey = z.infer<typeof AgentKeySchema>;

/** CLI providers agentd knows how to drive. Ids match Paseo provider ids. */
export const CLI_PROVIDERS = ['claude', 'codex', 'antigravity'] as const;
export const CliProviderSchema = z.enum(CLI_PROVIDERS);
export type CliProvider = z.infer<typeof CliProviderSchema>;

export const DEFAULT_AGENT_PROVIDER: Record<AgentKey, CliProvider> = {
  claude: 'claude',
  gpt: 'codex',
  gemini: 'antigravity',
};

export const EffortOptionSchema = z.object({
  id: z.string().min(1).max(64),
  label: z.string().max(128).optional(),
  isDefault: z.boolean().optional(),
});
export type EffortOption = z.infer<typeof EffortOptionSchema>;

export const ModelOptionSchema = z.object({
  id: z.string().min(1).max(200),
  label: z.string().max(200).optional(),
  isDefault: z.boolean().optional(),
  efforts: z.array(EffortOptionSchema).max(32).default([]),
});
export type ModelOption = z.infer<typeof ModelOptionSchema>;

/** Sign-in state of one CLI for one server user. null = unknown / not checked. */
export const AuthProbeSchema = z.object({
  authenticated: z.boolean().nullable(),
  detail: z.string().max(500).nullable(),
});
export type AuthProbe = z.infer<typeof AuthProbeSchema>;

export const ProviderStatusSchema = z.object({
  provider: CliProviderSchema,
  installed: z.boolean(),
  version: z.string().max(200).nullable(),
  /** null = unknown (could not check without spending quota). */
  authenticated: z.boolean().nullable(),
  authDetail: z.string().max(500).nullable(),
  models: z.array(ModelOptionSchema).max(200),
  /** Where the model catalog came from, e.g. "paseo", "codex debug models". */
  catalogSource: z.string().max(100).nullable(),
  error: z.string().max(1000).nullable(),
  /** Sign-in for the work-mode user (espera, runs Paseo). `authenticated` above is the chat user. */
  workAuth: AuthProbeSchema.nullable().default(null),
});
export type ProviderStatus = z.infer<typeof ProviderStatusSchema>;

export const HostMetricsSchema = z.object({
  hostname: z.string().max(255),
  platform: z.string().max(100),
  memTotalMb: z.number(),
  memAvailableMb: z.number(),
  swapTotalMb: z.number(),
  swapUsedMb: z.number(),
  load1: z.number(),
  uptimeSec: z.number(),
  diskTotalGb: z.number().nullable(),
  diskFreeGb: z.number().nullable(),
  activeRuns: z.number().int(),
  peakRssMb: z.record(z.string(), z.number()).default({}),
});
export type HostMetrics = z.infer<typeof HostMetricsSchema>;

/** Lowest-first ordering for well-known effort ids; unknown ids keep catalog order. */
const EFFORT_RANK = ['none', 'off', 'minimal', 'min', 'lowest', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'ultracode'];

export function lowestEffort(efforts: EffortOption[]): string | null {
  if (!efforts.length) return null;
  let best: EffortOption | null = null;
  let bestRank = Number.POSITIVE_INFINITY;
  efforts.forEach((effort, index) => {
    const known = EFFORT_RANK.indexOf(effort.id.toLowerCase());
    const rank = known >= 0 ? known : EFFORT_RANK.length + index;
    if (rank < bestRank) { best = effort; bestRank = rank; }
  });
  return (best as EffortOption | null)?.id ?? null;
}

export function defaultModel(models: ModelOption[]): ModelOption | null {
  return models.find((m) => m.isDefault) ?? models[0] ?? null;
}

// ---------------------------------------------------------------------------
// Link protocol (WebSocket, JSON text frames)
// ---------------------------------------------------------------------------

export const LINK_PROTOCOL_VERSION = 1;

/** A chat-mode run: one CLI turn with all tools disabled. */
export const RunStartSchema = z.object({
  type: z.literal('run.start'),
  runId: z.string().min(1).max(100),
  provider: CliProviderSchema,
  model: z.string().max(200).nullable(),
  effort: z.string().max(64).nullable(),
  systemPrompt: z.string().max(200_000),
  prompt: z.string().min(1).max(400_000),
  timeoutMs: z.number().int().min(5_000).max(30 * 60_000),
});
export type RunStart = z.infer<typeof RunStartSchema>;

export const RpcRequestSchema = z.object({
  type: z.literal('rpc'),
  id: z.string().min(1).max(100),
  method: z.string().min(1).max(100),
  params: z.unknown().optional(),
});
export type RpcRequest = z.infer<typeof RpcRequestSchema>;

export const ServerToAgentdSchema = z.discriminatedUnion('type', [
  RunStartSchema,
  z.object({ type: z.literal('run.cancel'), runId: z.string().min(1).max(100) }),
  z.object({ type: z.literal('ack'), outboxIds: z.array(z.number().int()).max(1000) }),
  RpcRequestSchema,
  z.object({ type: z.literal('ping'), t: z.number() }),
  z.object({ type: z.literal('config'), mcpUrl: z.string().url().nullable(), mcpTokens: z.record(z.string(), z.string()).default({}) }),
]);
export type ServerToAgentd = z.infer<typeof ServerToAgentdSchema>;

export const RunUsageSchema = z.object({
  inputTokens: z.number().optional(),
  outputTokens: z.number().optional(),
  thinkingTokens: z.number().optional(),
  totalTokens: z.number().optional(),
}).partial();

export const RunEventSchema = z.object({
  type: z.literal('run.event'),
  outboxId: z.number().int().optional(),
  runId: z.string().min(1).max(100),
  seq: z.number().int().min(0),
  kind: z.enum(['started', 'delta', 'status']),
  text: z.string().max(200_000).optional(),
});
export type RunEvent = z.infer<typeof RunEventSchema>;

export const RunResultSchema = z.object({
  type: z.literal('run.result'),
  outboxId: z.number().int().optional(),
  runId: z.string().min(1).max(100),
  status: z.enum(['ok', 'error', 'canceled', 'timeout', 'auth_required', 'quota_exceeded']),
  text: z.string().max(400_000),
  error: z.string().max(4000).nullable(),
  usage: RunUsageSchema.nullable(),
  model: z.string().max(200).nullable(),
  effort: z.string().max(64).nullable(),
  durationMs: z.number().int().min(0),
});
export type RunResult = z.infer<typeof RunResultSchema>;

export const AgentdToServerSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('hello'),
    protocol: z.number().int(),
    agentdVersion: z.string().max(100),
    providers: z.array(ProviderStatusSchema).max(10),
    metrics: HostMetricsSchema.nullable(),
    paseo: z.object({ connected: z.boolean(), version: z.string().nullable(), error: z.string().nullable() }),
    /** gh sign-in of the work-mode user (clone/push/PRs). */
    github: AuthProbeSchema.nullable().default(null),
  }),
  z.object({ type: z.literal('providers'), providers: z.array(ProviderStatusSchema).max(10), github: AuthProbeSchema.nullable().default(null) }),
  z.object({ type: z.literal('metrics'), metrics: HostMetricsSchema }),
  RunEventSchema,
  RunResultSchema,
  z.object({ type: z.literal('rpc.result'), id: z.string().max(100), ok: z.boolean(), result: z.unknown().optional(), error: z.string().max(4000).optional() }),
  z.object({ type: z.literal('work.event'), event: z.record(z.string(), z.unknown()) }),
  z.object({ type: z.literal('pong'), t: z.number() }),
]);
export type AgentdToServer = z.infer<typeof AgentdToServerSchema>;

// ---------------------------------------------------------------------------
// Room / agent chat (browser ↔ control plane)
// ---------------------------------------------------------------------------

export const ROOM_MODES = ['direct', 'group', 'debate', 'orchestrate'] as const;
export const RoomModeSchema = z.enum(ROOM_MODES);
export type RoomMode = z.infer<typeof RoomModeSchema>;

export const ReplyStyleSchema = z.enum(['sequential', 'parallel']);
export type ReplyStyle = z.infer<typeof ReplyStyleSchema>;

export const MAX_DEBATE_TURNS_HARD_LIMIT = 30;

export const ModelChoiceSchema = z.object({
  model: z.string().max(200).nullable().optional(),
  effort: z.string().max(64).nullable().optional(),
});
export type ModelChoice = z.infer<typeof ModelChoiceSchema>;

export const MAX_ORCHESTRATION_ROUNDS = 6;
/** Work-mode checkouts live here on the agent server (`repo` names a folder inside it). */
export const DEFAULT_WORK_ROOT = '/home/espera/work';

/** Saved per room: model picks and, for orchestrate rooms, the conductor setup. */
export const RoomSettingsSchema = z.object({
  /** Per-AI model/effort for this room (overrides the AI's default; a turn can override again). */
  models: z.partialRecord(AgentKeySchema, ModelChoiceSchema).default({}),
  /** Orchestrate: the AI that plans, delegates and reports. */
  conductor: AgentKeySchema.optional(),
  /** Orchestrate: delegate → review cycles before the conductor must give a final answer. */
  maxRounds: z.number().int().min(1).max(MAX_ORCHESTRATION_ROUNDS).default(3),
  /** Orchestrate: may the conductor start work-mode (Paseo) agents? They still ask for approval. */
  allowWork: z.boolean().default(true),
}).strict();
export type RoomSettings = z.infer<typeof RoomSettingsSchema>;

export const CreateRoomSchema = z.object({
  mode: RoomModeSchema,
  participants: z.array(AgentKeySchema).min(1).max(AGENT_KEYS.length),
  title: z.string().max(200).optional(),
  projectId: z.string().max(100).nullable().optional(),
  settings: RoomSettingsSchema.partial().optional(),
}).refine((v) => v.mode !== 'direct' || v.participants.length === 1, { message: 'direct rooms have exactly one participant' })
  .refine((v) => new Set(v.participants).size === v.participants.length, { message: 'duplicate participants' })
  .refine((v) => v.mode !== 'orchestrate' || v.participants.length >= 2, { message: 'orchestrate rooms need a conductor and at least one other AI' })
  .refine((v) => v.mode !== 'orchestrate' || !v.settings?.conductor || v.participants.includes(v.settings.conductor), { message: 'the conductor must be a participant' });

export const RoomSettingsPatchSchema = z.object({
  models: z.partialRecord(AgentKeySchema, ModelChoiceSchema.nullable()).optional(),
  conductor: AgentKeySchema.optional(),
  maxRounds: z.number().int().min(1).max(MAX_ORCHESTRATION_ROUNDS).optional(),
  allowWork: z.boolean().optional(),
}).strict();

export const RoomTurnSchema = z.object({
  content: z.string().min(1).max(20_000),
  /** Agents explicitly @mentioned; empty = all participants (group) / the one agent (direct). */
  mentions: z.array(AgentKeySchema).max(AGENT_KEYS.length).default([]),
  replyStyle: ReplyStyleSchema.default('sequential'),
  /** Debate only: how many AI turns to run after the user message. */
  maxTurns: z.number().int().min(1).max(MAX_DEBATE_TURNS_HARD_LIMIT).optional(),
  /** Per-turn overrides (otherwise agent profile → lowest supported effort). */
  overrides: z.partialRecord(AgentKeySchema, ModelChoiceSchema).optional(),
});
export type RoomTurnInput = z.infer<typeof RoomTurnSchema>;

/** Parse @mentions in free text, e.g. "@claude @gpt 의견?" (also Korean aliases). */
const MENTION_ALIASES: Record<string, AgentKey> = {
  claude: 'claude', '클로드': 'claude',
  gpt: 'gpt', codex: 'gpt', chatgpt: 'gpt', '지피티': 'gpt', '코덱스': 'gpt',
  gemini: 'gemini', antigravity: 'gemini', agy: 'gemini', '제미나이': 'gemini', '제미니': 'gemini',
};
export function parseMentions(text: string): AgentKey[] {
  const found: AgentKey[] = [];
  for (const match of text.matchAll(/@([\p{L}\p{N}_-]+)/gu)) {
    const key = MENTION_ALIASES[match[1].toLowerCase()];
    if (key && !found.includes(key)) found.push(key);
  }
  return found;
}

export const AgentProfileUpdateSchema = z.object({
  displayName: z.string().min(1).max(60).optional(),
  provider: CliProviderSchema.optional(),
  instructions: z.string().max(8000).optional(),
  toneAndManner: z.string().max(2000).optional(),
  principles: z.array(z.string().min(1).max(500)).max(20).optional(),
  chatModel: z.string().max(200).nullable().optional(),
  chatEffort: z.string().max(64).nullable().optional(),
  workModel: z.string().max(200).nullable().optional(),
  workEffort: z.string().max(64).nullable().optional(),
  dailyCallLimit: z.number().int().min(0).max(10_000).optional(),
  enabled: z.boolean().optional(),
  changeReason: z.string().max(300).optional(),
});
export type AgentProfileUpdate = z.infer<typeof AgentProfileUpdateSchema>;

export interface AgentProfile {
  agentKey: AgentKey;
  displayName: string;
  provider: CliProvider;
  instructions: string;
  toneAndManner: string;
  principles: string[];
  chatModel: string | null;
  chatEffort: string | null;
  workModel: string | null;
  workEffort: string | null;
  dailyCallLimit: number;
  enabled: boolean;
  version: number;
  updatedAt: string;
}

export const ChatSettingsSchema = z.object({
  defaultMaxTurns: z.number().int().min(1).max(MAX_DEBATE_TURNS_HARD_LIMIT),
  runTimeoutSec: z.number().int().min(30).max(1800),
  memoryExtraction: z.boolean(),
});
export type ChatSettings = z.infer<typeof ChatSettingsSchema>;
export const DEFAULT_CHAT_SETTINGS: ChatSettings = { defaultMaxTurns: 6, runTimeoutSec: 300, memoryExtraction: false };

/** Memory visibility: shared with every AI, or private to one persona. */
export const MemoryScopeSchema = z.union([z.literal('shared'), z.enum(['agent:claude', 'agent:gpt', 'agent:gemini'])]);
export type MemoryScope = z.infer<typeof MemoryScopeSchema>;
export function agentScope(key: AgentKey): MemoryScope { return `agent:${key}` as MemoryScope; }
export function scopesVisibleTo(key: AgentKey): MemoryScope[] { return ['shared', agentScope(key)]; }

/** Browser stream events for a room (SSE). */
export type RoomStreamEvent =
  | { type: 'turn.queued'; seq: number; runId: string; agentKey: AgentKey; messageId: string }
  | { type: 'turn.delta'; seq: number; runId: string; agentKey: AgentKey; text: string }
  | { type: 'turn.done'; seq: number; runId: string; agentKey: AgentKey; messageId: string; status: string; error: string | null }
  | { type: 'room.state'; seq: number; status: 'idle' | 'running' | 'stopping'; turnsDone: number; maxTurns: number; pending: AgentKey[];
      /** Orchestrate rooms: where the conductor's cycle is. */
      orchestration?: { phase: 'conduct' | 'delegates' | 'final'; round: number; maxRounds: number; waitingWork: number } | null }
  /** A message created or rewritten outside the run stream (e.g. a work-mode delegation card). */
  | { type: 'room.message'; seq: number; message: Message }
  | { type: 'room.notice'; seq: number; level: 'info' | 'warn' | 'error'; text: string };

// Work mode (Paseo bridge) ---------------------------------------------------

export const WorkCreateSchema = z.object({
  agentKey: AgentKeySchema,
  prompt: z.string().min(1).max(20_000),
  cwd: z.string().min(1).max(1000),
  model: z.string().max(200).nullable().optional(),
  effort: z.string().max(64).nullable().optional(),
  modeId: z.string().max(100).nullable().optional(),
  worktree: z.boolean().default(true),
  branch: z.string().max(200).regex(/^[A-Za-z0-9._/-]*$/).optional(),
  title: z.string().max(200).optional(),
});
export type WorkCreateInput = z.infer<typeof WorkCreateSchema>;

export const WorkSendSchema = z.object({ text: z.string().min(1).max(20_000) });
export const WorkPermissionSchema = z.object({
  requestId: z.string().min(1).max(200),
  decision: z.enum(['allow', 'deny']),
  message: z.string().max(1000).optional(),
});
