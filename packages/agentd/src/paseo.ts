import { createPaseoApi, type PaseoApi } from '@getpaseo/client';
import { DaemonClient } from '@getpaseo/client/internal/daemon-client';
import type { CliProvider, ModelOption, WorkCreateInput } from '@espera/shared';
import type { Exec } from './catalog.js';

const DANGEROUS_MODE = /bypass|danger|full.?access|yolo|unrestricted|allow.?all/i;
const MAX_DELEGATION_PAGES = 10;

function validateDelegationId(id: unknown): asserts id is string {
  // Room message IDs are msg_ followed by crypto.randomUUID().
  if (typeof id !== 'string' || !/^msg_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id)) {
    throw new Error('Invalid delegationId');
  }
}

function validateModeId(modeId: unknown): asserts modeId is string {
  if (typeof modeId !== 'string' || !modeId.trim() || DANGEROUS_MODE.test(modeId)) {
    throw new Error('Invalid or dangerous Paseo permission mode');
  }
}

/**
 * Work-mode bridge to the local Paseo daemon (official SDK @getpaseo/client).
 * Paseo owns agent processes, worktrees, timelines and permission prompts, and
 * keeps them across client disconnects and daemon restarts. All work RPCs use
 * the authenticated connection so agentd needs no access to Paseo's home.
 */
export class PaseoBridge {
  private connection: { daemon: DaemonClient; api: PaseoApi } | null = null;
  private connecting: Promise<void> | null = null;
  public version: string | null = null;
  public lastError: string | null = null;

  constructor(private options: { url: string; password: string | null; exec: Exec; paseoHome?: string | null; onEvent?: (event: Record<string, unknown>) => void }) {}

  get connected(): boolean {
    return this.connection?.daemon.getConnectionState().status === 'connected';
  }

