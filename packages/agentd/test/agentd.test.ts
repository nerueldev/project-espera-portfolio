import { describe, expect, it, beforeEach } from 'vitest';
import { fileURLToPath } from 'node:url';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { claudeAdapter } from '../src/cli/claude.js';
import { codexAdapter } from '../src/cli/codex.js';
import { antigravityAdapter, AGY_CHAT_SETTINGS } from '../src/cli/antigravity.js';
import { startRun, childEnv } from '../src/cli/runner.js';
import type { CliAdapter } from '../src/cli/types.js';
import { parseCodexModels, parseAgyModels, parseAgyEffortHelp, parseAuth, probeWorkAuth, probeGithub, makeWorkProbe } from '../src/catalog.js';
import { Outbox } from '../src/outbox.js';
import { Agentd } from '../src/agentd.js';
import { normalizeTimeline } from '../src/paseo.js';
import { lowestEffort, parseMentions } from '@espera/shared';

const FAKE = fileURLToPath(new URL('./fixtures/fake-cli.mjs', import.meta.url));
// Windows cannot execute a script via its shebang. Keep the CLI arguments after the script path.
function fakeAdapter(make: (binary: string) => CliAdapter): CliAdapter {
  const adapter = make(FAKE);
  if (process.platform !== 'win32') return adapter;
  return {
    ...adapter,
    chatInvocation(request) {
      const { command, args, stdin } = adapter.chatInvocation(request);
      return { command: process.execPath, args: [command, ...args], stdin };
    },
  };
}

const scratch = () => mkdtempSync(join(tmpdir(), 'agentd-test-'));
const req = { model: 'm1', effort: 'low', systemPrompt: 'You are Espera.', prompt: '테스트 질문' };

describe('chat invocations keep tools off', () => {
  it('claude removes all built-in tools, MCP and session files', () => {
    const inv = claudeAdapter('claude').chatInvocation({ ...req, cwd: '/tmp/x' });
    const a = inv.args;
    expect(a[a.indexOf('--tools') + 1]).toBe('');
    expect(a).toContain('--strict-mcp-config');
    expect(a).toContain('--no-session-persistence');
    expect(a).toContain('--disable-slash-commands');
    expect(a).not.toContain('--mcp-config');
    expect(a[a.indexOf('--effort') + 1]).toBe('low');
    expect(inv.stdin).toBe(req.prompt);
  });
  it('codex uses a read-only sandbox without approvals or web search', () => {
    const a = codexAdapter('codex').chatInvocation({ ...req, cwd: '/tmp/x' }).args;
    expect(a.slice(0, 2)).toEqual(['exec', '--json']);
    expect(a[a.indexOf('--sandbox') + 1]).toBe('read-only');
    expect(a).toContain('approval_policy="never"');
    expect(a).toContain('web_search="disabled"');
    expect(a).toContain('model_reasoning_effort="low"');
    expect(a.at(-1)).toBe('-');
  });
  it('antigravity denies every permission action for the session only', () => {
    const inv = antigravityAdapter('agy').chatInvocation({ ...req, cwd: '/tmp/x' });
    const settings = JSON.parse(inv.args[inv.args.indexOf('--settings') + 1]);
    expect(settings).toEqual(AGY_CHAT_SETTINGS);
    expect(settings.permissions.deny).toEqual(expect.arrayContaining(['command(*)', 'read_file(*)', 'write_file(*)', 'mcp(*)']));
    expect(inv.args).toContain('--sandbox');
    expect(JSON.parse(inv.stdin).event).toBe('user');
  });
});

