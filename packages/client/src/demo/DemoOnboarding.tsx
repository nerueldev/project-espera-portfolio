import React, { useCallback, useId, useSyncExternalStore } from 'react';
import { ArrowRight, Loader2, ShieldCheck } from 'lucide-react';
import { AGENT_KEYS, type AgentKey, type RoomMode } from '@espera/shared';
import { AGENT_META, agentsApi, errorText } from '../services/agents.js';
import { navigate } from '../app/router.js';
import { useRooms } from '../app/rooms.js';
import { useToast } from '../app/status.js';
import { scenarios } from './scenarios.js';
import './demo.css';

export type DemoMode = 'orchestrate' | 'debate' | 'direct';
export interface DemoScenario { id: string; title: string; prompt: string; mode: DemoMode }

const ORDER: DemoMode[] = ['orchestrate', 'debate', 'direct'];
/** Scenarios in presentation order (lead first). A function, so non-demo builds can drop it. */
export function demoScenarios(): DemoScenario[] {
  return scenarios
    .filter((s) => ORDER.includes(s.mode))
    .sort((a, b) => ORDER.indexOf(a.mode) - ORDER.indexOf(b.mode));
}

/*
 * One in-flight start for the whole app. Module-level (not component state) so the home cards,
 * the compact strip and the guide share it and a second start is refused synchronously.
 */
let inFlight: string | null = null;
const listeners = new Set<() => void>();
function setInFlight(id: string | null) { inFlight = id; listeners.forEach((l) => l()); }
function subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; }

/** Shared scenario launcher: creates the simulated room, sends the scripted prompt, opens it. */
export function useDemoStart() {
  const { upsert } = useRooms();
  const toast = useToast();
  const busy = useSyncExternalStore(subscribe, () => inFlight);
  const start = useCallback(async (scenario: DemoScenario) => {
    if (inFlight) return;
    setInFlight(scenario.id);
    try {
      const mode = scenario.mode as RoomMode;
      const { room } = await agentsApi.createRoom({
        mode, participants: participantsFor(scenario.mode), title: scenario.title,
        settings: mode === 'orchestrate' ? { conductor: 'gpt', allowWork: true } : undefined,
      });
      upsert(room);
      try { await agentsApi.sendTurn(room.id, { content: scenario.prompt }); }
      catch (e) { toast('error', errorText(e)); }
      navigate({ name: 'room', id: room.id });
    } catch (e) {
      toast('error', errorText(e));
    } finally {
      setInFlight(null);
    }
  }, [upsert, toast]);
  return { busy, start };
}

/** `label` is the button's exact accessible name (E2E relies on it). */
const META: Record<DemoMode, { label: string; outcome: string }> = {
  orchestrate: { label: '지휘 데모 시작', outcome: 'Claude가 구현안을 만들고 Gemini가 사용성을 검토합니다. 작업을 허용하거나 거부하면 GPT가 결과를 정리합니다.' },
  debate: { label: '토론 데모 시작', outcome: '세 AI가 서로 다른 관점으로 주장과 반론을 주고받습니다.' },
  direct: { label: '기억 데모 시작', outcome: '기억 탭에서 오전 집중 시간을 승인하고 다시 시작해 두 시간표를 비교하세요.' },
};

function participantsFor(mode: DemoMode): AgentKey[] {
  if (mode === 'direct') return ['gpt'];
  return [...AGENT_KEYS];
}

/* ---------- Agent marks: brand colour + a distinct geometric glyph (32-unit grid) ---------- */
function Glyph({ agent }: { agent: AgentKey }) {
  if (agent === 'gpt') {
    return (
      <g fill="none" stroke="#fff" strokeWidth="2.2" strokeLinejoin="round">
        <path d="M16 7.5 23.4 11.75v8.5L16 24.5l-7.4-4.25v-8.5Z" />
        <circle cx="16" cy="16" r="2.4" fill="#fff" stroke="none" />
      </g>
    );
  }
  if (agent === 'claude') {
    return (
      <g stroke="#fff" strokeWidth="2.3" strokeLinecap="round">
        {[0, 45, 90, 135, 180, 225, 270, 315].map((deg) => (
          <line key={deg} x1="16" y1="12.6" x2="16" y2="7.4" transform={`rotate(${deg} 16 16)`} />
        ))}
      </g>
    );
  }
  return <path d="M16 6.5Q17.3 14.7 25.5 16Q17.3 17.3 16 25.5Q14.7 17.3 6.5 16Q14.7 14.7 16 6.5Z" fill="#fff" />;
}

function AgentMark({ agent, size = 28 }: { agent: AgentKey; size?: number }) {
  return (
    <svg viewBox="0 0 32 32" width={size} height={size} className="dm-node-mark" aria-hidden="true">
      <rect width="32" height="32" rx="10" fill={AGENT_META[agent].color} />
      <Glyph agent={agent} />
    </svg>
  );
}