  async connect(): Promise<void> {
    if (this.connected) return;
    if (this.connecting) return this.connecting;
    this.connecting = (async () => {
      try {
        await this.close();
        const daemon = new DaemonClient({
          url: this.options.url,
          password: this.options.password ?? undefined,
          clientId: 'espera-agentd',
          clientType: 'cli',
          connectTimeoutMs: 10_000,
          reconnect: { enabled: true, baseDelayMs: 1000, maxDelayMs: 30_000 },
        });
        // With reconnect enabled the SDK may keep retrying; never block agentd on it.
        let timer: NodeJS.Timeout | undefined;
        try {
          await Promise.race([
            daemon.connect(),
            new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('paseo daemon did not answer within 12s')), 12_000); }),
          ]);
        } catch (error) {
          await daemon.close().catch(() => undefined);
          throw error;
        } finally {
          clearTimeout(timer);
        }
        const client = createPaseoApi(daemon);
        this.connection = { daemon, api: client };
        this.lastError = null;
        const version = await this.options.exec('paseo', ['--version'], 15_000);
        this.version = version.code === 0 ? version.stdout.trim() : null;
        // Forward directory updates so the web UI can show live status and pending approvals.
        client.agents.subscribe((update) => this.options.onEvent?.({ kind: 'agent_update', update: compact(update) }));
        await client.agents.list({ subscribe: {} }).catch(() => undefined);
      } catch (error) {
        this.lastError = error instanceof Error ? error.message : String(error);
        throw error;
      } finally {
        this.connecting = null;
      }
    })();
    return this.connecting;
  }

  private async getConnection() {
    if (!this.connected) await this.connect();
    if (!this.connection) throw new Error('paseo daemon not connected');
    return this.connection;
  }

  private async api(): Promise<PaseoApi> {
    return (await this.getConnection()).api;
  }

  async listModels(provider: CliProvider): Promise<ModelOption[]> {
    // Catalog probing must not wait on a daemon that is down.
    if (!this.connected || !this.connection) throw new Error('paseo daemon not connected');
    const client = this.connection.api;
    const result: any = await client.providers.listModels(provider);
    const models: any[] = Array.isArray(result?.models) ? result.models : [];
    return models.filter((m) => typeof m?.id === 'string').map((m) => ({
      id: m.id,
      label: typeof m.label === 'string' ? m.label : m.id,
      isDefault: m.isDefault === true,
      efforts: Array.isArray(m.thinkingOptions)
        ? m.thinkingOptions.filter((t: any) => typeof t?.id === 'string').map((t: any) => ({ id: t.id, label: t.label ?? t.id, isDefault: t.isDefault === true || t.id === m.defaultThinkingOptionId }))
        : [],
    }));
  }

  async rpc(method: string, params: any): Promise<unknown> {
    switch (method) {
      case 'work.providers': {
        const client = await this.api();
        const available: any = await client.providers.listAvailable();
        const providers = [];
        for (const entry of available?.providers ?? []) {
          if (!['claude', 'codex', 'antigravity'].includes(entry.provider)) continue;
          let models: ModelOption[] = [];
          let modes: unknown[] = [];
          if (entry.available) {
            models = await this.listModels(entry.provider).catch(() => []);
            const modeResult: any = await client.providers.listModes(entry.provider).catch(() => null);
            if (Array.isArray(modeResult?.modes)) {
              modes = modeResult.modes
                .filter((mode: any) => typeof mode?.id === 'string' && !DANGEROUS_MODE.test(mode.id) &&
                  !DANGEROUS_MODE.test(mode.label ?? '') && mode.permissionTier !== 'dangerous')
                .map(({ id, label, description, permissionTier }: any) => ({ id, label, description, permissionTier }));
            }
          }
          providers.push({ provider: entry.provider, available: entry.available === true, error: entry.error ?? null, models, modes });
        }
        return { providers };
      }
      case 'work.list': {
        const client = await this.api();
        const page: any = await client.agents.list({});
        return { agents: (page?.entries ?? []).map((e: any) => summarizeAgent(e.agent ?? e)) };
      }
      case 'work.findDelegation': {
        const delegationId: unknown = params?.delegationId;
        validateDelegationId(delegationId);
        const client = await this.api();
        const filter = { labels: { source: 'espera', esperaDelegationId: delegationId }, includeArchived: true };
        let agentId: string | null = null;
        let cursor: string | undefined;
        for (let i = 0; i < MAX_DELEGATION_PAGES; i++) {
          const { entries, pageInfo } = await client.agents.list({ filter, page: { limit: 200, cursor } });
          for (const { agent } of entries) {
            if (agent.labels?.source !== 'espera' || agent.labels.esperaDelegationId !== delegationId) continue;
            if (agentId !== null && agentId !== agent.id) throw new Error('Ambiguous delegationId');
            agentId = agent.id;
          }
          if (!pageInfo.hasMore) return { agentId };
          if (!pageInfo.nextCursor || pageInfo.nextCursor === cursor) break;
          cursor = pageInfo.nextCursor;
        }
        // A partial scan cannot establish absence or uniqueness after a lost reply.
        throw new Error('Incomplete delegation lookup');
      }
      case 'work.get': {
        const client = await this.api();
        const handle = client.agents.ref(String(params.agentId));
        const refreshed: any = await handle.refresh();
        if (!refreshed) return { agent: null };
        const timeline: any = await handle.timeline.refetch({ direction: 'tail', limit: Math.min(Number(params.limit) || 80, 300) } as any).catch((e: unknown) => ({ error: String(e) }));
        return { agent: summarizeAgent(refreshed.agent), timeline: normalizeTimeline(timeline) };
      }
      case 'work.create': {
        const input = params as WorkCreateInput & { provider: CliProvider; mcpServers?: Record<string, unknown>; delegationId?: string };
        if (input.modeId != null) validateModeId(input.modeId);
        if (input.delegationId !== undefined) validateDelegationId(input.delegationId);
        const client = await this.api();
        // Paseo 0.20 wants "provider/model": with no model chosen, use the provider's default.
        let model = input.model ?? null;
        if (!model) {
          const models = await this.listModels(input.provider).catch(() => [] as ModelOption[]);
          model = (models.find((m) => m.isDefault) ?? models[0])?.id ?? null;
          if (!model) throw new Error(`${input.provider}: 작업 모드에서 쓸 모델을 찾지 못했습니다. 작업용 CLI 로그인 상태를 확인하세요.`);
        }
        const providerSpec = `${input.provider}/${model}`;
        const options: any = {
          config: {
            provider: providerSpec,
            ...(input.effort ? { thinkingOptionId: input.effort } : {}),
            ...(input.modeId ? { modeId: input.modeId } : {}),
            ...(input.mcpServers ? { mcpServers: input.mcpServers } : {}),
          },
          cwd: input.cwd,
          prompt: input.prompt,
          title: input.title ?? input.prompt.slice(0, 60),
          labels: {
            source: 'espera', agent: input.agentKey,
            ...(input.delegationId ? { esperaDelegationId: input.delegationId } : {}),
          },
        };
        if (input.worktree) options.worktree = { mode: 'branch-off', newBranch: input.branch || `espera/${input.agentKey}-${Date.now().toString(36)}` };
        const handle = await client.agents.create(options);
        return { agentId: handle.id };
      }
      case 'work.setMode': {
        const modeId: unknown = params.modeId;
        validateModeId(modeId);
        const { daemon } = await this.getConnection();
        await daemon.setAgentMode(String(params.agentId), modeId);
        return { ok: true };
      }
      case 'work.send': {
        const client = await this.api();
        await client.agents.ref(String(params.agentId)).send(String(params.text));
        return { ok: true };
      }
      case 'work.permission': {
        const client = await this.api();
        const response = params.decision === 'allow' ? { behavior: 'allow' as const } : { behavior: 'deny' as const, message: params.message ?? 'Denied from Espera' };
        await client.agents.ref(String(params.agentId)).respondToPermission({ requestId: String(params.requestId), response });
        return { ok: true };
      }
      case 'work.stop': {
        const { daemon } = await this.getConnection();
        await daemon.cancelAgent(String(params.agentId));
        return { ok: true };
      }
      case 'work.archive': {
        const client = await this.api();
        await client.agents.ref(String(params.agentId)).archive();
        return { ok: true };
      }
      case 'paseo.pair': {
        const { daemon } = await this.getConnection();
        const { relayEnabled, url, qr } = await daemon.getDaemonPairingOffer({ timeout: 15_000 });
        if (!relayEnabled || !url) throw new Error('Relay pairing is disabled for this Paseo daemon');
        return { relayEnabled, url, qr };
      }
      default:
        throw new Error(`unknown method ${method}`);
    }
  }

  async close(): Promise<void> {
    const connection = this.connection;
    this.connection = null;
    if (!connection) return;
    await connection.api.dispose().catch(() => undefined);
    await connection.daemon.close().catch(() => undefined);
  }
}

