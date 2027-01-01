import { readPreference, writePreference } from '../services/preferences.js';
import React, { useEffect, useMemo, useState } from 'react';
import { ArrowUp, Crown } from 'lucide-react';
import { AGENT_KEYS, MAX_ORCHESTRATION_ROUNDS, type AgentKey, type Project, type RoomMode } from '@espera/shared';
import { api } from '../services/api.js';
import { AGENT_META, agentsApi, errorText } from '../services/agents.js';
import { drafts } from '../services/drafts.js';
import { navigate } from '../app/router.js';
import { MODE_META, useRooms } from '../app/rooms.js';
import { useStatus, useToast } from '../app/status.js';
import { AgentAvatar, SigninDot, Stepper, Toggle, TopBar } from '../app/ui.js';

const MODES: RoomMode[] = ['direct', 'group', 'debate', 'orchestrate'];
const LAST_KEY = import.meta.env.MODE === 'demo' ? 'espera_demo_new_room' : 'espera_new_room';

export function NewRoomScreen() {
  const status = useStatus();
  const toast = useToast();
  const { upsert } = useRooms();
  const saved = useMemo(() => {
    try {
      const data = JSON.parse(readPreference(LAST_KEY) || 'null');
      if (MODES.includes(data?.mode) && Array.isArray(data.picked) && data.picked.length &&
        data.picked.every((key: AgentKey) => AGENT_KEYS.includes(key)) && AGENT_KEYS.includes(data.conductor) &&
        Number.isInteger(data.maxRounds) && data.maxRounds > 0 && data.maxRounds <= MAX_ORCHESTRATION_ROUNDS &&
        typeof data.allowWork === 'boolean') return data;
    } catch { /* Ignore damaged preferences. */ }
    return {};
  }, []);
  const [mode, setMode] = useState<RoomMode>(saved.mode ?? 'direct');
  const [picked, setPicked] = useState<AgentKey[]>(saved.picked ?? ['claude']);
  const [conductor, setConductor] = useState<AgentKey>(saved.conductor ?? 'claude');
  const [maxRounds, setMaxRounds] = useState<number>(saved.maxRounds ?? 3);
  const [allowWork, setAllowWork] = useState<boolean>(saved.allowWork ?? true);
  const [projects, setProjects] = useState<Project[]>([]);
  const [projectId, setProjectId] = useState<string>('');
  const [title, setTitle] = useState('');
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => { api.getProjects().then(setProjects).catch(() => undefined); }, []);

  // Keep the selection valid for the mode.
  useEffect(() => {
    if (mode === 'direct' && picked.length !== 1) setPicked([picked[0] ?? 'claude']);
    if ((mode === 'debate' || mode === 'orchestrate') && picked.length < 2) setPicked([...new Set([...picked, ...AGENT_KEYS])].slice(0, mode === 'orchestrate' ? 3 : 2) as AgentKey[]);
  }, [mode]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { if (mode === 'orchestrate' && !picked.includes(conductor)) setConductor(picked[0]); }, [picked, mode, conductor]);

  function toggle(agent: AgentKey) {
    if (mode === 'direct') { setPicked([agent]); return; }
    setPicked((list) => (list.includes(agent) ? (list.length > 1 ? list.filter((a) => a !== agent) : list) : [...list, agent]));
  }

  const minimum = mode === 'debate' || mode === 'orchestrate' ? 2 : 1;
  const valid = picked.length >= minimum;
  const unavailable = picked.filter((a) => ['signed_out', 'not_installed'].includes(status.chatSignin(a)));

  async function start() {
    if (!valid || busy) return;
    setBusy(true);
    try {
      writePreference(LAST_KEY, JSON.stringify({ mode, picked, conductor, maxRounds, allowWork }));
      const ordered = AGENT_KEYS.filter((a) => picked.includes(a));
      const { room } = await agentsApi.createRoom({
        mode, participants: ordered, title: title.trim() || undefined, projectId: projectId || null,
        settings: mode === 'orchestrate' ? { conductor, maxRounds, allowWork } : undefined,
      });
      upsert(room);
      if (message.trim()) {
        try { await agentsApi.sendTurn(room.id, { content: message.trim() }); }
        catch (e) { drafts.set(room.id, message.trim()); toast('error', errorText(e)); } // the room opens with the text still in its composer
      }
      navigate({ name: 'room', id: room.id }, true);
    } catch (e) {
      toast('error', errorText(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <TopBar title="새 대화" onBack={() => navigate({ name: 'rooms' })} />
      <div className="flex-1 overflow-y-auto">
        <div className="page !pt-4">
          <p className="section-label !mt-0">모드</p>
          <div className="grid grid-cols-2 gap-2.5">
            {MODES.map((m) => {
              const meta = MODE_META[m];
              const Icon = meta.icon;
              const active = m === mode;
              return (
                <button key={m} type="button" onClick={() => setMode(m)} aria-pressed={active}
                  className={`card flex flex-col items-start gap-1.5 p-3.5 text-left transition ${active ? '!shadow-none ring-2 ring-accent' : 'hover:bg-[var(--hover)]'}`}>
                  <Icon className={`h-5 w-5 ${active ? 'text-accent' : 'text-fg-2'}`} />
                  <span className="text-[15px] font-semibold">{meta.label}</span>
                  <span className="text-[12px] leading-[1.45] text-fg-3">{meta.desc}</span>
                </button>
              );
            })}
          </div>

          <p className="section-label">{mode === 'direct' ? '대화할 AI' : `참여 AI (${minimum}명 이상)`}</p>
          <div className="group">
            {AGENT_KEYS.map((agent) => {
              const profile = status.profile(agent);
              const on = picked.includes(agent);
              const signin = status.chatSignin(agent);
              return (
                <button key={agent} type="button" className="row" onClick={() => toggle(agent)} aria-pressed={on}>
                  <AgentAvatar agent={agent} size={32} />
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2 font-medium">{profile?.displayName ?? AGENT_META[agent].name}
                      {mode === 'orchestrate' && on && conductor === agent && <span className="tag !bg-accent/15 !text-accent"><Crown className="h-3 w-3" />지휘자</span>}
                    </div>
                    <div className="row-sub flex items-center gap-2"><SigninDot state={signin} withLabel />{profile?.chatModel ? `· ${profile.chatModel}` : ''}</div>
                  </div>
                  <span className={`flex h-6 w-6 items-center justify-center rounded-full border-2 ${on ? 'border-accent bg-accent text-[rgb(var(--accent-fg))]' : 'border-line'}`}>
                    {on && <svg viewBox="0 0 16 16" className="h-3.5 w-3.5"><path d="M3.5 8.5l3 3 6-7" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" /></svg>}
                  </span>
                </button>
              );
            })}
          </div>
          {unavailable.length > 0 && (
            <p className="hint px-1">{unavailable.map((a) => AGENT_META[a].name).join(', ')}은(는) 지금 서버에서 로그인되어 있지 않아 답하지 못합니다. 설정 → 상태에서 확인하세요.</p>
          )}

          {mode === 'orchestrate' && (
            <>
              <p className="section-label">지휘 설정</p>
              <div className="group">
                <div className="row">
                  <span className="flex-1">지휘자</span>
                  <select className="input !w-auto !py-1.5" value={conductor} onChange={(e) => setConductor(e.target.value as AgentKey)} aria-label="지휘자">
                    {AGENT_KEYS.filter((a) => picked.includes(a)).map((a) => <option key={a} value={a}>{AGENT_META[a].name}</option>)}
                  </select>
                </div>
                <div className="row">
                  <div className="flex-1">
                    <div>위임 라운드</div>
                    <div className="row-sub">맡기고 검토하는 횟수. 다 쓰면 지휘자가 최종 보고합니다.</div>
                  </div>
                  <Stepper value={maxRounds} min={1} max={MAX_ORCHESTRATION_ROUNDS} onChange={setMaxRounds} label="위임 라운드" />
                </div>
                <div className="row">
                  <div className="flex-1">
                    <div>실제 작업 위임</div>
                    <div className="row-sub">코드 수정·명령 실행을 작업 모드(Paseo)로 맡깁니다. 위험한 동작은 승인을 기다립니다.</div>
                  </div>
                  <Toggle checked={allowWork} onChange={setAllowWork} label="실제 작업 위임" />
                </div>
              </div>
            </>
          )}

          <p className="section-label">추가 옵션</p>
          <div className="group">
            <div className="row">
              <span className="w-16 shrink-0 text-fg-2">제목</span>
              <input className="min-w-0 flex-1 bg-transparent text-right outline-none placeholder:text-fg-3" value={title} maxLength={200} onChange={(e) => setTitle(e.target.value)} placeholder="자동" aria-label="제목" />
            </div>
            <div className="row">
              <span className="w-16 shrink-0 text-fg-2">프로젝트</span>
              <select className="min-w-0 flex-1 appearance-none bg-transparent text-right outline-none" value={projectId} onChange={(e) => setProjectId(e.target.value)} aria-label="프로젝트">
                <option value="">없음</option>
                {projects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
              </select>
            </div>
          </div>

          <p className="section-label">첫 메시지 (선택)</p>
          <div className="card flex items-end gap-2 p-2 pl-4">
            <textarea value={message} onChange={(e) => setMessage(e.target.value)} rows={2} placeholder={mode === 'orchestrate' ? '지휘자에게 맡길 일을 적어 주세요' : mode === 'debate' ? '토론 주제' : '무엇이든 물어보세요'}
              className="max-h-40 min-h-[48px] flex-1 resize-none bg-transparent py-2 text-[15px] leading-6 outline-none placeholder:text-fg-3" aria-label="첫 메시지" />
          </div>
        </div>
      </div>
      <div className="pb-safe shrink-0 border-t border-line/60 bg-bg/90 px-4 py-3 backdrop-blur">
        <div className="mx-auto max-w-2xl">
          <button type="button" className="btn btn-primary btn-block" disabled={!valid || busy} onClick={() => void start()}>
            {busy ? '만드는 중…' : message.trim() ? <><ArrowUp className="h-5 w-5" />시작하고 보내기</> : '대화 시작'}
          </button>
        </div>
      </div>
    </div>
  );
}
