import { readPreference, writePreference } from '../../services/preferences.js';
import { openStream } from '../../services/transport.js';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Play, Square, Archive, Check, X, Smartphone, RefreshCw, Send, Wrench, ListTodo, AlertTriangle, Plus, ChevronRight, ArrowRight, Loader2 } from 'lucide-react';
import { AGENT_KEYS, type AgentKey } from '@espera/shared';
import { AGENT_META, agentsApi, errorText, formatAgo, type TimelineItem, type WorkAgent, type WorkProvider } from '../../services/agents.js';
import { AgentAvatar, TopBar } from '../../app/ui.js';
import { href, navigate } from '../../app/router.js';
import { MarkdownContent } from '../Chat/MarkdownContent.js';

const PROVIDER_OF: Record<AgentKey, string> = { claude: 'claude', gpt: 'codex', gemini: 'antigravity' };
const DEFAULT_CWD_KEY = import.meta.env.MODE === 'demo' ? 'espera_demo_work_cwd' : 'espera_work_cwd';
const DEMO = import.meta.env.MODE === 'demo';

function agentKeyOf(agent: WorkAgent): AgentKey | null {
  const label = agent.labels?.agent as AgentKey | undefined;
  if (label && AGENT_KEYS.includes(label)) return label;
  const provider = String(agent.provider ?? '').split('/')[0];
  return (Object.entries(PROVIDER_OF).find(([, p]) => p === provider)?.[0] as AgentKey) ?? null;
}

