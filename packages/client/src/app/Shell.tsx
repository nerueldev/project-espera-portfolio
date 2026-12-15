import React, { useMemo, useState } from 'react';
import { Brain, Hammer, MessagesSquare, Plus, Search, Settings, X } from 'lucide-react';
import { Logo } from '../components/Common/Logo.js';
import { href, type Route } from './router.js';
import { MODE_META, roomTime, useRooms } from './rooms.js';
import { useStatus } from './status.js';
import { AvatarStack, StatusPill } from './ui.js';
import { DemoBar, IS_DEMO } from '../demo/DemoBar.js';
import { DemoOnboarding } from '../demo/DemoOnboarding.js';

type Tab = 'rooms' | 'work' | 'memory' | 'settings';

export function tabOf(route: Route): Tab {
  if (route.name === 'work') return 'work';
  if (route.name === 'memory') return 'memory';
  if (route.name === 'settings') return 'settings';
  return 'rooms';
}

/** Top-level screens show the tab bar on phones; drill-down screens take the full height. */
export function isTopLevel(route: Route): boolean {
  return route.name === 'rooms' || route.name === 'memory' || (route.name === 'work' && !route.id) || (route.name === 'settings' && !route.section);
}

const TABS: Array<{ tab: Tab; label: string; icon: typeof MessagesSquare; to: Route }> = [
  { tab: 'rooms', label: '대화', icon: MessagesSquare, to: { name: 'rooms' } },
  { tab: 'work', label: '작업', icon: Hammer, to: { name: 'work', id: null } },
  { tab: 'memory', label: '기억', icon: Brain, to: { name: 'memory' } },
  { tab: 'settings', label: '설정', icon: Settings, to: { name: 'settings', section: null, item: null } },
];

export function Shell({ route, pendingMemories, waitingWork, children }: { route: Route; pendingMemories: number; waitingWork: number; children: React.ReactNode }) {
  const tab = tabOf(route);
  const badges: Partial<Record<Tab, number>> = { memory: pendingMemories, work: waitingWork };
  const { issues } = useStatus();
  const errors = issues.filter((i) => i.level === 'error').length;
  return (
    <div className="flex h-[100dvh] overflow-hidden bg-bg text-fg">
      {/* Desktop sidebar */}
      <aside className="hidden w-[280px] shrink-0 flex-col border-r border-line/60 bg-sidebar md:flex">
        <div className="flex h-16 items-center gap-2.5 pl-5 pr-3">
          <Logo className="h-[22px] w-[22px] text-accent" />
          <span className="text-[16px] font-semibold tracking-[-0.02em]">Espera</span>
          <span className="flex-1" />
          <a href={href({ name: 'new' })} className="icon-btn icon-btn-sm" aria-label="새 대화" title="새 대화"><Plus className="h-[18px] w-[18px]" /></a>
        </div>
        <nav className="space-y-0.5 px-3" aria-label="메뉴">
          {TABS.map(({ tab: t, label, icon: Icon, to }) => (
            <a key={t} href={href(to)} className={`nav-row ${tab === t ? 'nav-row-active font-medium' : ''}`} aria-current={tab === t ? 'page' : undefined}>
              <Icon className={tab === t ? 'text-accent' : undefined} />{label}
              {t === 'settings' && errors > 0 && <span className="ml-auto h-2 w-2 rounded-full bg-danger" aria-hidden="true" />}
              {t === 'settings' && errors > 0 && <span className="sr-only">, 확인할 문제 있음</span>}
              {!!badges[t] && <span className="ml-auto min-w-[20px] rounded-md bg-accent/10 px-1.5 text-center text-[11.5px] font-semibold leading-5 tabular-nums text-accent">{badges[t]}</span>}
            </a>
          ))}
        </nav>
        <div className="mx-5 mt-5 h-px bg-line/70" />
        <div className="mt-3 min-h-0 flex-1 overflow-y-auto px-3 pb-4">
          <RoomList compact activeId={route.name === 'room' ? route.id : null} />
        </div>
      </aside>

      <main className="relative flex min-w-0 flex-1 flex-col">
        {IS_DEMO && <DemoBar />}
        <div className={`flex min-h-0 flex-1 flex-col ${isTopLevel(route) ? 'pb-[calc(56px+env(safe-area-inset-bottom))] md:pb-0' : ''}`}>{children}</div>
        {/* Phone tab bar */}
        {isTopLevel(route) && (
          <nav className="glass pb-safe fixed inset-x-0 bottom-0 z-40 border-t border-line/60 md:hidden" aria-label="메뉴">
            <div className="mx-auto grid h-14 max-w-md grid-cols-4">
              {TABS.map(({ tab: t, label, icon: Icon, to }) => (
                <a key={t} href={href(to)} className={`relative flex flex-col items-center justify-center gap-1 text-[11px] font-medium transition-colors ${tab === t ? 'text-fg' : 'text-fg-3'}`} aria-current={tab === t ? 'page' : undefined}>
                  {tab === t && <span className="absolute top-0 h-[2px] w-7 rounded-b-full bg-accent" aria-hidden="true" />}
                  <Icon className={`h-[21px] w-[21px] ${tab === t ? 'text-accent' : ''}`} strokeWidth={tab === t ? 2.2 : 1.8} />{label}
                  {!!badges[t] && <span className="absolute left-1/2 top-1.5 ml-2 min-w-[16px] rounded-full bg-accent px-1 text-center text-[10px] font-bold leading-4 tabular-nums text-[rgb(var(--accent-fg))] ring-2 ring-bg">{badges[t]}</span>}
                  {t === 'settings' && errors > 0 && <span className="absolute left-1/2 top-2 ml-2.5 h-2 w-2 rounded-full bg-danger ring-2 ring-bg" aria-hidden="true" />}
                  {t === 'settings' && errors > 0 && <span className="sr-only">, 확인할 문제 있음</span>}
                </a>
              ))}
            </div>
          </nav>
        )}
      </main>
    </div>
  );
}

