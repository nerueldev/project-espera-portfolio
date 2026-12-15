import { join } from 'node:path';
import {
  LINK_PROTOCOL_VERSION,
  ServerToAgentdSchema,
  type AuthProbe,
  type CliProvider,
  type ProviderStatus,
  type RunStart,
} from '@espera/shared';
import type { CliAdapter } from './cli/types.js';
import { startRun, type RunHandle } from './cli/runner.js';
import { detectProvider, probeGithub, probeWorkAuth, type Exec, type WorkProbe } from './catalog.js';
import type { Outbox } from './outbox.js';
import { collectMetrics, MemoryWatermark } from './metrics.js';
import type { PaseoBridge } from './paseo.js';

declare const AGENTD_VERSION: string;
export const VERSION = typeof AGENTD_VERSION === 'string' ? AGENTD_VERSION : 'dev';

export interface AgentdDeps {
  adapters: Record<CliProvider, CliAdapter>;
  outbox: Outbox;
  exec: Exec;
  paseo: PaseoBridge | null;
  send: (message: Record<string, unknown>) => boolean;
  stateDir: string;
  maxConcurrentRuns: number;
  runAs: { user: string; wrapper: string } | null;
  log: (message: string) => void;
  extraEnv?: Record<string, string>;
  /** Read-only sign-in probe for the work-mode (Paseo) user; null when not configured. */
  workProbe?: WorkProbe | null;
}

interface QueuedRun { start: RunStart; handle: RunHandle | null; canceled: boolean }

export class Agentd {
  private providers: ProviderStatus[] = [];
  private github: AuthProbe | null = null;
  private runs = new Map<string, QueuedRun>();
  private queue: string[] = [];
  private active = 0;
  private seenRunIds: string[] = [];
  private peakRssMb: Record<string, number> = {};
  private watermark = new MemoryWatermark();
  private mcp: { url: string | null; tokens: Record<string, string> } = { url: null, tokens: {} };

  constructor(private deps: AgentdDeps) {}

  get activeRuns(): number { return this.active; }

  async refreshProviders(): Promise<ProviderStatus[]> {
    const list: ProviderStatus[] = [];
    for (const provider of ['claude', 'codex', 'antigravity'] as CliProvider[]) {
      const paseoCatalog = this.deps.paseo?.connected ? { listModels: (p: CliProvider) => this.deps.paseo!.listModels(p) } : null;
      list.push(await detectProvider(provider, this.deps.exec, paseoCatalog, this.deps.adapters[provider]?.binary).catch((error) => ({
        provider, installed: false, version: null, authenticated: null, authDetail: null, models: [], catalogSource: null,
        error: error instanceof Error ? error.message : String(error), workAuth: null,
      })));
    }
    const probe = this.deps.workProbe;
    if (probe) {
      await Promise.all(list.map(async (status) => {
        if (!status.installed) return;
        status.workAuth = await probeWorkAuth(status.provider, probe).catch((error) => ({ authenticated: null, detail: String(error).slice(0, 200) }));
      }));
      this.github = await probeGithub(probe).catch((error) => ({ authenticated: null, detail: String(error).slice(0, 200) }));
    }
    this.providers = list;
    return list;
  }

  get githubStatus(): AuthProbe | null { return this.github; }

  hello(): Record<string, unknown> {
    return {
      type: 'hello',
      protocol: LINK_PROTOCOL_VERSION,
      agentdVersion: VERSION,
      providers: this.providers,
      metrics: collectMetrics(this.active, this.peakRssMb),
      paseo: { connected: this.deps.paseo?.connected ?? false, version: this.deps.paseo?.version ?? null, error: this.deps.paseo?.lastError ?? null },
      github: this.github,
    };
  }

  /** Called when the link (re)opens: announce, then replay unacknowledged results. */
  onLinkOpen(): void {
    this.deps.send(this.hello());
    for (const message of this.deps.outbox.pending()) this.deps.send(message);
  }

  metricsMessage(): Record<string, unknown> {
    const metrics = collectMetrics(this.active, this.peakRssMb);
    const lowest = this.watermark.takeLowest();
    if (lowest !== null) (metrics.peakRssMb as Record<string, number>).minMemAvailableDuringRunsMb = lowest;
    return { type: 'metrics', metrics };
  }

  async handle(raw: unknown): Promise<void> {
    const parsed = ServerToAgentdSchema.safeParse(raw);
    if (!parsed.success) { this.deps.log('link: dropped invalid message'); return; }
    const message = parsed.data;
    switch (message.type) {
      case 'ping': this.deps.send({ type: 'pong', t: message.t }); return;
      case 'ack': this.deps.outbox.ack(message.outboxIds); return;
      case 'config': this.mcp = { url: message.mcpUrl, tokens: message.mcpTokens }; return;
      case 'run.cancel': this.cancel(message.runId); return;
      case 'run.start': this.enqueue(message); return;
      case 'rpc': {
        try {
          const result = await this.rpc(message.method, message.params);
          this.deps.send({ type: 'rpc.result', id: message.id, ok: true, result });
        } catch (error) {
          this.deps.send({ type: 'rpc.result', id: message.id, ok: false, error: (error instanceof Error ? error.message : String(error)).slice(0, 4000) });
        }
      }
    }
  }

