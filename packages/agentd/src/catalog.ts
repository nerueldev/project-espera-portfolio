import { execFile } from 'node:child_process';
import type { AuthProbe, CliProvider, ModelOption, ProviderStatus } from '@espera/shared';
import { childEnv } from './cli/runner.js';

export interface ExecResult { code: number | null; stdout: string; stderr: string; error?: string }

export type Exec = (command: string, args: string[], timeoutMs?: number) => Promise<ExecResult>;

/** Runs a short CLI command; when runAs is set, as the chat user through the wrapper. */
export function makeExec(runAs: { user: string; wrapper: string } | null): Exec {
  return (command, args, timeoutMs = 30_000) => new Promise((resolve) => {
    const cmd = runAs ? 'sudo' : command;
    const argv = runAs ? ['-n', '-u', runAs.user, '-H', '--', runAs.wrapper, command, ...args] : args;
    execFile(cmd, argv, { timeout: timeoutMs, env: childEnv(process.env), maxBuffer: 8 * 1024 * 1024, cwd: '/' }, (error, stdout, stderr) => {
      const code = error && typeof (error as any).code === 'number' ? (error as any).code : error ? null : 0;
      resolve({ code, stdout: String(stdout), stderr: String(stderr), error: error && code === null ? error.message : undefined });
    });
  });
}

export const BINARIES: Record<CliProvider, string> = { claude: 'claude', codex: 'codex', antigravity: 'agy' };

/** `codex debug models` → models with their supported reasoning levels. */
export function parseCodexModels(stdout: string): ModelOption[] {
  const data = JSON.parse(stdout);
  const list: any[] = Array.isArray(data?.models) ? data.models : [];
  return list
    .filter((m) => typeof m?.slug === 'string' && (m.visibility === undefined || m.visibility === 'list'))
    .sort((a, b) => (a.priority ?? 99) - (b.priority ?? 99))
    .map((m, index) => ({
      id: m.slug,
      label: typeof m.display_name === 'string' ? m.display_name : m.slug,
      isDefault: index === 0,
      efforts: Array.isArray(m.supported_reasoning_levels)
        ? m.supported_reasoning_levels.filter((l: any) => typeof l?.effort === 'string').map((l: any) => ({
          id: l.effort, label: l.effort, isDefault: l.effort === m.default_reasoning_level,
        }))
        : [],
    }));
}

/** `agy models` prints "slug<spaces>Label" lines. Effort comes from `--effort` (documented values). */
export function parseAgyModels(stdout: string): ModelOption[] {
  const models: ModelOption[] = [];
  for (const raw of stdout.split('\n')) {
    const line = raw.trim();
    const match = line.match(/^([a-z0-9][a-z0-9._-]+)\s{2,}(.+)$/i);
    if (!match) continue;
    models.push({ id: match[1], label: match[2].trim(), isDefault: models.length === 0, efforts: [] });
  }
  return models;
}

/** Effort levels `agy --help` documents for --effort, e.g. "(low|medium|high|xhigh|max)". */
export function parseAgyEffortHelp(helpText: string): string[] {
  const line = helpText.split('\n').find((l) => l.includes('--effort'));
  const match = line?.match(/\(([a-z|]+)\)/i);
  return match ? match[1].split('|').filter(Boolean) : [];
}

/** Reads the sign-in state from a status command's output (same commands for chat and work users). */
export function parseAuth(probe: CliProvider | 'gh', result: ExecResult): AuthProbe {
  const text = `${result.stdout}\n${result.stderr}`;
  if (result.error && result.code === null) return { authenticated: null, detail: result.error.slice(0, 200) };
  if (probe === 'claude') {
    try {
      const parsed = JSON.parse(result.stdout);
      if (parsed.authMethod === 'api_key') return { authenticated: parsed.loggedIn === true, detail: 'API key detected: Espera blocks API keys; sign in with the subscription instead' };
      return { authenticated: parsed.loggedIn === true, detail: typeof parsed.authMethod === 'string' ? `authMethod=${parsed.authMethod}` : null };
    } catch { return { authenticated: result.code === 0 ? null : false, detail: text.trim().split('\n')[0]?.slice(0, 200) || null }; }
  }
  if (probe === 'antigravity') {
    if (/sign in|authentication required|not (logged|signed) in/i.test(text)) return { authenticated: false, detail: 'agy: sign-in required' };
    return { authenticated: result.code === 0, detail: result.code === 0 ? null : text.trim().split('\n').pop()?.slice(0, 200) || null };
  }
  // codex `login status`, gh `auth status`: exit code is the answer.
  const lines = text.trim().split('\n').map((l) => l.trim()).filter(Boolean);
  const detail = probe === 'gh' ? (lines.find((l) => /Logged in|not logged/i.test(l)) ?? lines[0]) : lines.pop();
  return { authenticated: result.code === 0, detail: detail?.replace(/[✓✗X]\s*/g, '').slice(0, 200) ?? null };
}

