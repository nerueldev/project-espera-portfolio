import { readPreference, writePreference } from '../services/preferences.js';
import { drafts } from '../services/drafts.js';
import { openStream } from '../services/transport.js';
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, ArrowRight, ArrowUp, Cpu, Crown, Hammer, Layers, ListOrdered, Loader2, MoreHorizontal, Square, WifiOff } from 'lucide-react';
import { AGENT_KEYS, parseMentions, type AgentKey, type Message, type ReplyStyle } from '@espera/shared';
import { AGENT_META, agentsApi, errorText, type Room, type RoomState } from '../services/agents.js';
import { MarkdownContent } from '../components/Chat/MarkdownContent.js';
import { navigate } from '../app/router.js';
import { MODE_META, useRooms } from '../app/rooms.js';
import { useStatus, useToast } from '../app/status.js';
import { AgentAvatar, AvatarStack, TopBar } from '../app/ui.js';
import { ModelSheet, RoomSettingsSheet } from './RoomSheets.js';

const FAIL_LABEL: Record<string, string> = {
  canceled: '중지됨', timeout: '시간 초과', error: '오류', auth_required: '로그인 필요', quota_exceeded: '한도 도달', interrupted: '중단됨', skipped: '건너뜀', offline: '서버 끊김',
};
const IDLE: RoomState = { status: 'idle', turnsDone: 0, maxTurns: 0, pending: [] };