describe('runner with documented stream formats (fake CLI)', () => {
  for (const make of [claudeAdapter, codexAdapter, antigravityAdapter]) {
    const adapter = fakeAdapter(make);
    it(`${adapter.provider}: streams deltas and returns final text`, async () => {
      const deltas: string[] = [];
      const handle = await startRun({ adapter, request: req, scratchRoot: scratch(), timeoutMs: 20_000, extraEnv: { FAKE_MODE: 'ok' }, onDelta: (d) => deltas.push(d) });
      const result = await handle.done;
      expect(result.status).toBe('ok');
      expect(result.text.startsWith('안녕하세요')).toBe(true);
      expect(deltas.join('')).toBe(result.text);
    });
    it(`${adapter.provider}: classifies quota failures without retrying elsewhere`, async () => {
      const handle = await startRun({ adapter, request: req, scratchRoot: scratch(), timeoutMs: 20_000, extraEnv: { FAKE_MODE: 'fail' } });
      expect((await handle.done).status).toBe('quota_exceeded');
    });
    it(`${adapter.provider}: reports auth_required quickly`, async () => {
      const started = Date.now();
      const handle = await startRun({ adapter, request: req, scratchRoot: scratch(), timeoutMs: 30_000, extraEnv: { FAKE_MODE: 'auth' } });
      const result = await handle.done;
      expect(result.status).toBe('auth_required');
      expect(Date.now() - started).toBeLessThan(10_000);
    });
  }

  it('cancel and timeout stop the process', async () => {
    const handle = await startRun({ adapter: fakeAdapter(claudeAdapter), request: req, scratchRoot: scratch(), timeoutMs: 30_000, extraEnv: { FAKE_MODE: 'slow' } });
    setTimeout(() => handle.cancel(), 300);
    expect((await handle.done).canceled).toBe(true);
    const timed = await startRun({ adapter: fakeAdapter(claudeAdapter), request: req, scratchRoot: scratch(), timeoutMs: 500, extraEnv: { FAKE_MODE: 'slow' } });
    expect((await timed.done).timedOut).toBe(true);
  });

  it('never passes API keys or base URLs to CLIs', async () => {
    const argsFile = join(scratch(), 'args.json');
    const env = { ...process.env, ANTHROPIC_API_KEY: 'sk-x', OPENAI_API_KEY: 'sk-y', GEMINI_API_KEY: 'g', ANTHROPIC_BASE_URL: 'https://evil' };
    const handle = await startRun({ adapter: fakeAdapter(claudeAdapter), request: req, scratchRoot: scratch(), timeoutMs: 20_000, env, extraEnv: { FAKE_MODE: 'ok', FAKE_ARGS_FILE: argsFile } });
    await handle.done;
    const seen = JSON.parse(readFileSync(argsFile, 'utf8')).env as string[];
    expect(seen).not.toContain('ANTHROPIC_API_KEY');
    expect(seen).not.toContain('OPENAI_API_KEY');
    expect(seen).not.toContain('GEMINI_API_KEY');
    expect(seen).not.toContain('ANTHROPIC_BASE_URL');
    expect(Object.keys(childEnv({ CLAUDE_CODE_OAUTH_TOKEN: 't', OPENAI_API_KEY: 'k' }))).toEqual(['CLAUDE_CODE_OAUTH_TOKEN', 'NO_COLOR', 'TERM']);
  });
});

describe('sign-in probes (chat vs work user)', () => {
  const r = (code: number | null, stdout = '', stderr = '') => ({ code, stdout, stderr });
  it('parses each CLI status command', () => {
    expect(parseAuth('claude', r(0, JSON.stringify({ loggedIn: true, authMethod: 'oauth_token' })))).toEqual({ authenticated: true, detail: 'authMethod=oauth_token' });
    expect(parseAuth('claude', r(1, JSON.stringify({ loggedIn: false })))).toMatchObject({ authenticated: false });
    expect(parseAuth('codex', r(1, 'Not logged in'))).toEqual({ authenticated: false, detail: 'Not logged in' });
    expect(parseAuth('antigravity', r(0, 'Please sign in'))).toMatchObject({ authenticated: false });
    expect(parseAuth('antigravity', r(0, 'gemini-x    Gemini X'))).toMatchObject({ authenticated: true });
    expect(parseAuth('gh', r(0, '', 'github.com\n  ✓ Logged in to github.com account neruel (keyring)'))).toEqual({ authenticated: true, detail: 'Logged in to github.com account neruel (keyring)' });
    expect(parseAuth('gh', r(1, '', 'You are not logged into any GitHub hosts.'))).toMatchObject({ authenticated: false });
  });
  it('treats a probe that could not run as unknown, not signed out', () => {
    expect(parseAuth('codex', { code: null, stdout: '', stderr: '', error: 'sudo: a password is required' })).toMatchObject({ authenticated: null });
  });
  it('runs the work-status script and reports per CLI', async () => {
    const windows = process.platform === 'win32';
    const probe = makeWorkProbe({
      user: null,
      interpreter: windows ? process.execPath : undefined,
      script: fileURLToPath(new URL(windows ? './fixtures/fake-work-status.mjs' : './fixtures/fake-work-status.sh', import.meta.url)),
    })!;
    expect((await probeWorkAuth('claude', probe)).authenticated).toBe(true);
    expect((await probeWorkAuth('codex', probe)).authenticated).toBe(true);
    expect((await probeWorkAuth('antigravity', probe)).authenticated).toBe(false);
    expect((await probeGithub(probe)).authenticated).toBe(false);
  });
});

