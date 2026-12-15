import { spawn } from 'node:child_process';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { CliAdapter, ChatRequest, ParseOutcome } from './types.js';
import { tail } from './types.js';

/**
 * Environment allowlist for CLI child processes. Anything that could switch a
 * CLI from subscription login to paid API billing (ANTHROPIC_API_KEY,
 * OPENAI_API_KEY, GEMINI_API_KEY, custom base URLs, ...) is dropped on purpose:
 * Espera never falls back to a paid API when a subscription limit is reached.
 */
const ENV_ALLOW = new Set([
  'PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TZ', 'TMPDIR',
  'XDG_CONFIG_HOME', 'XDG_CACHE_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME', 'XDG_RUNTIME_DIR',
  'CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'CLAUDE_CODE_OAUTH_TOKEN',
  'SSL_CERT_FILE', 'SSL_CERT_DIR', 'NODE_EXTRA_CA_CERTS', 'HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY', 'https_proxy', 'http_proxy', 'no_proxy',
]);

export function childEnv(base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(base)) if (ENV_ALLOW.has(key) && value !== undefined) env[key] = value;
  env.NO_COLOR = '1';
  env.TERM = 'dumb';
  return env;
}

export interface RunHandle {
  done: Promise<ParseOutcome & { durationMs: number; canceled: boolean; timedOut: boolean; peakRssMb: number | null }>;
  cancel(): void;
}

export interface RunOptions {
  adapter: CliAdapter;
  request: Omit<ChatRequest, 'cwd'>;
  scratchRoot: string;
  timeoutMs: number;
  env?: NodeJS.ProcessEnv;
  /** Added after the allowlist filter (tests, explicit settings). */
  extraEnv?: Record<string, string>;
  onDelta?: (text: string) => void;
  /**
   * Run the CLI as a separate Unix user through a fixed root-owned wrapper
   * (`sudo -n -u <user> -H -- <wrapper> <cli> ...`). The wrapper makes and
   * removes its own empty working directory, so cwd is '.' for the CLI.
   */
  runAs?: { user: string; wrapper: string } | null;
}

export async function startRun(options: RunOptions): Promise<RunHandle> {
  const { adapter } = options;
  let runDir: string | null = null;
  let cwd = '.';
  if (!options.runAs) {
    await mkdir(options.scratchRoot, { recursive: true, mode: 0o700 });
    runDir = await mkdtemp(join(options.scratchRoot, `${adapter.provider}-`));
    cwd = join(runDir, 'cwd');
    await mkdir(cwd, { mode: 0o700 });
  }
  const invocation = adapter.chatInvocation({ ...options.request, cwd });
  const started = Date.now();
  const command = options.runAs ? 'sudo' : invocation.command;
  const args = options.runAs
    ? ['-n', '-u', options.runAs.user, '-H', '--', options.runAs.wrapper, invocation.command, ...invocation.args]
    : invocation.args;

  const child = spawn(command, args, {
    cwd: runDir ? cwd : '/',
    env: { ...childEnv(options.env ?? process.env), ...(options.extraEnv ?? {}) },
    stdio: ['pipe', 'pipe', 'pipe'],
    detached: true, // own process group so cancel kills grandchildren too
  });

  let canceled = false;
  let timedOut = false;
  let authAbort = false;
  let stderrBuf = '';
  let earlyOutput = '';
  let peakRssKb = 0;
  const parser = adapter.parser();

  const killTree = (signal: NodeJS.Signals) => {
    if (child.pid === undefined) return;
    try { process.kill(-child.pid, signal); } catch { try { child.kill(signal); } catch { /* gone */ } }
  };
  const terminate = () => {
    killTree('SIGTERM');
    setTimeout(() => killTree('SIGKILL'), 3000).unref();
  };

  const watchAuth = (chunk: string) => {
    if (authAbort || Date.now() - started > 120_000) return;
    earlyOutput = (earlyOutput + chunk).slice(-4000);
    if (adapter.authRequiredPattern.test(earlyOutput) && /(log ?in|sign in|authenticat)/i.test(earlyOutput)) {
      authAbort = true;
      terminate();
    }
  };

  let stdoutBuf = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => {
    stdoutBuf += chunk;
    let index: number;
    while ((index = stdoutBuf.indexOf('\n')) >= 0) {
      const line = stdoutBuf.slice(0, index);
      stdoutBuf = stdoutBuf.slice(index + 1);
      if (!line.trim().startsWith('{')) watchAuth(line + '\n');
      const delta = parser.line(line);
      if (delta && options.onDelta) options.onDelta(delta);
    }
  });
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk: string) => {
    stderrBuf = tail(stderrBuf + chunk, 8000);
    watchAuth(chunk);
  });
  child.stdin.on('error', () => { /* process may exit before reading stdin */ });
  child.stdin.end(invocation.stdin);

  const sampler = setInterval(() => {
    if (child.pid === undefined) return;
    try {
      const status = readFileSync(`/proc/${child.pid}/status`, 'utf8');
      const match = status.match(/VmHWM:\s+(\d+)\s+kB/);
      if (match) peakRssKb = Math.max(peakRssKb, Number(match[1]));
    } catch { /* not linux or exited */ }
  }, 1000);
  sampler.unref();

  const timer = setTimeout(() => { timedOut = true; terminate(); }, options.timeoutMs);
  timer.unref();

  const done = new Promise<Awaited<RunHandle['done']>>((resolve) => {
    const finish = (code: number | null, spawnError?: Error) => {
      clearTimeout(timer);
      clearInterval(sampler);
      if (stdoutBuf.trim()) {
        const delta = parser.line(stdoutBuf);
        if (delta && options.onDelta) options.onDelta(delta);
        stdoutBuf = '';
      }
      let outcome = parser.finish(code, stderrBuf);
      if (spawnError) outcome = { status: 'error', text: '', error: `failed to start ${command}: ${spawnError.message}`, usage: null, model: null };
      if (authAbort) outcome = { ...outcome, status: 'auth_required', error: `${adapter.provider} CLI is not signed in on the agent server. Run the login step from the setup guide.` };
      if (runDir) rm(runDir, { recursive: true, force: true }).catch(() => undefined);
      resolve({ ...outcome, durationMs: Date.now() - started, canceled, timedOut, peakRssMb: peakRssKb ? Math.round(peakRssKb / 1024) : null });
    };
    child.once('error', (error) => finish(null, error));
    child.once('close', (code) => finish(code));
  });

  return {
    done,
    cancel() {
      if (canceled) return;
      canceled = true;
      terminate();
    },
  };
}