/** Mark placed inside another SVG, centred on (x, y). */
function MarkAt({ agent, x, y, size }: { agent: AgentKey; x: number; y: number; size: number }) {
  return (
    <g transform={`translate(${x - size / 2} ${y - size / 2}) scale(${size / 32})`}>
      <rect width="32" height="32" rx="10" fill={AGENT_META[agent].color} />
      <Glyph agent={agent} />
    </g>
  );
}

/* ---------- Illustrations (decorative; the text carries the meaning) ---------- */
const NODES: Array<{ agent: AgentKey; x: number; y: number; role: string; lead?: boolean }> = [
  { agent: 'gpt', x: 17, y: 50, role: '지휘', lead: true },
  { agent: 'claude', x: 52, y: 24, role: '구현 초안' },
  { agent: 'gemini', x: 52, y: 76, role: 'UX 검토' },
];

function DelegationFlow() {
  return (
    <div className="dm-stage" aria-hidden="true">
      <svg className="dm-flow" viewBox="0 0 100 100" preserveAspectRatio="none">
        <path className="dm-edge" d="M17 50C33 50 36 24 52 24" />
        <path className="dm-edge" d="M17 50C33 50 36 76 52 76" />
        <path className="dm-edge dm-edge-back" d="M52 24C68 24 68 50 84 50" />
        <path className="dm-edge dm-edge-back" d="M52 76C68 76 68 50 84 50" />
      </svg>
      {NODES.map((n) => (
        <div key={n.agent} className={`dm-node ${n.lead ? 'dm-node-lead' : ''}`} style={{ left: `${n.x}%`, top: `${n.y}%` }}>
          <AgentMark agent={n.agent} size={n.lead ? 34 : 30} />
          <span className="dm-node-text">
            <span className="dm-node-name">{AGENT_META[n.agent].name}</span>
            <span className="dm-node-role">{n.role}</span>
          </span>
        </div>
      ))}
      <div className="dm-node" style={{ left: '84%', top: '50%' }}>
        <span className="dm-gate"><ShieldCheck className="h-4 w-4" strokeWidth={2.2} /></span>
        <span className="dm-node-text">
          <span className="dm-node-name">통합 보고</span>
          <span className="dm-node-role">결정 후 요약</span>
        </span>
      </div>
    </div>
  );
}

function DebateArt() {
  const rows: Array<{ agent: AgentKey; y: number; right: boolean; w: number }> = [
    { agent: 'gpt', y: 22, right: false, w: 96 },
    { agent: 'claude', y: 50, right: true, w: 84 },
    { agent: 'gemini', y: 78, right: false, w: 70 },
  ];
  return (
    <div className="dm-tile-art dm-art-debate" aria-hidden="true">
      <svg viewBox="0 0 220 100" preserveAspectRatio="xMidYMid meet">
        {rows.map(({ agent, y, right, w }) => {
          const markX = right ? 186 : 34;
          const bx = right ? markX - 16 - w : markX + 16;
          return (
            <g key={agent}>
              <rect className={right ? 'dm-p-accent-soft' : 'dm-p-card dm-shadow'} x={bx} y={y - 10} width={w} height={20} rx={10} />
              <rect className="dm-p-ink" x={bx + 10} y={y - 2} width={w * 0.55} height={4} rx={2} />
              <rect className="dm-p-ink-soft" x={bx + 14 + w * 0.55} y={y - 2} width={w * 0.2} height={4} rx={2} />
              <MarkAt agent={agent} x={markX} y={y} size={20} />
            </g>
          );
        })}
      </svg>
    </div>
  );
}

function MemoryArt() {
  return (
    <div className="dm-tile-art dm-art-memory" aria-hidden="true">
      <svg viewBox="0 0 220 100" preserveAspectRatio="xMidYMid meet">
        {/* remembered preference */}
        <rect className="dm-p-card dm-shadow" x="22" y="28" width="66" height="44" rx="11" />
        <path className="dm-p-accent" d="M33 38h10v14l-5-3.5-5 3.5Z" />
        <rect className="dm-p-ink" x="49" y="40" width="30" height="4" rx="2" />
        <rect className="dm-p-ink-soft" x="33" y="58" width="44" height="4" rx="2" />
        <path className="dm-s-accent" d="M90 50C104 50 106 43 120 43" strokeWidth="1.5" strokeLinecap="round" />
        {/* schedule */}
        {[14, 34, 52, 70, 88].map((y) => <line key={y} className="dm-s-line" x1="124" x2="200" y1={y} y2={y} strokeWidth="1" />)}
        <rect className="dm-p-ink-soft" x="128" y="16" width="68" height="16" rx="5" />
        <rect className="dm-p-accent" x="128" y="36" width="68" height="14" rx="5" />
        <rect className="dm-p-onaccent" x="134" y="41.5" width="28" height="3" rx="1.5" />
        <rect className="dm-s-ghost" x="128.5" y="54.5" width="67" height="13" rx="5" />
        <rect className="dm-p-ink-soft" x="128" y="72" width="44" height="14" rx="5" />
      </svg>
    </div>
  );
}