describe('catalog parsing', () => {
  it('reads codex model catalog with reasoning levels', () => {
    const models = parseCodexModels(JSON.stringify({ models: [
      { slug: 'b', display_name: 'B', priority: 2, visibility: 'list', supported_reasoning_levels: [{ effort: 'medium' }] },
      { slug: 'a', display_name: 'A', priority: 1, visibility: 'list', default_reasoning_level: 'low', supported_reasoning_levels: [{ effort: 'low' }, { effort: 'high' }] },
      { slug: 'hidden', visibility: 'hide' },
    ] }));
    expect(models.map((m) => m.id)).toEqual(['a', 'b']);
    expect(models[0].isDefault).toBe(true);
    expect(lowestEffort(models[0].efforts)).toBe('low');
  });
  it('reads agy model list and effort help', () => {
    const models = parseAgyModels('Fetching available models...\ngemini-4-neon-high            Gemini 4 Neon (High)\ngemini-3.8-flash-medium       Gemini 3.8 Flash (Medium)\n');
    expect(models.map((m) => m.id)).toEqual(['gemini-4-neon-high', 'gemini-3.8-flash-medium']);
    expect(parseAgyEffortHelp('  --effort                        Reasoning effort for the current CLI session (low|medium|high|xhigh|max)')).toEqual(['low', 'medium', 'high', 'xhigh', 'max']);
  });
  it('picks the lowest effort the model supports', () => {
    expect(lowestEffort([{ id: 'medium' }, { id: 'off' }, { id: 'low' }])).toBe('off');
    expect(lowestEffort([{ id: 'high' }, { id: 'xhigh' }])).toBe('high');
    expect(lowestEffort([])).toBeNull();
  });
  it('parses @mentions including Korean aliases', () => {
    expect(parseMentions('@클로드 그리고 @gpt, @제미나이 어때? @unknown')).toEqual(['claude', 'gpt', 'gemini']);
  });
  it('normalizes paseo timelines', () => {
    const items = normalizeTimeline({ entries: [{ item: { type: 'user_message', text: 'hi' } }, { item: { type: 'tool_call', name: 'Bash', status: 'completed', detail: { cmd: 'ls' } } }, { item: { type: 'compaction' } }] });
    expect(items.map((i) => i.type)).toEqual(['user_message', 'tool_call']);
  });
});

describe('Agentd run lifecycle', () => {
  let sent: any[];
  let agentd: Agentd;
  let outbox: Outbox;
  const fakeMode: Record<string, string> = {};
  beforeEach(() => {
    sent = [];
    outbox = new Outbox(':memory:');
    fakeMode.FAKE_MODE = 'ok';
    agentd = new Agentd({
      extraEnv: fakeMode,
      adapters: { claude: fakeAdapter(claudeAdapter), codex: fakeAdapter(codexAdapter), antigravity: fakeAdapter(antigravityAdapter) },
      outbox, exec: async () => ({ code: 1, stdout: '', stderr: '' }), paseo: null,
      send: (m) => { sent.push(m); return true; }, stateDir: scratch(), maxConcurrentRuns: 1, runAs: null, log: () => undefined,
    });
  });
  const start = (runId: string) => ({ type: 'run.start', runId, provider: 'claude', model: null, effort: 'low', systemPrompt: 's', prompt: 'p', timeoutMs: 20_000 });
  const waitFor = async (pred: () => boolean) => { for (let i = 0; i < 200 && !pred(); i++) await new Promise((r) => setTimeout(r, 50)); };

  it('runs, persists the result until acked, ignores duplicate run ids and queues beyond the limit', async () => {
    await agentd.handle(start('r1'));
    await agentd.handle(start('r1'));
    await agentd.handle(start('r2'));
    await waitFor(() => sent.filter((m) => m.type === 'run.result').length === 2);
    const results = sent.filter((m) => m.type === 'run.result');
    expect(results.map((r) => r.runId)).toEqual(['r1', 'r2']);
    expect(results[0].status).toBe('ok');
    expect(sent.some((m) => m.type === 'run.event' && m.runId === 'r2' && m.text === 'queued')).toBe(true);
    expect(outbox.pending().length).toBeGreaterThanOrEqual(2);
    // A reconnect replays everything not yet acknowledged.
    sent = [];
    agentd.onLinkOpen();
    expect(sent[0].type).toBe('hello');
    const replayed = sent.filter((m) => m.type === 'run.result');
    expect(replayed.length).toBe(2);
    await agentd.handle({ type: 'ack', outboxIds: outbox.pending().map((m) => m.outboxId as number) });
    expect(outbox.pending()).toEqual([]);
  });

  it('cancels a queued run without starting it', async () => {
    fakeMode.FAKE_MODE = 'slow';
    await agentd.handle(start('a'));
    await agentd.handle(start('b'));
    await agentd.handle({ type: 'run.cancel', runId: 'b' });
    await agentd.handle({ type: 'run.cancel', runId: 'a' });
    await waitFor(() => sent.filter((m) => m.type === 'run.result').length === 2);
    expect(sent.filter((m) => m.type === 'run.result').map((m) => m.status).sort()).toEqual(['canceled', 'canceled']);
  });

  it('rejects malformed link messages', async () => {
    await agentd.handle({ type: 'run.start', runId: 'x' });
    await agentd.handle({ type: 'rpc', id: '1', method: 'work.list' });
    expect(sent.find((m) => m.type === 'rpc.result')?.ok).toBe(false);
    expect(sent.some((m) => m.type === 'run.result')).toBe(false);
  });
});