/** Work-user probe: runs `work-status <probe>` as the Paseo user (fixed, read-only commands). */
export type WorkProbe = (probe: 'claude' | 'codex' | 'agy' | 'gh') => Promise<ExecResult>;

export function makeWorkProbe(config: { user: string | null; script: string; interpreter?: string } | null): WorkProbe | null {
  if (!config) return null;
  return (probe) => new Promise((resolve) => {
    const cmd = config.user ? 'sudo' : config.interpreter || config.script;
    const argv = config.user
      ? ['-n', '-u', config.user, '-H', '--', config.script, probe]
      : config.interpreter ? [config.script, probe] : [probe];
    execFile(cmd, argv, { timeout: 60_000, env: childEnv(process.env), maxBuffer: 1024 * 1024, cwd: '/' }, (error, stdout, stderr) => {
      const code = error && typeof (error as any).code === 'number' ? (error as any).code : error ? null : 0;
      resolve({ code, stdout: String(stdout), stderr: String(stderr), error: error && code === null ? error.message : undefined });
    });
  });
}

const WORK_PROBE: Record<CliProvider, 'claude' | 'codex' | 'agy'> = { claude: 'claude', codex: 'codex', antigravity: 'agy' };

export async function probeWorkAuth(provider: CliProvider, probe: WorkProbe): Promise<AuthProbe> {
  return parseAuth(provider, await probe(WORK_PROBE[provider]));
}

export async function probeGithub(probe: WorkProbe): Promise<AuthProbe> {
  return parseAuth('gh', await probe('gh'));
}

export interface PaseoCatalog {
  listModels(provider: CliProvider): Promise<ModelOption[]>;
}

export async function detectProvider(provider: CliProvider, exec: Exec, paseo: PaseoCatalog | null, binaryOverride?: string): Promise<ProviderStatus> {
  const binary = binaryOverride || BINARIES[provider];
  const status: ProviderStatus = {
    provider, installed: false, version: null, authenticated: null, authDetail: null, models: [], catalogSource: null, error: null, workAuth: null,
  };
  const version = await exec(binary, ['--version'], 20_000);
  if (version.code !== 0) {
    status.error = version.error?.includes('ENOENT') || /not found|No such file/i.test(version.stderr) ? `${binary} is not installed` : (version.error || version.stderr.slice(0, 300) || `${binary} --version failed`);
    return status;
  }
  status.installed = true;
  status.version = version.stdout.trim().split('\n')[0].slice(0, 200);

  try {
    if (provider === 'claude') {
      const auth = parseAuth('claude', await exec(binary, ['auth', 'status'], 20_000));
      status.authenticated = auth.authenticated; status.authDetail = auth.detail;
    } else if (provider === 'codex') {
      const auth = parseAuth('codex', await exec(binary, ['login', 'status'], 20_000));
      status.authenticated = auth.authenticated; status.authDetail = auth.detail;
      const models = await exec(binary, ['debug', 'models'], 30_000);
      if (models.code === 0) { status.models = parseCodexModels(models.stdout); status.catalogSource = 'codex debug models'; }
    } else {
      const models = await exec(binary, ['models'], 45_000);
      const auth = parseAuth('antigravity', models);
      status.authenticated = auth.authenticated; status.authDetail = auth.detail;
      if (auth.authenticated !== false) {
        const parsed = parseAgyModels(models.stdout);
        if (parsed.length) {
          const help = await exec(binary, ['--help'], 20_000);
          const efforts = parseAgyEffortHelp(`${help.stdout}\n${help.stderr}`);
          status.models = parsed.map((m) => ({ ...m, efforts: efforts.map((id) => ({ id, label: id })) }));
          status.catalogSource = 'agy models';
        }
      }
    }
  } catch (error) {
    status.error = error instanceof Error ? error.message.slice(0, 500) : 'detection failed';
  }

  // Paseo's provider catalog carries per-model thinking options; prefer it when available.
  if (paseo && (status.models.length === 0 || provider === 'claude')) {
    try {
      const models = await paseo.listModels(provider);
      if (models.length) { status.models = models; status.catalogSource = 'paseo'; }
    } catch { /* paseo offline: keep CLI catalog */ }
  }
  return status;
}