/** Small glyphs for the compact strip (and the guide). */
export function MiniGlyph({ mode }: { mode: DemoMode }) {
  if (mode === 'orchestrate') {
    return (
      <svg viewBox="0 0 56 24" className="dm-chip-glyph" aria-hidden="true">
        <path className="dm-s-accent" d="M10 12C20 12 22 5 32 5M10 12C20 12 22 19 32 19" strokeWidth="1.4" />
        <MarkAt agent="gpt" x={10} y={12} size={17} />
        <MarkAt agent="claude" x={37} y={5.5} size={11} />
        <MarkAt agent="gemini" x={37} y={18.5} size={11} />
      </svg>
    );
  }
  if (mode === 'debate') {
    return (
      <svg viewBox="0 0 56 24" className="dm-chip-glyph" aria-hidden="true">
        <MarkAt agent="gpt" x={10} y={12} size={17} />
        <MarkAt agent="claude" x={24} y={12} size={17} />
        <MarkAt agent="gemini" x={38} y={12} size={17} />
      </svg>
    );
  }
  return (
    <svg viewBox="0 0 56 24" className="dm-chip-glyph" aria-hidden="true">
      <MarkAt agent="gpt" x={10} y={12} size={17} />
      <path className="dm-p-accent" d="M24 4.5h9v15l-4.5-3.4-4.5 3.4Z" />
    </svg>
  );
}

/** Demo-only onboarding: starts a simulated room from a scripted scenario. */
export function DemoOnboarding({ compact = false }: { compact?: boolean }) {
  const { busy, start } = useDemoStart();
  const uid = useId();
  const list = demoScenarios();

  const titleId = `${uid}-title`;
  const cta = (scenario: DemoScenario, className: string, arrow = true) => {
    const loading = busy === scenario.id;
    return (
      <button type="button" className={`dm-stretch ${className}`} aria-describedby={`${uid}-d-${scenario.id}`}
        aria-busy={loading} disabled={busy !== null} onClick={() => void start(scenario)}>
        {META[scenario.mode].label}
        {loading ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> : arrow && <ArrowRight className="h-4 w-4" aria-hidden="true" />}
      </button>
    );
  };

  if (compact) {
    return (
      <section aria-labelledby={titleId} className="dm-ws mb-6" data-busy={busy ? '' : undefined}>
        <h2 id={titleId} className="dm-compact-title">새 협업 시작</h2>
        <ul className="dm-strip">
          {list.map((s, i) => (
            <li key={s.id} className={`dm-card dm-chip ${i === 0 ? 'dm-chip-lead' : ''}`} data-busy={busy === s.id ? '' : undefined}>
              <MiniGlyph mode={s.mode} />
              <span id={`${uid}-d-${s.id}`} className="sr-only">{s.title}. {META[s.mode].outcome}</span>
              {cta(s, 'dm-chip-label inline-flex items-center gap-1', false)}
            </li>
          ))}
        </ul>
      </section>
    );
  }

  const [feature, ...rest] = list;
  return (
    <section aria-labelledby={titleId} className="dm-ws" data-busy={busy ? '' : undefined}>
      <h2 id={titleId} className="dm-title">어떤 협업을 시작할까요?</h2>
      <p className="dm-sub">세 AI가 역할을 나누는 과정에 직접 참여해 보세요.</p>

      <div className="dm-grid">
        {feature && (
          <article className="dm-card dm-feature" aria-labelledby={`${uid}-t-${feature.id}`} data-busy={busy === feature.id ? '' : undefined}>
            <DelegationFlow />
            <div className="dm-feature-body">
              <h3 id={`${uid}-t-${feature.id}`} className="dm-feature-title">{feature.title}</h3>
              <p id={`${uid}-d-${feature.id}`} className="dm-feature-text">{META[feature.mode].outcome}</p>
              {cta(feature, 'btn btn-primary dm-feature-cta')}
            </div>
          </article>
        )}
        {rest.map((s) => (
          <article key={s.id} className="dm-card dm-tile" aria-labelledby={`${uid}-t-${s.id}`} data-busy={busy === s.id ? '' : undefined}>
            {s.mode === 'debate' ? <DebateArt /> : <MemoryArt />}
            <div className="dm-tile-body">
              <h3 id={`${uid}-t-${s.id}`} className="dm-tile-title">{s.title}</h3>
              <p id={`${uid}-d-${s.id}`} className="dm-tile-text">{META[s.mode].outcome}</p>
              {cta(s, 'dm-link-cta')}
            </div>
          </article>
        ))}
      </div>

      <p className="dm-note">로그인 없이 바로 시작합니다. 답변은 미리 준비된 예시입니다.</p>
    </section>
  );
}
