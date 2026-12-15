#!/usr/bin/env node
// Control-plane scenario test against a running Worker (wrangler dev or deployed)
// with a connected agentd. Uses whatever CLIs agentd has: with the fake CLI it
// checks plumbing only and must not be reported as a real AI integration.
// Usage: ESPERA_API=http://127.0.0.1:8787 [ESPERA_COOKIE='espera_session=...'] node scripts/e2e-control-plane.mjs
const API = process.env.ESPERA_API || 'http://127.0.0.1:8787';
const headers = { 'Content-Type': 'application/json', ...(process.env.ESPERA_COOKIE ? { Cookie: process.env.ESPERA_COOKIE } : {}) };
const api = async (path, init = {}) => {
  const res = await fetch(API + path, { ...init, headers: { ...headers, ...(init.headers || {}) } });
  const body = await res.json().catch(() => null);
  return { status: res.status, body };
};
const post = (path, body) => api(path, { method: 'POST', body: JSON.stringify(body) });
let failures = 0;
const check = (name, ok, detail = '') => { console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`); if (!ok) failures++; };

/** Collects SSE events of a room until it goes idle (or timeout). */
async function watch(roomId, trigger, timeoutMs = 60_000) {
  const controller = new AbortController();
  const events = [];
  const res = await fetch(`${API}/api/rooms/${roomId}/stream`, { headers, signal: controller.signal });
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  let sawRunning = false;
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const triggered = trigger();
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let idx;
      while ((idx = buf.indexOf('\n\n')) >= 0) {
        const chunk = buf.slice(0, idx); buf = buf.slice(idx + 2);
        const data = chunk.split('\n').find((l) => l.startsWith('data: '));
        if (!data) continue;
        const ev = JSON.parse(data.slice(6));
        events.push(ev);
        if (ev.type === 'room.state' && ev.status === 'running') sawRunning = true;
        if (ev.type === 'room.state' && ev.status === 'idle' && sawRunning) { controller.abort(); }
      }
    }
  } catch { /* aborted */ }
  clearTimeout(timer);
  return { events, response: await triggered };
}

const agents = await api('/api/agents');
check('agent server connected', agents.body?.server?.connected === true);
const providers = agents.body?.server?.hello?.providers || [];
console.log('providers:', providers.map((p) => `${p.provider}@${p.version} auth=${p.authenticated} models=${p.models.length}`).join(', '));

// 1:1
const direct = (await post('/api/rooms', { mode: 'direct', participants: ['claude'] })).body.room;
let r = await watch(direct.id, () => post(`/api/rooms/${direct.id}/turns`, { content: '안녕? 한 문장으로 자기소개 해줘.' }));
const done1 = r.events.filter((e) => e.type === 'turn.done');
check('direct: one reply', done1.length === 1 && done1[0].agentKey === 'claude', JSON.stringify(done1.map((d) => d.status)));
check('direct: streamed deltas', r.events.some((e) => e.type === 'turn.delta'));
let room = (await api(`/api/rooms/${direct.id}`)).body;
check('direct: persisted user+assistant', room.messages.length === 2 && room.messages[1].content.length > 0 && room.messages[1].runStatus === 'ok', room.messages.map((m) => `${m.role}:${m.runStatus}`).join(','));

// group, parallel, mention two of three
const group = (await post('/api/rooms', { mode: 'group', participants: ['claude', 'gpt', 'gemini'] })).body.room;
r = await watch(group.id, () => post(`/api/rooms/${group.id}/turns`, { content: '@gpt @gemini 짧게 인사만', replyStyle: 'parallel' }));
const done2 = r.events.filter((e) => e.type === 'turn.done').map((e) => e.agentKey).sort();
check('group: only mentioned AIs replied', JSON.stringify(done2) === JSON.stringify(['gemini', 'gpt']), done2.join(','));

// group, sequential, everyone
r = await watch(group.id, () => post(`/api/rooms/${group.id}/turns`, { content: '모두 한마디씩', replyStyle: 'sequential' }));
const order = r.events.filter((e) => e.type === 'turn.queued').map((e) => e.agentKey);
check('group: sequential order', JSON.stringify(order) === JSON.stringify(['claude', 'gpt', 'gemini']), order.join(','));

// debate with a limit
const debate = (await post('/api/rooms', { mode: 'debate', participants: ['claude', 'gpt'] })).body.room;
r = await watch(debate.id, () => post(`/api/rooms/${debate.id}/turns`, { content: '@gpt 탭 vs 스페이스 토론해줘', maxTurns: 3 }), 120_000);
const speakers = r.events.filter((e) => e.type === 'turn.done').map((e) => e.agentKey);
check('debate: stops at maxTurns and alternates', JSON.stringify(speakers) === JSON.stringify(['gpt', 'claude', 'gpt']), speakers.join(','));

// busy + stop
const busy = (await post('/api/rooms', { mode: 'debate', participants: ['claude', 'gemini'] })).body.room;
const first = await post(`/api/rooms/${busy.id}/turns`, { content: '길게 토론', maxTurns: 20 });
check('debate: accepted', first.status === 202, String(first.status));
const second = await post(`/api/rooms/${busy.id}/turns`, { content: '끼어들기' });
check('busy room rejects a second turn', second.status === 409, String(second.status));
const stopped = await post(`/api/rooms/${busy.id}/stop`, {});
check('stop answers', stopped.status === 200, JSON.stringify(stopped.body));
await new Promise((res) => setTimeout(res, 3000));
const afterStop = (await api(`/api/rooms/${busy.id}`)).body;
check('stop: room idle and no run left running', afterStop.state?.status === 'idle' && !afterStop.messages.some((m) => m.runStatus === 'running'), `${afterStop.state?.status} ${afterStop.messages.map((m) => m.runStatus).join(',')}`);

// quota
await api('/api/agents/gemini', { method: 'PATCH', body: JSON.stringify({ dailyCallLimit: 0 }) });
const q = (await post('/api/rooms', { mode: 'direct', participants: ['gemini'] })).body.room;
r = await watch(q.id, () => post(`/api/rooms/${q.id}/turns`, { content: '안녕' }), 20_000);
check('quota: refused without calling the CLI', r.events.some((e) => e.type === 'room.notice') && !r.events.some((e) => e.type === 'turn.delta'), r.events.filter((e) => e.type === 'room.notice').map((e) => e.text).join(' | '));
await api('/api/agents/gemini', { method: 'PATCH', body: JSON.stringify({ dailyCallLimit: 100 }) });

const usage = await api('/api/agents/usage');
console.log('usage:', JSON.stringify(usage.body?.usage));
console.log(failures ? `${failures} check(s) failed` : 'all checks passed');
process.exit(failures ? 1 : 0);