  private async rpc(method: string, params: any): Promise<unknown> {
    if (method === 'providers.refresh') {
      const providers = await this.refreshProviders();
      this.deps.send({ type: 'providers', providers, github: this.github });
      return { providers, github: this.github };
    }
    if (method === 'system.info') return this.hello();
    if (method.startsWith('work.') || method.startsWith('paseo.')) {
      if (!this.deps.paseo) throw new Error('Paseo is not configured on this agent server');
      if (method === 'work.create' && this.mcp.url && params?.agentKey && this.mcp.tokens[params.agentKey]) {
        params = {
          ...params,
          mcpServers: { espera: { type: 'http', url: this.mcp.url, headers: { Authorization: `Bearer ${this.mcp.tokens[params.agentKey]}` } } },
        };
      }
      return this.deps.paseo.rpc(method, params);
    }
    throw new Error(`unknown method ${method}`);
  }

  private enqueue(start: RunStart): void {
    if (this.runs.has(start.runId) || this.seenRunIds.includes(start.runId)) return; // duplicate after reconnect
    this.seenRunIds.push(start.runId);
    if (this.seenRunIds.length > 500) this.seenRunIds.shift();
    this.runs.set(start.runId, { start, handle: null, canceled: false });
    this.queue.push(start.runId);
    if (this.active >= this.deps.maxConcurrentRuns) {
      this.deps.send({ type: 'run.event', runId: start.runId, seq: 0, kind: 'status', text: 'queued' });
    }
    this.pump();
  }

  private cancel(runId: string): void {
    const run = this.runs.get(runId);
    if (!run) return;
    run.canceled = true;
    if (run.handle) run.handle.cancel();
    else {
      this.queue = this.queue.filter((id) => id !== runId);
      this.runs.delete(runId);
      this.finish(run.start, { status: 'canceled', text: '', error: null, usage: null, model: run.start.model, durationMs: 0 });
    }
  }

  private pump(): void {
    while (this.active < this.deps.maxConcurrentRuns && this.queue.length) {
      const runId = this.queue.shift()!;
      const run = this.runs.get(runId);
      if (!run || run.canceled) continue;
      this.active++;
      this.execute(run).finally(() => {
        this.active--;
        this.runs.delete(runId);
        this.pump();
      });
    }
  }

  private async execute(run: QueuedRun): Promise<void> {
    const { start } = run;
    const adapter = this.deps.adapters[start.provider];
    let seq = 1;
    let pending = '';
    let flushTimer: NodeJS.Timeout | null = null;
    const flush = () => {
      if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
      if (!pending) return;
      this.deps.send({ type: 'run.event', runId: start.runId, seq: seq++, kind: 'delta', text: pending });
      pending = '';
    };
    this.deps.send(this.deps.outbox.add({ type: 'run.event', runId: start.runId, seq: 0, kind: 'started' }));
    const sampler = setInterval(() => this.watermark.sample(), 1000);
    sampler.unref();
    try {
      const handle = await startRun({
        adapter,
        request: { model: start.model, effort: start.effort, systemPrompt: start.systemPrompt, prompt: start.prompt },
        scratchRoot: join(this.deps.stateDir, 'runs'),
        timeoutMs: start.timeoutMs,
        runAs: this.deps.runAs,
        extraEnv: this.deps.extraEnv,
        onDelta: (text) => {
          pending += text;
          // Batch deltas (~200 ms) to stay well inside Durable Object request quotas.
          if (!flushTimer) flushTimer = setTimeout(flush, 200);
        },
      });
      run.handle = handle;
      if (run.canceled) handle.cancel();
      const outcome = await handle.done;
      flush();
      if (outcome.peakRssMb) this.peakRssMb[start.provider] = Math.max(this.peakRssMb[start.provider] ?? 0, outcome.peakRssMb);
      const status = outcome.canceled ? 'canceled' : outcome.timedOut ? 'timeout' : outcome.status;
      this.finish(start, {
        status, text: outcome.text, error: status === 'timeout' ? `No answer within ${Math.round(start.timeoutMs / 1000)} s` : outcome.error,
        usage: outcome.usage, model: outcome.model ?? start.model, durationMs: outcome.durationMs,
      });
    } catch (error) {
      flush();
      this.finish(start, { status: 'error', text: '', error: error instanceof Error ? error.message : String(error), usage: null, model: start.model, durationMs: 0 });
    } finally {
      clearInterval(sampler);
    }
  }

  private finish(start: RunStart, result: { status: string; text: string; error: string | null; usage: unknown; model: string | null; durationMs: number }): void {
    const message = this.deps.outbox.add({
      type: 'run.result',
      runId: start.runId,
      status: result.status,
      text: result.text.slice(0, 400_000),
      error: result.error ? result.error.slice(0, 4000) : null,
      usage: result.usage ?? null,
      model: result.model,
      effort: start.effort,
      durationMs: Math.max(0, Math.round(result.durationMs)),
    });
    this.deps.send(message);
    this.deps.log(`run ${start.runId} ${start.provider} -> ${result.status} in ${result.durationMs} ms`);
  }
}