export function WorkView({ selectedId }: { selectedId: string | null }) {
  const [agents, setAgents] = useState<WorkAgent[]>([]);
  const [providers, setProviders] = useState<WorkProvider[] | null>(null);
  const [serverError, setServerError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [showNew, setShowNew] = useState(false);
  const setSelected = (id: string | null) => navigate({ name: 'work', id });
  const [pairing, setPairing] = useState<Record<string, unknown> | null>(null);
  const [showArchived, setShowArchived] = useState(false);

  const listSeq = useRef(0);
  const loadList = useCallback(async () => {
    const seq = ++listSeq.current;
    try {
      const data = await agentsApi.work();
      if (seq !== listSeq.current) return; // a newer refresh already started
      setError(null);
      setAgents(data.agents.filter(Boolean));
      setServerError(data.serverError ? (data.serverError.message || data.serverError.error || '작업 서버 오류') : null);
    } catch (e) { if (seq === listSeq.current) setError(errorText(e)); }
  }, []);

  useEffect(() => {
    void loadList();
    agentsApi.workProviders().then((d) => setProviders(d.providers)).catch((e) => { setProviders([]); setServerError(errorText(e)); });
  }, [loadList]);

  // Paseo agent updates arrive over SSE; coalesce them into list refreshes.
  const listTimer = useRef<number | undefined>(undefined);
  const [tick, setTick] = useState(0);
  useEffect(() => {
    let disposed = false;
    let source: ReturnType<typeof openStream> | null = null;
    let retryTimer: number | undefined;
    let attempt = 0;
    let dropped = false;
    const refresh = () => {
      window.clearTimeout(listTimer.current);
      listTimer.current = window.setTimeout(() => { if (!disposed) { void loadList(); setTick((t) => t + 1); } }, 400);
    };
    const connect = () => {
      if (disposed) return;
      const es = openStream(agentsApi.workStreamUrl());
      source = es;
      es.addEventListener('work', () => { if (!disposed && source === es) refresh(); });
      // Updates may have been missed while disconnected; resync once the stream is back.
      es.onopen = () => { if (disposed || source !== es) return; attempt = 0; if (dropped) { dropped = false; refresh(); } };
      es.onerror = () => {
        if (disposed || source !== es) return;
        dropped = true;
        if (es.readyState === EventSource.CLOSED) {
          es.close();
          window.clearTimeout(retryTimer);
          retryTimer = window.setTimeout(connect, Math.min(30000, 1000 * 2 ** attempt++));
        }
      };
    };
    connect();
    return () => { disposed = true; window.clearTimeout(listTimer.current); window.clearTimeout(retryTimer); source?.close(); source = null; };
  }, [loadList]);

  async function pair() {
    try { setPairing(await agentsApi.pair()); } catch (e) { setError(errorText(e)); }
  }

  const visible = agents.filter((a) => showArchived || !a.archivedAt);
  const waiting = visible.filter((a) => a.pendingPermissions.length > 0).length;

  if (selectedId) {
    return <WorkDetail key={selectedId} id={selectedId} tick={tick} onBack={() => { setSelected(null); void loadList(); }} />;
  }

  return (
    <div className="min-w-0 flex-1 overflow-y-auto [overflow-wrap:anywhere]">
    <div className="page !pt-[max(env(safe-area-inset-top),16px)]">
      <div className="mb-2 flex items-center gap-2 pt-2">
        <h1 className="page-title flex-1">작업</h1>
        <button type="button" className="icon-btn min-h-11 min-w-11" onClick={() => void loadList()} aria-label="새로고침"><RefreshCw className="h-5 w-5" /></button>
        {!DEMO && <button type="button" className="icon-btn min-h-11 min-w-11" onClick={() => void pair()} aria-label="Paseo 앱 연결" title="Paseo 앱 연결"><Smartphone className="h-5 w-5" /></button>}
        <button type="button" className="btn btn-primary min-h-11 !px-3" aria-expanded={showNew} onClick={() => setShowNew((v) => !v)}><Plus className="h-4 w-4" />새 작업</button>
      </div>
      {DEMO
        ? <p className="page-desc mb-5">‘승인 필요’ 작업을 열어 허용하거나 거부해 보세요. 체험 모드에서는 실제 파일을 변경하거나 명령을 실행하지 않습니다.</p>
        : <p className="page-desc mb-5">서버의 Paseo가 실제로 파일을 고치고 명령을 실행합니다. 연결이 끊겨도 계속 진행되고, 위험한 동작은 여기서 승인을 기다립니다.</p>}
      {error && <p role="alert" className="alert mb-4">{error}<button type="button" className="-my-3 min-h-11 min-w-11 shrink-0 text-[13px] underline" onClick={() => setError(null)}>닫기</button></p>}
      {serverError && <p className="notice mb-4 flex items-start gap-2"><AlertTriangle className="mt-1 h-4 w-4 shrink-0" />{serverError}</p>}
      {!DEMO && pairing && <PairingCard data={pairing} onClose={() => setPairing(null)} />}

      {showNew && <NewWorkForm providers={providers} onCreated={(id) => { setShowNew(false); void loadList(); setSelected(id); }} onError={(e) => setError(errorText(e))} />}

      <div className="mb-1 mt-5 flex flex-wrap items-center gap-x-2 px-1">
        <h2 className="text-sm font-semibold">작업 목록</h2>
        {waiting > 0 && <span className="text-xs font-medium text-accent">승인 대기 {waiting}</span>}
        <label className="ml-auto flex min-h-11 items-center gap-2 text-[13px] text-fg-2"><input type="checkbox" className="h-4 w-4 accent-accent" checked={showArchived} onChange={(e) => setShowArchived(e.target.checked)} />보관된 작업 보기</label>
      </div>
      {visible.length === 0 ? <div className="card"><p className="empty">아직 작업이 없습니다. ‘새 작업’이나 지휘 모드 대화로 시작하세요.</p></div> : (
        <ul className="list">
          {visible.map((agent) => {
            const key = agentKeyOf(agent);
            return (
              <li key={agent.id}>
                <button type="button" className="-mx-4 flex w-[calc(100%+2rem)] items-center gap-2 px-3 py-3.5 text-left hover:bg-[var(--hover)] sm:gap-3 sm:px-4" onClick={() => setSelected(agent.id)}>
                  {key ? <AgentAvatar agent={key} size={28} pulse={agent.status === 'running'} /> : <Wrench className="h-5 w-5" />}
                  <div className="min-w-0 flex-1">
                    <div className="line-clamp-2 text-[15px] font-medium leading-5">{agent.title || agent.id}</div>
                    <div className="mt-1 truncate text-xs text-fg-2">{agent.model ?? agent.provider} · {agent.cwd} · {formatAgo(agent.updatedAt ?? agent.createdAt)}</div>
                  </div>
                  <div className="flex shrink-0 flex-col items-end gap-1 sm:flex-row sm:items-center sm:gap-2">
                    {agent.pendingPermissions.length > 0 && <span className="tag !bg-accent/10 font-semibold !text-accent">승인 필요</span>}
                    <StatusTag status={agent.archivedAt ? 'archived' : agent.status} />
                  </div>
                  <ChevronRight className="h-4 w-4 shrink-0 text-fg-3" />
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </div>
    </div>
  );
}

function StatusTag({ status }: { status: string | null }) {
  const map: Record<string, string> = { running: '실행 중', idle: '대기', error: '오류', closed: '종료', initializing: '준비 중', archived: '보관됨' };
  return <span className={`tag ${status === 'error' ? '!text-danger' : status === 'running' ? '!text-success' : ''}`}>{map[status ?? ''] ?? status ?? '—'}</span>;
}

function NewWorkForm({ providers, onCreated, onError }: { providers: WorkProvider[] | null; onCreated: (id: string) => void; onError: (e: unknown) => void }) {
  const [agentKey, setAgentKey] = useState<AgentKey>('claude');
  const [prompt, setPrompt] = useState('');
  const [cwd, setCwd] = useState(() => readPreference(DEFAULT_CWD_KEY) || '/home/espera/work');
  const [model, setModel] = useState('');
  const [effort, setEffort] = useState('');
  const [modeId, setModeId] = useState('');
  const [worktree, setWorktree] = useState(true);
  const [busy, setBusy] = useState(false);
  const provider = providers?.find((p) => p.provider === PROVIDER_OF[agentKey]) ?? null;
  const efforts = useMemo(() => (provider?.models.find((m) => m.id === model) ?? provider?.models.find((m) => m.isDefault) ?? provider?.models[0])?.efforts ?? [], [provider, model]);

  async function submit() {
    if (!prompt.trim() || !cwd.trim() || busy) return;
    setBusy(true);
    try {
      writePreference(DEFAULT_CWD_KEY, cwd.trim());
      const { agentId } = await agentsApi.createWork({ agentKey, prompt: prompt.trim(), cwd: cwd.trim(), model: model || null, effort: effort || null, modeId: modeId || null, worktree });
      setPrompt('');
      onCreated(agentId);
    } catch (e) { onError(e); } finally { setBusy(false); }
  }

  return (
    <section className="card fade-in p-4 sm:p-5">
      <h2 className="section-title mb-3">새 작업</h2>
      <div className="mb-3 flex flex-wrap gap-2">
        {AGENT_KEYS.map((key) => {
          const p = providers?.find((x) => x.provider === PROVIDER_OF[key]);
          const unavailable = providers !== null && (!p || !p.available);
          return (
            <button key={key} type="button" disabled={unavailable} onClick={() => { setAgentKey(key); setModel(''); setEffort(''); setModeId(''); }}
              aria-pressed={agentKey === key}
              className={`inline-flex min-h-11 items-center gap-2 rounded-full border pl-2 pr-3 text-sm disabled:opacity-40 ${agentKey === key ? 'border-accent/50 bg-accent/10' : 'border-line text-fg-2'}`}
              title={unavailable ? (p?.error ?? 'Paseo에서 이 CLI를 쓸 수 없습니다') : undefined}>
              <AgentAvatar agent={key} size={26} />{AGENT_META[key].name}
            </button>
          );
        })}
      </div>
      <textarea className="input min-h-[96px]" placeholder="무엇을 할까요? (예: 로그인 버그 고치고 테스트 추가)" value={prompt} onChange={(e) => setPrompt(e.target.value)} maxLength={20000} />
      <div className="mt-3 grid gap-3 sm:grid-cols-2">
        <label className="block sm:col-span-2"><span className="label">작업 폴더 (EC2의 git 저장소 경로)</span><input className="input mt-1.5 font-mono" value={cwd} onChange={(e) => setCwd(e.target.value)} /></label>
        <label className="block"><span className="label">모델</span>
          <select className="input mt-1.5" value={model} onChange={(e) => { setModel(e.target.value); setEffort(''); }}>
            <option value="">프로필 기본값</option>
            {provider?.models.map((m) => <option key={m.id} value={m.id}>{m.label}</option>)}
          </select>
        </label>
        <label className="block"><span className="label">추론 단계</span>
          <select className="input mt-1.5" value={effort} onChange={(e) => setEffort(e.target.value)} disabled={!efforts.length}>
            <option value="">프로필 기본값</option>
            {efforts.map((x) => <option key={x.id} value={x.id}>{x.label}</option>)}
          </select>
        </label>
        <label className="block"><span className="label">권한 모드</span>
          <select className="input mt-1.5" value={modeId} onChange={(e) => setModeId(e.target.value)}>
            <option value="">CLI 기본 (위험한 동작은 승인 요청)</option>
            {provider?.modes.filter((m) => !/bypass|full[-_]?access|yolo|dangerous/i.test(m.id)).map((m) => <option key={m.id} value={m.id}>{m.label}{m.permissionTier ? ` · ${m.permissionTier}` : ''}</option>)}
          </select>
        </label>
        <label className="flex min-h-11 items-center gap-2 self-end text-sm"><input type="checkbox" className="h-4 w-4 shrink-0 accent-accent" checked={worktree} onChange={(e) => setWorktree(e.target.checked)} />새 브랜치·worktree에서 작업 (권장)</label>
      </div>
      <button type="button" className="btn btn-primary mt-4 min-h-11" disabled={busy || !prompt.trim() || !cwd.trim()} onClick={() => void submit()}><Play className="h-4 w-4" />{busy ? '시작 중…' : '작업 시작'}</button>
    </section>
  );
}

function WorkDetail({ id, tick, onBack }: { id: string; tick: number; onBack: () => void }) {
  const [origin, setOrigin] = useState<string>();
  useEffect(() => {
    if (DEMO) void import('../../demo/engine.js').then(m => setOrigin(m.roomForJob(id)));
  }, [id]);
  const [agent, setAgent] = useState<WorkAgent | null>(null);
  const [timeline, setTimeline] = useState<TimelineItem[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [decision, setDecision] = useState<{ requestId: string; choice: 'allow' | 'deny' } | null>(null);
  const [receipt, setReceipt] = useState<string | null>(null);
  const scroller = useRef<HTMLDivElement | null>(null);
  const firstRequest = agent?.pendingPermissions[0]?.id;

  const loadSeq = useRef(0);
  const load = useCallback(async () => {
    const seq = ++loadSeq.current;
    try {
      const data = await agentsApi.workAgent(id);
      if (seq !== loadSeq.current) return null; // stale (older poll, or a previous work item)
      setAgent(data.agent); setTimeline(data.timeline ?? []); setError(data.agent ? null : '작업을 찾을 수 없습니다.');
      return data.agent;
    } catch (e) {
      if (seq === loadSeq.current) setError(errorText(e));
      return null;
    }
  }, [id]);

  useEffect(() => { void load(); }, [load, tick]);
  useEffect(() => {
    const timer = window.setInterval(() => { if (document.visibilityState === 'visible') void load(); }, agent?.status === 'running' ? 4000 : 15000);
    return () => window.clearInterval(timer);
  }, [load, agent?.status]);
  // A live timeline must never pull a pending decision or a failed action offscreen.
  useEffect(() => {
    const el = scroller.current;
    if (el && (firstRequest || actionError || error)) el.scrollTop = 0;
  }, [firstRequest, actionError, error]);
  useEffect(() => {
    const el = scroller.current;
    if (el && !firstRequest && !actionError && !error) el.scrollTop = el.scrollHeight;
  }, [timeline.length, firstRequest, actionError, error]);

  async function act(fn: () => Promise<unknown>) {
    setBusy(true);
    setActionError(null);
    setReceipt(null);
    // Action errors live apart from `error`, so background polls (which clear `error`) can't hide a failed stop.
    try { await fn(); await load(); } catch (e) { setActionError(errorText(e)); void load(); } finally { setBusy(false); }
  }

  async function decide(requestId: string, choice: 'allow' | 'deny') {
    if (busy) return;
    setDecision({ requestId, choice });
    await act(async () => {
      const result = await agentsApi.permission(id, requestId, choice);
      if (result?.ok !== true) throw new Error('처리 결과를 확인하지 못했습니다. 다시 시도해 주세요.');
      setReceipt(choice === 'allow' ? '요청을 허용했습니다.' : '요청을 거부했습니다.');
    });
    setDecision(null);
  }

  // Stop is only reported as done when the server explicitly confirms it; otherwise show its error and keep the button usable for a retry.
  async function stopWork() {
    await act(async () => {
      const result = await agentsApi.stopWork(id);
      if (!result || result.ok !== true) throw new Error('서버가 중지를 확인하지 않았습니다. 다시 시도하세요.');
    });
  }

  const key = agent ? agentKeyOf(agent) : null;
  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      <TopBar onBack={onBack}
        leading={key ? <span className="ml-1 hidden min-[400px]:inline-flex"><AgentAvatar agent={key} size={28} pulse={agent?.status === 'running'} /></span> : null}
        title={agent?.title ?? '작업'}
        subtitle={<>{agent?.model ?? agent?.provider} · <span className="font-mono">{agent?.cwd}</span></>}
        actions={<>
          {firstRequest ? <span className="tag shrink-0 !bg-accent/10 font-medium !text-accent">승인 필요</span> : <StatusTag status={agent?.archivedAt ? 'archived' : agent?.status ?? null} />}
          <button type="button" className="icon-btn min-h-11 min-w-11" disabled={busy || !agent || (agent.status !== 'running' && !agent.pendingPermissions.length)} onClick={() => void stopWork()} aria-label="중지"><Square className="h-4 w-4" /></button>
          <button type="button" className="icon-btn min-h-11 min-w-11" disabled={busy || !agent || Boolean(agent.archivedAt)} onClick={() => void act(() => agentsApi.archiveWork(id))} aria-label="보관"><Archive className="h-4 w-4" /></button>
        </>} />
    {(origin || receipt) && (
      <div className="shrink-0 border-b border-line/60 bg-card">
        <div className="mx-auto flex min-h-12 max-w-2xl flex-wrap items-center justify-between gap-x-2 px-4 py-1 text-[13px] sm:px-6">
          <span role="status" className="text-fg-2">{receipt ?? '체험 모드'}</span>
          {origin && <a className={`inline-flex min-h-11 items-center justify-center gap-1.5 rounded-xl text-sm font-semibold ${!firstRequest && receipt ? 'bg-accent px-3 text-[rgb(var(--accent-fg))] hover:bg-accent/90' : 'text-accent hover:underline'}`}
            href={href({ name: 'room', id: origin })}>대화로 돌아가기<ArrowRight aria-hidden="true" className="h-4 w-4" /></a>}
        </div>
      </div>
    )}
    <div ref={scroller} className="min-h-0 flex-1 overflow-y-auto">
    <div className="page !pb-6 [overflow-wrap:anywhere] md:!pt-6">
      {error && <p role="alert" className="alert mb-4">{error}</p>}
      {actionError && <p role="alert" className="alert mb-4">{actionError}<button type="button" className="-my-3 min-h-11 min-w-11 shrink-0 text-[13px] underline" onClick={() => setActionError(null)}>닫기</button></p>}
      {agent?.lastError && <p className="alert mb-4">{agent.lastError}</p>}

      {agent?.pendingPermissions.map((p) => {
        const pending = decision?.requestId === p.id ? decision.choice : null;
        const title = p.title || p.name;
        return (
          <section key={p.id} aria-label={`승인 요청: ${title}`} aria-busy={!!pending} className="mb-5 rounded-2xl border border-accent/40 bg-card p-4 sm:p-5">
            <h2 className="text-base font-semibold leading-6">승인 요청: {title}</h2>
            {p.description && <p className="mt-1.5 whitespace-pre-wrap text-sm leading-6 text-fg-2">{p.description}</p>}
            {agent.cwd && <p className="mt-2 text-[13px] leading-5 text-fg-2">작업 폴더 · <span className="font-mono">{agent.cwd}</span></p>}
            {p.input && <pre tabIndex={0} aria-label="요청 내용" className="mt-3 max-h-[min(14rem,28dvh)] overflow-auto whitespace-pre-wrap rounded-xl bg-[rgb(var(--code-bg))] p-3 font-mono text-[13px] leading-[1.65] [word-break:normal]">{p.input}</pre>}
            <div role="group" aria-label={title} className="mt-4 grid grid-cols-2 gap-2">
              <button type="button" className="btn btn-primary !h-12" disabled={busy} onClick={() => void decide(p.id, 'allow')}>
                {pending === 'allow' ? <Loader2 className="h-4 w-4 animate-spin" /> : <Check className="h-4 w-4" />}허용
              </button>
              <button type="button" className="btn !h-12 border border-line text-fg hover:bg-surface" disabled={busy} onClick={() => void decide(p.id, 'deny')}>
                {pending === 'deny' ? <Loader2 className="h-4 w-4 animate-spin" /> : <X className="h-4 w-4" />}거부
              </button>
            </div>
          </section>
        );
      })}

      <div className="space-y-4">
        {timeline.length > 0 && <h2 className="text-sm font-semibold text-fg-2">작업 기록</h2>}
        {timeline.length === 0 && <p className="empty">아직 기록이 없습니다.</p>}
        {timeline.map((item, index) => <TimelineRow key={index} item={item} />)}
      </div>

    </div>
    </div>
      <div className="pb-safe shrink-0 border-t border-line/60 bg-bg pt-2">
        <div className="mx-auto flex max-w-2xl items-end gap-2 px-3 pb-2 sm:px-6 sm:pb-4">
          <textarea className="input max-h-[28dvh] min-h-11 min-w-0 flex-1 resize-none !rounded-2xl !text-base [field-sizing:content]" rows={1} aria-label="추가 지시" placeholder="추가 지시" value={text} onChange={(e) => setText(e.target.value)} />
          <button type="button" className="btn btn-primary !h-11 !w-11 !rounded-full !px-0" aria-label="보내기" disabled={busy || !agent || !text.trim()} onClick={() => void act(async () => { await agentsApi.sendWork(id, text.trim()); setText((current) => current === text ? '' : current); })}><Send className="h-4 w-4" /></button>
        </div>
      </div>
    </div>
  );
}

function TimelineRow({ item }: { item: TimelineItem }) {
  if (item.type === 'user_message') return <div className="ml-auto w-fit max-w-[90%] whitespace-pre-wrap rounded-[20px] rounded-br-md bg-accent/10 px-4 py-2.5 text-[15px] leading-[1.7] tracking-[-0.01em] sm:max-w-[80%] sm:text-base sm:leading-[1.7]">{item.text}</div>;
  if (item.type === 'assistant_message') return <MarkdownContent content={item.text ?? ''} />;
  if (item.type === 'reasoning') return <details className="text-sm leading-6 text-fg-2"><summary className="min-h-11 cursor-pointer py-2.5">생각</summary><p className="whitespace-pre-wrap">{item.text}</p></details>;
  if (item.type === 'tool_call') {
    return (
      <details className="rounded-xl border border-line bg-card text-[13px] leading-5">
        <summary className="min-h-11 cursor-pointer px-3 py-3 font-medium"><Wrench className="mx-1 inline h-3.5 w-3.5" />{item.name ?? 'tool'} <span className="font-normal text-fg-2">{item.status}</span></summary>
        {item.detail && <pre className="max-h-60 overflow-auto whitespace-pre-wrap border-t border-line p-3 font-mono text-xs leading-5">{item.detail}</pre>}
      </details>
    );
  }
  if (item.type === 'todo') {
    return (
      <div className="rounded-xl border border-line bg-card p-3 text-sm leading-6">
        <div className="mb-1 font-medium"><ListTodo className="mr-1 inline h-3.5 w-3.5" />할 일</div>
        {item.items?.map((t, i) => <div key={i} className={t.status === 'completed' ? 'text-fg-3 line-through' : ''}>• {t.text}</div>)}
      </div>
    );
  }
  return <div className={`text-[13px] leading-5 ${item.type === 'error' ? 'text-danger' : 'text-fg-2'}`}>{item.message}</div>;
}

function PairingCard({ data, onClose }: { data: Record<string, unknown>; onClose: () => void }) {
  const urls = Object.values(data).filter((v): v is string => typeof v === 'string' && /^https?:\/\/|^paseo:\/\//.test(v));
  return (
    <div className="card mb-6 p-4">
      <div className="flex items-center"><h2 className="section-title flex-1">Paseo 모바일 앱 연결</h2><button type="button" className="icon-btn" onClick={onClose} aria-label="닫기"><X className="h-4 w-4" /></button></div>
      <p className="mt-1 text-sm text-fg-2">iPhone의 Paseo 앱에서 아래 링크를 열면 종단간 암호화 릴레이로 이 서버에 연결됩니다. 링크는 비밀번호처럼 다루세요.</p>
      {urls.map((u) => <a key={u} href={u} className="mt-2 block break-all font-mono text-xs underline">{u}</a>)}
      <details className="mt-2 text-xs"><summary className="cursor-pointer text-fg-3">원본</summary><pre className="mt-1 whitespace-pre-wrap break-all">{JSON.stringify(data, null, 2)}</pre></details>
    </div>
  );
}