export function RoomScreen({ roomId }: { roomId: string }) {
  const toast = useToast();
  const rooms = useRooms();
  const [room, setRoom] = useState<Room | null>(null);
  const [messages, setMessages] = useState<Message[]>([]);
  const [state, setState] = useState<RoomState>(IDLE);
  const [connected, setConnected] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [sheet, setSheet] = useState<'models' | 'settings' | null>(null);
  const runToMessage = useRef(new Map<string, string>());
  const scroller = useRef<HTMLDivElement | null>(null);
  const stick = useRef(true);
  // Only the most recently started reload may apply its result; older responses (or ones for a previous room) are dropped.
  const reloadSeq = useRef(0);
  const stateRevision = useRef(0);

  const reload = useCallback(async () => {
    const seq = ++reloadSeq.current;
    const revision = stateRevision.current;
    try {
      const data = await agentsApi.room(roomId);
      if (seq !== reloadSeq.current) return;
      setRoom(data.room);
      setMessages((list) => {
        const streaming = new Map(list.filter((m) => m.runStatus === 'running' && m.content).map((m) => [m.id, m.content]));
        // Keep locally streamed text when the server snapshot is older (empty or a prefix of what we already have).
        return data.messages.map((m) => {
          const local = streaming.get(m.id);
          if (m.runStatus !== 'running' || !local) return m;
          return !m.content || (local.length > m.content.length && local.startsWith(m.content)) ? { ...m, content: local } : m;
        });
      });
      if (data.state && revision === stateRevision.current) setState(data.state);
      setLoadError(null);
    } catch (error) {
      if (seq !== reloadSeq.current) return;
      setLoadError(errorText(error, '대화를 불러오지 못했습니다.'));
    }
  }, [roomId]);

  useEffect(() => {
    setRoom(null); setMessages([]); setState(IDLE); runToMessage.current.clear(); stick.current = true;
    void reload();
  }, [roomId, reload]);

  // Live stream; EventSource reconnects by itself and the server replays state and partial text.
  // If the browser gives up (readyState CLOSED, e.g. a non-200 reply), we reopen it ourselves with backoff.
  useEffect(() => {
    let disposed = false;
    let source: ReturnType<typeof openStream> | null = null;
    let timer: number | undefined;
    let retryTimer: number | undefined;
    let attempt = 0;
    const soon = () => { window.clearTimeout(timer); timer = window.setTimeout(() => { if (!disposed) void reload(); }, 250); };
    const placeholder = (data: any, text = ''): Message => ({ id: data.messageId, conversationId: roomId, role: 'assistant', content: text, agentKey: data.agentKey, runStatus: 'running', createdAt: new Date().toISOString() } as Message);

    const connect = () => {
      if (disposed) return;
      const es = openStream(agentsApi.roomStreamUrl(roomId));
      source = es;
      const on = (type: string, handler: (data: any) => void) => es.addEventListener(type, (event) => {
        if (disposed || source !== es) return; // stale stream
        try { handler(JSON.parse((event as MessageEvent).data)); } catch { /* malformed */ }
      });
      es.onopen = () => { if (disposed || source !== es) return; attempt = 0; setConnected(true); soon(); };
      es.onerror = () => {
        if (disposed || source !== es) return;
        setConnected(false);
        if (es.readyState === EventSource.CLOSED) {
          es.close();
          window.clearTimeout(retryTimer);
          retryTimer = window.setTimeout(connect, Math.min(30000, 1000 * 2 ** attempt++));
        }
      };
      register(on);
    };

    const register = (on: (type: string, handler: (data: any) => void) => void) => {
      on('room.state', (d) => {
        stateRevision.current++;
        setState({ status: d.status, turnsDone: d.turnsDone, maxTurns: d.maxTurns, pending: d.pending ?? [], orchestration: d.orchestration ?? null });
      });
      on('turn.queued', (d) => {
        runToMessage.current.set(d.runId, d.messageId);
        setMessages((list) => (list.some((m) => m.id === d.messageId) ? list : [...list, placeholder(d)]));
      });
      on('turn.snapshot', (d) => {
        runToMessage.current.set(d.runId, d.messageId);
        setMessages((list) => (list.some((m) => m.id === d.messageId)
          ? list.map((m) => (m.id === d.messageId && m.runStatus === 'running' && d.text ? { ...m, content: d.text } : m))
          : [...list, placeholder(d, d.text)]));
      });
      on('turn.delta', (d) => {
        const id = runToMessage.current.get(d.runId);
        if (!id) { soon(); return; }
        setMessages((list) => list.map((m) => (m.id === id && m.runStatus === 'running' ? { ...m, content: (m.content || '') + d.text } : m)));
      });
      on('turn.done', (d) => { runToMessage.current.delete(d.runId); soon(); });
      on('room.message', (d) => {
        const message = d.message as Message;
        setMessages((list) => (list.some((m) => m.id === message.id) ? list.map((m) => (m.id === message.id ? message : m)) : [...list, message]));
      });
      on('room.notice', (d) => toast(d.level, d.text));
    };

    connect();
    return () => { disposed = true; window.clearTimeout(timer); window.clearTimeout(retryTimer); source?.close(); source = null; };
  }, [roomId, reload, toast]);

  useEffect(() => {
    const el = scroller.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [messages]);

  // Keep the latest reply visible when the composer grows or the keyboard opens.
  useEffect(() => {
    const el = scroller.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => {
      if (stick.current) el.scrollTop = el.scrollHeight;
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [room?.id]);

  if (loadError && !room) {
    return (
      <div className="flex flex-1 flex-col">
        <TopBar title="대화" onBack={() => navigate({ name: 'rooms' })} />
        <div className="flex flex-1 items-center justify-center p-6 text-center">
          <div><p className="text-sm text-fg-2">{loadError}</p><button type="button" className="btn btn-secondary mt-4" onClick={() => void reload()}>다시 시도</button></div>
        </div>
      </div>
    );
  }

  const participants = room?.participants ?? [];
  const running = state.status !== 'idle' || messages.some((m) => m.runStatus === 'running');
  const conductor = room?.mode === 'orchestrate' ? room.settings?.conductor ?? participants[0] : null;
  const modeLabel = room ? MODE_META[room.mode]?.label : '';
  const subtitle = [
    modeLabel,
    room?.mode === 'debate' && state.status !== 'idle' && state.maxTurns ? `${state.turnsDone}/${state.maxTurns}턴` : null,
    state.status === 'stopping' ? '멈추는 중…' : null,
    !connected ? '재연결 중…' : null,
  ].filter(Boolean).join(' · ');
  const customModels = Object.keys(room?.settings?.models ?? {}).length;
  const pendingWork = messages.find((m) => m.runStatus === 'work_running');

  function showPendingWork() {
    const note = scroller.current?.querySelector<HTMLElement>('[data-work-running]');
    if (!note) return;
    const link = note.querySelector<HTMLAnchorElement>('a[href^="#/work/"]');
    (link ?? note).scrollIntoView({ block: 'center' });
    link?.focus({ preventScroll: true });
  }

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      <TopBar
        onBack={() => navigate({ name: 'rooms' })}
        leading={<span className="ml-1 hidden min-[400px]:inline-flex"><AvatarStack agents={participants} size={28} pending={state.pending} /></span>}
        title={room?.title ?? '…'}
        subtitle={subtitle}
        actions={<>
          <button type="button" className={`icon-btn relative min-h-11 min-w-11 ${customModels ? 'text-accent' : ''}`} onClick={() => setSheet('models')} aria-label="모델 선택" title="이 방의 모델">
            <Cpu className="h-5 w-5" />{customModels > 0 && <span className="absolute right-1.5 top-1.5 h-2 w-2 rounded-full bg-accent" />}
          </button>
          <button type="button" className="icon-btn min-h-11 min-w-11" onClick={() => setSheet('settings')} aria-label="대화 설정"><MoreHorizontal className="h-5 w-5" /></button>
        </>}
      />

      <Banners participants={participants} connected={connected} />
      {room?.mode === 'orchestrate' && state.orchestration && state.status !== 'idle' && (
        <div className="border-b border-line/60 bg-accent/[0.04]">
          <div className="mx-auto flex min-h-11 max-w-3xl items-center gap-2 px-4 text-[13px] sm:px-6">
            <Loader2 className="h-4 w-4 shrink-0 animate-spin text-accent" />
            <div className="flex flex-wrap items-center gap-x-2 py-1">
              <span className="font-medium">{state.orchestration.phase === 'final' ? '최종 보고 작성 중' : state.orchestration.phase === 'delegates' ? '맡긴 일 진행 중' : '지휘자가 계획 중'}</span>
              <span className="tabular-nums text-fg-2">{Math.min(state.orchestration.round, state.orchestration.maxRounds)}/{state.orchestration.maxRounds} 라운드</span>
            </div>
            {state.orchestration.waitingWork > 0 && <button type="button" disabled={!pendingWork} onClick={showPendingWork}
              className="ml-auto inline-flex min-h-11 shrink-0 items-center gap-1 font-medium text-accent enabled:hover:underline disabled:text-fg-2">
              <Hammer className="h-3.5 w-3.5" />작업 {state.orchestration.waitingWork}개 대기{pendingWork && <ArrowRight className="h-3.5 w-3.5" />}
            </button>}
          </div>
        </div>
      )}

      <div ref={scroller} className="min-h-0 flex-1 overflow-y-auto" onScroll={(e) => { const el = e.currentTarget; stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80; }}>
        <div className="mx-auto w-full max-w-3xl space-y-6 px-4 py-5 sm:space-y-7 sm:px-6 sm:py-7">
          {room && messages.length === 0 && <EmptyRoom room={room} />}
          {messages.map((m) => <MessageView key={m.id} message={m} conductor={conductor} />)}
        </div>
      </div>

      {room && <Composer room={room} running={running} onStopSettled={() => void reload()} onSent={(message) => {
        stick.current = true;
        setMessages((list) => (list.some((m) => m.id === message.id) ? list : [...list, message]));
        rooms.upsert({ ...room, updatedAt: new Date().toISOString() });
        void reload();
      }} />}

      {sheet === 'models' && room && <ModelSheet room={room} onClose={() => setSheet(null)} onSaved={(r) => setRoom(r)} />}
      {sheet === 'settings' && room && <RoomSettingsSheet room={room} onClose={() => setSheet(null)} onSaved={(r) => { setRoom(r); rooms.upsert(r); }}
        onDeleted={() => { rooms.remove(room.id); navigate({ name: 'rooms' }, true); }} />}
    </div>
  );
}

function Banners({ participants, connected }: { participants: AgentKey[]; connected: boolean }) {
  const status = useStatus();
  const offline = status.server && !status.server.connected;
  const blocked = participants.filter((a) => ['signed_out', 'not_installed'].includes(status.chatSignin(a)));
  if (!offline && !blocked.length && connected) return null;
  return (
    <a href="#/settings/status" className="flex min-h-11 items-center gap-2 border-b border-line/60 bg-danger/[0.07] px-4 py-2 text-[13px] text-danger">
      {offline || !connected ? <WifiOff className="h-4 w-4 shrink-0" /> : <AlertTriangle className="h-4 w-4 shrink-0" />}
      <span className="min-w-0 flex-1 leading-5 [overflow-wrap:anywhere]">
        {offline ? '에이전트 서버가 오프라인이라 AI가 답할 수 없습니다.' : !connected ? '실시간 연결이 끊겼습니다. 다시 연결하는 중…' : `${blocked.map((a) => AGENT_META[a].name).join(', ')}: 서버에서 로그인이 필요합니다.`}
      </span>
      <ArrowRight className="h-4 w-4 shrink-0" />
    </a>
  );
}

function EmptyRoom({ room }: { room: Room }) {
  const tips: Record<string, string> = {
    direct: `${AGENT_META[room.participants[0]]?.name ?? 'AI'}에게 말을 걸어보세요. 이 방의 기억은 이 AI에게만 보입니다.`,
    group: '@멘션으로 특정 AI만 부를 수 있어요. 멘션이 없으면 모두 답합니다.',
    debate: '토론 주제를 보내면 AI들이 정해진 턴만큼 번갈아 말합니다. 언제든 멈출 수 있어요.',
    orchestrate: '지휘자에게 할 일을 알려 주세요. 필요한 작업을 다른 AI에게 나눠 맡기고 결과를 모아 보고합니다.',
  };
  const Icon = MODE_META[room.mode]?.icon;
  return (
    <div className="flex flex-col items-center px-6 py-16 text-center">
      <AvatarStack agents={room.participants} size={44} />
      <div className="mt-4 inline-flex items-center gap-1.5 text-[13px] font-medium text-fg-2">{Icon && <Icon className="h-4 w-4" />}{MODE_META[room.mode]?.label}</div>
      <p className="mt-2 max-w-sm text-[14px] leading-6 text-fg-2">{tips[room.mode]}</p>
    </div>
  );
}

// ------------------------------------------------------------------ messages
const DELEGATE_RE = /<delegate\b([^>]*)>([\s\S]*?)(<\/delegate>|$)/gi;

function splitDelegations(text: string): Array<{ kind: 'text'; text: string } | { kind: 'delegate'; to: string; work: boolean; repo: string | null; task: string; open: boolean }> {
  const parts: ReturnType<typeof splitDelegations> = [];
  let last = 0;
  for (const match of text.matchAll(DELEGATE_RE)) {
    if (match.index! > last) parts.push({ kind: 'text', text: text.slice(last, match.index) });
    const attrs = Object.fromEntries([...match[1].matchAll(/([a-z]+)\s*=\s*"([^"]*)"/gi)].map((m) => [m[1].toLowerCase(), m[2]]));
    parts.push({ kind: 'delegate', to: (attrs.to ?? '').toLowerCase(), work: (attrs.kind ?? '').toLowerCase() === 'work', repo: attrs.repo ?? null, task: match[2].trim(), open: !match[3] });
    last = match.index! + match[0].length;
  }
  if (last < text.length) parts.push({ kind: 'text', text: text.slice(last) });
  return parts;
}

const ALIAS: Record<string, AgentKey> = { claude: 'claude', gpt: 'gpt', codex: 'gpt', gemini: 'gemini', agy: 'gemini' };

function MessageView({ message, conductor }: { message: Message; conductor: AgentKey | null }) {
  if (message.role === 'user') {
    return (
      <div className="flex justify-end">
        <div className="max-w-[90%] whitespace-pre-wrap rounded-[20px] rounded-br-md bg-accent/10 px-4 py-2.5 text-[15px] leading-[1.7] tracking-[-0.01em] text-fg [overflow-wrap:anywhere] sm:max-w-[80%] sm:text-base sm:leading-[1.7]">{message.content}</div>
      </div>
    );
  }
  const agent = (message.agentKey ?? 'claude') as AgentKey;
  const runningNow = message.runStatus === 'running';
  const isWork = message.content.startsWith('🛠') || message.runStatus === 'work_running';
  if (isWork) return <WorkNote message={message} agent={agent} />;
  const failed = message.runStatus && !['ok', 'running', 'work_running'].includes(message.runStatus);
  const parts = message.content.includes('<delegate') ? splitDelegations(message.content) : null;
  return (
    <div className="grid min-w-0 grid-cols-[30px_minmax(0,1fr)] items-center gap-x-2.5 gap-y-1.5 sm:items-start sm:gap-x-3">
      <AgentAvatar agent={agent} size={30} pulse={runningNow && !message.content} />
      <div className="flex min-h-[30px] flex-wrap items-center gap-x-2 gap-y-0.5 text-xs leading-5 [overflow-wrap:anywhere]">
        <span className="text-[15px] font-semibold">{AGENT_META[agent]?.name ?? agent}</span>
        {conductor === agent && <span className="inline-flex items-center gap-1 font-medium text-accent"><Crown className="h-3 w-3" />지휘자</span>}
        {message.modelId && <span className="text-fg-2">{message.modelId}</span>}
        {failed && <span className="inline-flex items-center gap-1 text-danger"><AlertTriangle className="h-3 w-3" />{FAIL_LABEL[message.runStatus!] ?? message.runStatus}</span>}
      </div>
      <div className="col-span-2 min-w-0 space-y-3 sm:col-span-1 sm:col-start-2">
        {!message.content && runningNow && <span role="status" className="inline-flex items-center gap-2 text-[14px] text-fg-2"><Loader2 className="h-4 w-4 animate-spin" />생각 중…</span>}
        {parts ? parts.map((part, i) => (part.kind === 'text'
          ? (part.text.trim() ? <MarkdownContent key={i} content={part.text} streaming={runningNow && i === parts.length - 1} /> : null)
          : <DelegateCard key={i} to={ALIAS[part.to] ?? null} raw={part.to} work={part.work} repo={part.repo} task={part.task} open={part.open && runningNow} />))
          : message.content ? <MarkdownContent content={message.content} streaming={runningNow} /> : null}
      </div>
    </div>
  );
}

function DelegateCard({ to, raw, work, repo, task, open }: { to: AgentKey | null; raw: string; work: boolean; repo: string | null; task: string; open: boolean }) {
  return (
    <div className="rounded-xl border border-line bg-card px-3.5 py-3 [overflow-wrap:anywhere] sm:px-4">
      <div className="flex flex-wrap items-center gap-2 text-sm font-medium">
        {to ? <AgentAvatar agent={to} size={20} /> : null}
        <span>{to ? AGENT_META[to].name : raw}에게 맡김</span>
        {work && <span className="inline-flex min-w-0 items-center gap-1 text-xs text-fg-2"><Hammer className="h-3.5 w-3.5 shrink-0" />{import.meta.env.MODE === 'demo' ? '데모 작업' : '실제 작업'}{repo ? ` · ${repo}` : ''}</span>}
        {open && <Loader2 className="ml-auto h-3.5 w-3.5 animate-spin text-fg-3" />}
      </div>
      {task && <div className="mt-2 text-fg-2 [&_.prose-chat]:!text-sm [&_.prose-chat]:!leading-6"><MarkdownContent content={task} /></div>}
    </div>
  );
}

function WorkNote({ message, agent }: { message: Message; agent: AgentKey }) {
  const running = message.runStatus === 'work_running';
  const failed = ['error', 'auth_required', 'canceled'].includes(message.runStatus ?? '');
  const [head, ...rest] = message.content.replace(/^🛠\s*/, '').split('\n');
  const body = rest.join('\n').trim();
  return (
    <div data-work-running={running || undefined} className={`min-w-0 rounded-2xl border bg-card p-4 [overflow-wrap:anywhere] sm:ml-[42px] sm:p-5 ${running ? 'border-accent/40' : 'border-line'}`}>
      <div className="flex items-center gap-2 text-sm font-semibold">
        <AgentAvatar agent={agent} size={22} />{AGENT_META[agent].name}
        {running ? <Loader2 className="h-4 w-4 animate-spin text-accent" /> : failed ? <AlertTriangle className="h-4 w-4 text-danger" /> : <Hammer className="h-4 w-4 text-fg-2" />}
      </div>
      <p className="mt-2 text-[15px] font-semibold leading-6">{head}</p>
      {body && <div className="mt-1.5 text-fg-2 [&_.prose-chat]:!text-[15px]"><MarkdownContent content={body} /></div>}
    </div>
  );
}

// ------------------------------------------------------------------ composer
const REPLY_KEY = import.meta.env.MODE === 'demo' ? 'espera_demo_reply_style' : 'espera_reply_style';
function Composer({ room, running, onSent, onStopSettled }: { room: Room; running: boolean; onSent: (message: Message) => void; onStopSettled: () => void }) {
  const toast = useToast();
  const [draft, setDraft] = useState(() => drafts.get(room.id) ?? '');
  useEffect(() => { if (draft) drafts.set(room.id, draft); else drafts.delete(room.id); }, [draft, room.id]);
  const [replyStyle, setReplyStyle] = useState<ReplyStyle>(() => readPreference(REPLY_KEY) === 'parallel' ? 'parallel' : 'sequential');
  const [maxTurns, setMaxTurns] = useState<number | ''>('');
  const [sending, setSending] = useState(false);
  const [stopping, setStopping] = useState(false);
  const input = useRef<HTMLTextAreaElement | null>(null);
  const mentioned = useMemo(() => parseMentions(draft), [draft]);

  useLayoutEffect(() => {
    const el = input.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${el.scrollHeight}px`;
  }, [draft]);

  function toggleMention(agent: AgentKey) {
    const next = mentioned.includes(agent)
      ? draft.replace(/@[\p{L}\p{N}_-]+ ?/gu, (match) => parseMentions(match).includes(agent) ? '' : match)
      : `@${agent} ${draft}`;
    setDraft(next);
    input.current?.focus({ preventScroll: true });
  }

  async function send() {
    const content = draft.trim();
    if (!content || sending || running) return;
    setSending(true);
    try {
      const result = await agentsApi.sendTurn(room.id, { content, replyStyle, ...(room.mode === 'debate' && maxTurns ? { maxTurns: Number(maxTurns) } : {}) });
      if (drafts.get(room.id) === draft) drafts.delete(room.id); // also when this screen was left meanwhile
      setDraft((current) => current === draft ? '' : current);
      onSent(result.userMessage);
    } catch (e) { toast('error', errorText(e)); }
    finally { setSending(false); }
  }

  const [stopError, setStopError] = useState<string | null>(null);
  const stopInFlight = useRef(false);
  useEffect(() => { if (!running) setStopError(null); }, [running]);

  async function stop() {
    if (stopInFlight.current) return;
    stopInFlight.current = true;
    setStopping(true);
    setStopError(null);
    try {
      const result = await agentsApi.stop(room.id);
      // The room acknowledges the request; individual jobs report their own state.
      if (!result || result.ok !== true) throw new Error('서버가 중지를 확인하지 않았습니다. 다시 시도하세요.');
    } catch (e) {
      const text = errorText(e, '중지 요청이 확인되지 않았습니다. 다시 시도하세요.');
      setStopError(text);
      toast('error', text);
    } finally {
      stopInFlight.current = false;
      setStopping(false);
      onStopSettled(); // re-read the real room state instead of assuming the outcome
    }
  }

  const mentionable = room.mode === 'group' ? AGENT_KEYS : room.mode === 'debate' ? room.participants : [];
  return (
    <div className="pb-safe shrink-0 border-t border-line/60 bg-bg pt-2">
      <div className="mx-auto w-full max-w-3xl px-3 pb-2 sm:px-6 sm:pb-4">
        {(room.mode === 'group' || room.mode === 'debate') && (
          <div className="mb-2 flex flex-wrap items-center gap-1 sm:gap-2">
            {mentionable.map((agent) => (
              <button key={agent} type="button" className="chip min-h-11 shrink-0 !gap-1 !px-2 sm:!px-3" aria-pressed={mentioned.includes(agent)}
                onClick={() => toggleMention(agent)}>
                <span className={room.mode === 'debate' ? 'hidden min-[440px]:inline-flex' : 'hidden min-[375px]:inline-flex'}><AgentAvatar agent={agent} size={18} /></span>
                {room.mode === 'debate' ? `${AGENT_META[agent].name} 먼저` : AGENT_META[agent].name}
              </button>
            ))}
            {room.mode === 'group' && (
              <div className="tabs ml-auto shrink-0 !p-0.5" role="group" aria-label="답변 방식">
                {(['sequential', 'parallel'] as const).map((style) => (
                  <button key={style} type="button" aria-pressed={replyStyle === style} className={`tab inline-flex min-h-11 min-w-11 items-center justify-center gap-1 !px-2 sm:!px-3 ${replyStyle === style ? 'tab-active' : ''}`}
                    onClick={() => { setReplyStyle(style); writePreference(REPLY_KEY, style); }}>
                    {style === 'sequential' ? <ListOrdered className="hidden h-3.5 w-3.5 sm:block" /> : <Layers className="hidden h-3.5 w-3.5 sm:block" />}{style === 'sequential' ? '순차' : '동시'}
                  </button>
                ))}
              </div>
            )}
            {room.mode === 'debate' && (
              <label className="ml-auto flex shrink-0 items-center gap-1.5 text-[13px] text-fg-2">턴
                <input type="number" min={1} max={30} placeholder="6" value={maxTurns} onChange={(e) => setMaxTurns(e.target.value ? Math.min(30, Math.max(1, Number(e.target.value))) : '')}
                  className="h-11 w-14 rounded-xl border border-line bg-card px-2 text-base text-fg outline-none focus:border-accent focus:ring-2 focus:ring-accent/15" aria-label="최대 턴" />
              </label>
            )}
          </div>
        )}
        {stopError && running && (
          <div role="alert" className="mb-2 flex items-center gap-2 px-1 text-[13px] text-danger">
            <AlertTriangle className="h-4 w-4 shrink-0" /><span className="min-w-0 flex-1">{stopError}</span>
            <button type="button" className="min-h-11 shrink-0 px-2 underline" disabled={stopping} onClick={() => void stop()}>다시 시도</button>
          </div>
        )}
        <div className="flex items-end gap-2 rounded-[24px] border border-line bg-card p-1.5 pl-4 transition-shadow focus-within:border-accent/60 focus-within:ring-2 focus-within:ring-accent/15">
          <textarea
            ref={input}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key !== 'Enter' || e.shiftKey || e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
              if (running || sending || !window.matchMedia('(min-width: 768px)').matches) return;
              e.preventDefault();
              void send();
            }}
            rows={1}
            placeholder={room.mode === 'orchestrate' ? '지휘자에게 맡길 일' : room.mode === 'debate' ? '토론 주제' : '메시지'}
            aria-label="메시지"
            className="max-h-[min(180px,28dvh)] min-h-11 min-w-0 flex-1 resize-none bg-transparent py-2.5 text-base leading-6 outline-none [overflow-wrap:anywhere] placeholder:text-fg-3"
          />
          {running ? (
            <button type="button" onClick={() => void stop()} disabled={stopping} className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-fg text-bg transition-opacity hover:opacity-90" aria-label="중지" aria-busy={stopping}>
              {stopping ? <Loader2 className="h-5 w-5 animate-spin" /> : <Square className="h-3.5 w-3.5 fill-current" />}
            </button>
          ) : (
            <button type="button" onMouseDown={(e) => e.preventDefault()} onClick={() => void send()} disabled={!draft.trim() || sending} className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-accent text-[rgb(var(--accent-fg))] transition-colors enabled:hover:bg-accent/90 disabled:bg-surface disabled:text-fg-3" aria-label="보내기" aria-busy={sending}>
              {sending ? <Loader2 className="h-5 w-5 animate-spin" /> : <ArrowUp className="h-5 w-5" />}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