export function summarizeAgent(agent: any) {
  if (!agent || typeof agent !== 'object') return null;
  return {
    id: agent.id,
    title: agent.title ?? null,
    provider: agent.provider ?? agent.config?.provider ?? null,
    model: agent.model ?? agent.config?.model ?? null,
    status: agent.status ?? null,
    cwd: agent.cwd ?? null,
    labels: agent.labels ?? {},
    createdAt: agent.createdAt ?? null,
    updatedAt: agent.updatedAt ?? agent.lastActivityAt ?? null,
    archivedAt: agent.archivedAt ?? null,
    lastError: agent.lastError ?? null,
    pendingPermissions: Array.isArray(agent.pendingPermissions)
      ? agent.pendingPermissions.map((p: any) => ({ id: p.id, name: p.name, kind: p.kind, title: p.title ?? null, description: p.description ?? null, input: truncateJson(p.input, 2000) }))
      : [],
  };
}

/** Flattens timeline pages into display items; unknown item types are kept by type only. */
export function normalizeTimeline(payload: any): Array<Record<string, unknown>> {
  if (!payload || typeof payload !== 'object') return [];
  if ('error' in payload && Object.keys(payload).length === 1) return [{ type: 'error', message: String(payload.error) }];
  const out: Array<Record<string, unknown>> = [];
  const visit = (node: any, depth: number) => {
    if (!node || depth > 4) return;
    if (Array.isArray(node)) { node.forEach((n) => visit(n, depth + 1)); return; }
    if (typeof node !== 'object') return;
    const item = node.item && typeof node.item === 'object' ? node.item : node;
    if (typeof item.type === 'string' && ['user_message', 'assistant_message', 'reasoning', 'tool_call', 'todo', 'error', 'notification'].includes(item.type)) {
      out.push(compactItem(item));
      return;
    }
    for (const key of ['entries', 'items', 'turns', 'timeline']) if (key in node) visit(node[key], depth + 1);
  };
  visit(payload, 0);
  return out.slice(-300);
}

function compactItem(item: any): Record<string, unknown> {
  switch (item.type) {
    case 'user_message':
    case 'assistant_message':
    case 'reasoning':
      return { type: item.type, text: String(item.text ?? '').slice(0, 20_000) };
    case 'tool_call':
      return { type: 'tool_call', name: item.name ?? item.toolName ?? null, status: item.status ?? null, detail: truncateJson(item.detail ?? item.input, 1500) };
    case 'todo':
      return { type: 'todo', items: Array.isArray(item.items) ? item.items.slice(0, 30).map((t: any) => ({ text: t.text ?? t.content ?? '', status: t.status ?? null })) : [] };
    default:
      return { type: item.type, message: String(item.message ?? '').slice(0, 2000), level: item.level ?? null };
  }
}

function truncateJson(value: unknown, max: number): string | null {
  if (value === undefined || value === null) return null;
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

function compact(update: unknown): unknown {
  const text = JSON.stringify(update ?? null);
  if (text.length <= 20_000) return update;
  return { truncated: true, preview: text.slice(0, 2000) };
}