export function RoomList({ compact = false, activeId = null }: { compact?: boolean; activeId?: string | null }) {
  const { rooms, loaded, error } = useRooms();
  const [query, setQuery] = useState('');
  const [searching, setSearching] = useState(false);
  const shown = useMemo(() => rooms.filter((r) => !query.trim() || r.title.toLowerCase().includes(query.trim().toLowerCase())), [rooms, query]);
  return (
    <div>
      <div className="mb-2 flex items-center gap-2 px-1">
        {searching || !compact ? (
          <div className="flex h-9 flex-1 items-center gap-2 rounded-xl bg-surface px-3">
            <Search className="h-4 w-4 text-fg-3" />
            <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="대화 검색" aria-label="대화 검색" className="min-w-0 flex-1 bg-transparent text-[14px] outline-none placeholder:text-fg-3" autoFocus={compact} />
            {query && <button type="button" onClick={() => setQuery('')} aria-label="검색어 지우기"><X className="h-4 w-4 text-fg-3" /></button>}
          </div>
        ) : (
          <>
            <span className="flex-1 px-2 text-[12px] font-medium text-fg-3">최근</span>
            <button type="button" className="icon-btn icon-btn-sm" onClick={() => setSearching(true)} aria-label="대화 검색"><Search className="h-4 w-4" /></button>
          </>
        )}
      </div>
      {error && <p className="px-3 py-2 text-[13px] text-danger">{error}</p>}
      {loaded && shown.length === 0 && <p className={`px-3 text-[13px] text-fg-3 ${compact ? 'py-3' : 'py-8 text-center'}`}>{query ? '검색 결과가 없어요.' : '아직 대화가 없어요.'}</p>}
      <ul className={compact ? 'space-y-px' : 'list'}>
        {shown.map((room) => {
          const Icon = MODE_META[room.mode]?.icon;
          const active = room.id === activeId;
          return (
            <li key={room.id} className={compact ? '' : '!px-0'}>
              <a href={href({ name: 'room', id: room.id })} aria-current={active ? 'page' : undefined}
                className={`flex items-center gap-3 transition-colors ${compact ? `rounded-xl px-2.5 py-2 ${active ? 'bg-card shadow-[var(--shadow-sm)]' : 'hover:bg-[var(--hover)]'}` : 'px-4 py-3.5 hover:bg-[var(--hover)]'}`}>
                <AvatarStack agents={room.participants} size={compact ? 20 : 30} />
                <div className="min-w-0 flex-1">
                  <div className={`truncate ${compact ? `text-[13.5px] ${active ? 'font-medium text-fg' : 'text-fg-2'}` : 'text-[15px] font-medium'}`}>{room.title}</div>
                  {!compact && <div className="mt-0.5 flex items-center gap-1 text-[13px] text-fg-3">{Icon && <Icon className="h-3.5 w-3.5" aria-hidden="true" />}{MODE_META[room.mode]?.label}</div>}
                </div>
                <span className={`shrink-0 tabular-nums text-fg-3 ${compact ? 'text-[11.5px]' : 'self-start pt-0.5 text-[12px]'}`}>{roomTime(room.updatedAt)}</span>
              </a>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

/**
 * Home for the 대화 tab. Phones: large title, list, floating new button.
 * Desktop: the room list lives in the sidebar, so the main area is a start workspace.
 * The demo shows no health pill: the demo bar already states it is a local simulation.
 */
export function RoomsScreen() {
  const { issues, server, loading } = useStatus();
  const { rooms } = useRooms();
  const errors = issues.filter((i) => i.level === 'error');
  const tone = loading || !server ? 'muted' : errors.length ? 'error' : issues.length ? 'warn' : 'ok';
  const text = loading || !server ? '상태 확인 중' : errors.length ? `확인 필요 ${errors.length}건` : issues.length ? `참고 ${issues.length}건` : '서버 연결됨 · 모두 로그인';
  const returning = rooms.length > 0;
  return (
    <div className="flex-1 overflow-y-auto">
      <div className={`page !pt-[max(env(safe-area-inset-top),16px)] md:!pt-10 ${IS_DEMO ? 'md:max-w-[1040px] md:px-10' : ''}`}>
        <div className={`mb-4 flex items-center gap-3 pt-2 ${IS_DEMO ? 'md:sr-only' : 'md:mb-6'}`}>
          <h1 className="page-title flex-1">대화</h1>
          {IS_DEMO && <a href={href({ name: 'new' })} className="btn btn-secondary md:!hidden">
            <Plus aria-hidden="true" className="h-4 w-4" />새 대화
          </a>}
          {!IS_DEMO && <StatusPill tone={tone} onClick={() => { window.location.hash = href({ name: 'settings', section: 'status', item: null }); }}>{text}</StatusPill>}
        </div>
        <div className="hidden md:block">
          {IS_DEMO ? <DemoOnboarding /> : <NewRoomCallout />}
        </div>
        <div className="md:hidden">
          {IS_DEMO && <DemoOnboarding compact={returning} />}
          {(!IS_DEMO || returning) && <RoomList />}
        </div>
      </div>
      {!IS_DEMO && <a href={href({ name: 'new' })} className="fixed bottom-[calc(72px+env(safe-area-inset-bottom))] right-5 z-30 flex h-14 w-14 items-center justify-center rounded-2xl bg-accent text-[rgb(var(--accent-fg))] shadow-[var(--shadow)] md:hidden" aria-label="새 대화">
        <Plus className="h-7 w-7" />
      </a>}
    </div>
  );
}

const CALLOUT_MODES = ['direct', 'group', 'debate', 'orchestrate'] as const;

function NewRoomCallout() {
  return (
    <section aria-labelledby="new-room-callout" className="card overflow-hidden">
      <div className="px-8 pb-7 pt-8">
        <Logo className="h-8 w-8 text-accent" />
        <h2 id="new-room-callout" className="mt-6 text-[24px] font-bold tracking-[-0.025em]">세 AI와 무엇을 할까요?</h2>
        <p className="mt-2 max-w-md text-[14px] leading-6 text-fg-2">왼쪽에서 대화를 고르거나 원하는 방식으로 새로 시작하세요.</p>
        <a href={href({ name: 'new' })} className="btn btn-primary mt-6"><Plus className="h-4 w-4" aria-hidden="true" />새 대화</a>
      </div>
      <dl className="grid grid-cols-2 gap-x-8 gap-y-5 border-t border-line/70 bg-surface/40 px-8 py-6">
        {CALLOUT_MODES.map((mode) => {
          const meta = MODE_META[mode];
          const Icon = meta.icon;
          return (
            <div key={mode} className="min-w-0">
              <dt className="flex items-center gap-2 text-[14px] font-semibold"><Icon className="h-4 w-4 text-accent" aria-hidden="true" />{meta.label}</dt>
              <dd className="mt-1 text-[13px] leading-5 text-fg-2">{meta.desc}</dd>
            </div>
          );
        })}
      </dl>
    </section>
  );
}
