#!/usr/bin/env node
// Test double for the three CLIs. Emits each CLI's documented stream format.
// FAKE_MODE: ok | auth | slow | fail ; first argv decides the dialect.
import { readFileSync } from 'node:fs';
// Mode comes from FAKE_MODE, or from a [[fake:<mode>]] marker in the prompt (agentd strips env).
let mode = process.env.FAKE_MODE || 'ok';
const argv = process.argv.slice(2);
// Catalog/auth probes used by agentd's provider detection (no stdin read).
if (argv[0] === '--version') { console.log('0.0.0-fake'); process.exit(0); }
if (argv[0] === 'auth' && argv[1] === 'status') { console.log(JSON.stringify({ loggedIn: mode !== 'auth', authMethod: 'fake' })); process.exit(0); }
if (argv[0] === 'login' && argv[1] === 'status') { console.log(mode === 'auth' ? 'Not logged in' : 'Logged in using ChatGPT'); process.exit(mode === 'auth' ? 1 : 0); }
if (argv[0] === 'debug' && argv[1] === 'models') { console.log(JSON.stringify({ models: [{ slug: 'fake-gpt', display_name: 'Fake GPT', priority: 1, visibility: 'list', default_reasoning_level: 'medium', supported_reasoning_levels: [{ effort: 'minimal' }, { effort: 'low' }, { effort: 'medium' }] }] })); process.exit(0); }
if (argv[0] === 'models') { console.log(mode === 'auth' ? 'Please sign in' : 'fake-gemini-flash    Fake Gemini Flash'); process.exit(0); }
if (argv[0] === '--help') { console.log('  --effort                        Reasoning effort for the current CLI session (low|medium|high)'); process.exit(0); }
const stdin = readFileSync(0, 'utf8');
const marker = stdin.match(/\[\[fake:(ok|auth|slow|fail)\]\]/);
if (marker) mode = marker[1];
const out = (o) => process.stdout.write(JSON.stringify(o) + '\n');
const dialect = argv[0] === 'exec' ? 'codex' : argv.includes('--input-format') ? 'agy' : 'claude';
if (process.env.FAKE_ARGS_FILE) (await import('node:fs')).writeFileSync(process.env.FAKE_ARGS_FILE, JSON.stringify({ argv, stdin, env: Object.keys(process.env) }));
if (mode === 'auth') {
  if (dialect === 'agy') { process.stdout.write('Authentication required. Please visit the URL to log in:\n  https://accounts.google.com/o/oauth2/auth?x=1\n'); setTimeout(() => {}, 60000); }
  else if (dialect === 'codex') { process.stderr.write('Error: Not logged in. Please run codex login\n'); process.exit(1); }
  else { out({ type: 'result', subtype: 'success', is_error: true, result: 'Not logged in · Please run /login' }); process.exit(1); }
} else if (mode === 'slow') {
  setTimeout(() => process.exit(0), 60000);
} else {
  let words = ['안녕', '하세요', ' — ', `echo:${stdin.length}`];
  // Orchestrate tests: Claude as conductor hands work out when the user asked with a marker.
  if (/지금은 Claude의 차례/.test(stdin) && /\[\[fake:delegate\]\]/.test(stdin)) {
    words = ['둘에게 나눠 맡길게요. ', '<delegate to="gpt">핵심을 세 줄로 요약해 줘</delegate>', '<delegate to="gemini">요약의 빈틈을 검토해 줘</delegate>'];
  }
  const work = stdin.match(/\[\[fake:work(?:=(gpt|gemini))?\]\]/);
  if (/지금은 Claude의 차례/.test(stdin) && work) {
    words = ['작업으로 맡길게요. ', `<delegate to="${work[1] ?? 'gemini'}" kind="work">README 오타를 고쳐 줘</delegate>`];
  }
  if (dialect === 'claude') {
    out({ type: 'system', subtype: 'init', model: 'fake-model', tools: [] });
    for (const w of words) out({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: w } } });
    out({ type: 'assistant', message: { model: 'fake-model', content: [{ type: 'text', text: words.join('') }] } });
    out({ type: 'result', subtype: mode === 'fail' ? 'error_during_execution' : 'success', is_error: mode === 'fail', result: mode === 'fail' ? 'You have hit your usage limit' : words.join(''), usage: { input_tokens: 10, output_tokens: 4 } });
    process.exit(mode === 'fail' ? 1 : 0);
  } else if (dialect === 'codex') {
    out({ type: 'thread.started', thread_id: 't1' });
    out({ type: 'turn.started' });
    out({ type: 'item.completed', item: { id: 'r1', type: 'reasoning', text: 'thinking' } });
    let acc = '';
    for (const w of words) { acc += w; out({ type: 'item.updated', item: { id: 'm1', type: 'agent_message', text: acc } }); }
    out({ type: 'item.completed', item: { id: 'm1', type: 'agent_message', text: acc } });
    if (mode === 'fail') { out({ type: 'turn.failed', error: { message: 'rate limit reached' } }); process.exit(1); }
    out({ type: 'turn.completed', usage: { input_tokens: 10, cached_input_tokens: 0, output_tokens: 4 } });
  } else {
    const msg = JSON.parse(stdin.trim().split('\n')[0]);
    out({ event: 'init', conversation_id: 'c1', init: { cwd: process.cwd(), tools: [], permission_mode: 'request-review', model: 'fake-agy' } });
    for (const w of words) out({ event: 'step_update', step_update: { conversation_id: 'c1', step_index: 2, state: 'ACTIVE', step_type: 'agent_response', text_delta: w } });
    out({ event: 'result', result: { conversation_id: 'c1', status: mode === 'fail' ? 'ERROR' : 'SUCCESS', error: mode === 'fail' ? 'quota exceeded' : undefined, response: words.join(''), num_turns: 1, usage: { input_tokens: msg.message.content.length, output_tokens: 4, thinking_tokens: 0, total_tokens: 4 } } });
    process.exit(mode === 'fail' ? 1 : 0);
  }
}
