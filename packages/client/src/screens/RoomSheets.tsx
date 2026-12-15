import React, { useEffect, useState } from 'react';
import { Trash2 } from 'lucide-react';
import { AGENT_KEYS, MAX_ORCHESTRATION_ROUNDS, lowestEffort, type AgentKey, type ModelChoice, type Project } from '@espera/shared';
import { api } from '../services/api.js';
import { AGENT_META, agentsApi, errorText, type Room } from '../services/agents.js';
import { useStatus, useToast } from '../app/status.js';
import { AgentAvatar, Sheet, Stepper, Toggle } from '../app/ui.js';

/** Per-room model and reasoning level for each AI; empty = the AI's default from settings. */
export function ModelSheet({ room, onClose, onSaved }: { room: Room; onClose: () => void; onSaved: (room: Room) => void }) {
  const status = useStatus();
  const toast = useToast();
  const [picks, setPicks] = useState<Partial<Record<AgentKey, ModelChoice>>>(() => ({ ...(room.settings?.models ?? {}) }));
  const [saving, setSaving] = useState(false);

  async function save() {
    setSaving(true);
    try {
      const models: Partial<Record<AgentKey, ModelChoice | null>> = {};
      for (const agent of room.participants) {
        const pick = picks[agent];
        models[agent] = pick && (pick.model || pick.effort) ? { model: pick.model || null, effort: pick.effort || null } : null;
      }
      const { room: updated } = await agentsApi.updateRoom(room.id, { settings: { models } });
      onSaved(updated);
      toast('info', '이 방의 모델 설정을 저장했습니다.');
      onClose();
    } catch (e) { toast('error', errorText(e)); }
    finally { setSaving(false); }
  }

  return (
    <Sheet title="이 방의 모델" onClose={onClose} footer={
      <div className="flex gap-2">
        <button type="button" className="btn btn-ghost flex-1" onClick={() => setPicks({})}>모두 기본값</button>
        <button type="button" className="btn btn-primary flex-[2]" disabled={saving} onClick={() => void save()}>{saving ? '저장 중…' : '저장'}</button>
      </div>
    }>
      <p className="mb-4 text-[13px] leading-5 text-fg-3">이 대화방에서만 쓰는 모델과 추론 단계입니다. 비워 두면 AI 설정의 기본값을 따릅니다. 목록은 서버 CLI가 실제로 지원하는 것만 보여줍니다.</p>
      <div className="space-y-3">
        {room.participants.map((agent) => {
          const provider = status.provider(agent);
          const profile = status.profile(agent);
          const models = provider?.models ?? [];
          const pick = picks[agent] ?? {};
          const modelId = pick.model || profile?.chatModel || '';
          const efforts = (models.find((m) => m.id === modelId) ?? models.find((m) => m.isDefault) ?? models[0])?.efforts ?? [];
          const defaultModel = profile?.chatModel || models.find((m) => m.isDefault)?.label || 'CLI 기본';
          const defaultEffort = profile?.chatEffort || lowestEffort(efforts) || '가장 낮음';
          return (
            <div key={agent} className="card p-3.5">
              <div className="mb-3 flex items-center gap-2.5">
                <AgentAvatar agent={agent} size={28} />
                <span className="font-semibold">{profile?.displayName ?? AGENT_META[agent].name}</span>
                {provider?.catalogSource && <span className="ml-auto text-[11px] text-fg-3">{provider.catalogSource}</span>}
              </div>
              <div className="grid grid-cols-[1fr_auto] gap-2">
                <select className="input" aria-label={`${AGENT_META[agent].name} 모델`} value={pick.model ?? ''}
                  onChange={(e) => setPicks((p) => ({ ...p, [agent]: { model: e.target.value || null, effort: null } }))}>
                  <option value="">기본 ({defaultModel})</option>
                  {models.map((m) => <option key={m.id} value={m.id}>{m.label ?? m.id}</option>)}
                  {pick.model && !models.some((m) => m.id === pick.model) && <option value={pick.model}>{pick.model} (목록에 없음)</option>}
                </select>
                <select className="input !w-[128px]" aria-label={`${AGENT_META[agent].name} 추론 단계`} value={pick.effort ?? ''} disabled={!efforts.length && !pick.effort}
                  onChange={(e) => setPicks((p) => ({ ...p, [agent]: { model: p[agent]?.model ?? null, effort: e.target.value || null } }))}>
                  <option value="">기본 ({defaultEffort})</option>
                  {efforts.map((ef) => <option key={ef.id} value={ef.id}>{ef.label ?? ef.id}</option>)}
                </select>
              </div>
              {!models.length && <p className="hint">서버에서 모델 목록을 아직 받지 못했습니다. 설정 → 상태에서 ‘CLI 다시 확인’을 눌러 보세요.</p>}
            </div>
          );
        })}
      </div>
    </Sheet>
  );
}

export function RoomSettingsSheet({ room, onClose, onSaved, onDeleted }: { room: Room; onClose: () => void; onSaved: (room: Room) => void; onDeleted: () => void }) {
  const toast = useToast();
  const [title, setTitle] = useState(room.title);
  const [participants, setParticipants] = useState<AgentKey[]>(room.participants);
  const [conductor, setConductor] = useState<AgentKey | undefined>(room.settings?.conductor);
  const [maxRounds, setMaxRounds] = useState(room.settings?.maxRounds ?? 3);
  const [allowWork, setAllowWork] = useState(room.settings?.allowWork ?? true);
  const [projectId, setProjectId] = useState(room.projectId ?? '');
  const [projects, setProjects] = useState<Project[]>([]);
  const [saving, setSaving] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  useEffect(() => { api.getProjects().then(setProjects).catch(() => undefined); }, []);

  const min = room.mode === 'direct' ? 1 : room.mode === 'group' ? 1 : 2;
  function toggle(agent: AgentKey) {
    if (room.mode === 'direct') return;
    if (agent === conductor) return;
    setParticipants((list) => (list.includes(agent) ? (list.length > min ? list.filter((a) => a !== agent) : list) : AGENT_KEYS.filter((a) => [...list, agent].includes(a))));
  }

  async function save() {
    setSaving(true);
    try {
      let updated = room;
      if (room.mode === 'orchestrate' && conductor && !participants.includes(conductor)) throw new Error('지휘자는 참여자여야 합니다.');
      ({ room: updated } = await agentsApi.updateRoom(room.id, {
        title: title.trim() || room.title,
        ...(room.mode !== 'direct' && participants.join() !== room.participants.join() ? { participants } : {}),
        ...(room.mode === 'orchestrate' ? { settings: { conductor, maxRounds, allowWork } } : {}),
        ...((projectId || null) !== room.projectId ? { projectId: projectId || null } : {}),
      }));
      onSaved(updated);
      onClose();
    } catch (e) { toast('error', errorText(e)); }
    finally { setSaving(false); }
  }

  async function remove() {
    try { await agentsApi.deleteRoom(room.id); onDeleted(); }
    catch (e) { toast('error', errorText(e)); }
  }

  return (
    <Sheet title="대화 설정" onClose={onClose} footer={<button type="button" className="btn btn-primary btn-block" disabled={saving} onClick={() => void save()}>{saving ? '저장 중…' : '저장'}</button>}>
      <p className="section-label !mt-1">제목</p>
      <input className="input" value={title} maxLength={200} onChange={(e) => setTitle(e.target.value)} aria-label="제목" />

      {room.mode !== 'direct' && (
        <>
          <p className="section-label">참여 AI</p>
          <div className="flex flex-wrap gap-2">
            {AGENT_KEYS.map((agent) => (
              <button key={agent} type="button" className="chip !h-9" aria-pressed={participants.includes(agent)} onClick={() => toggle(agent)} disabled={agent === conductor}>
                <AgentAvatar agent={agent} size={22} />{AGENT_META[agent].name}{agent === conductor ? ' (지휘자)' : ''}
              </button>
            ))}
          </div>
        </>
      )}

      {room.mode === 'orchestrate' && (
        <>
          <p className="section-label">지휘</p>
          <div className="group">
            <div className="row">
              <span className="flex-1">지휘자</span>
              <select className="input !w-auto !py-1.5" value={conductor} onChange={(e) => setConductor(e.target.value as AgentKey)} aria-label="지휘자">
                {participants.map((a) => <option key={a} value={a}>{AGENT_META[a].name}</option>)}
              </select>
            </div>
            <div className="row"><span className="flex-1">위임 라운드</span><Stepper value={maxRounds} min={1} max={MAX_ORCHESTRATION_ROUNDS} onChange={setMaxRounds} label="위임 라운드" /></div>
            <div className="row"><span className="flex-1">실제 작업 위임 (승인 필요)</span><Toggle checked={allowWork} onChange={setAllowWork} label="실제 작업 위임" /></div>
          </div>
        </>
      )}

      <p className="section-label">프로젝트</p>
      <select className="input" value={projectId} onChange={(e) => setProjectId(e.target.value)} aria-label="프로젝트">
        <option value="">연결 안 함</option>
        {projects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
      </select>
      <p className="hint">연결하면 프로젝트 설명과 그 프로젝트의 기억이 이 방의 AI들에게 전달됩니다.</p>

      <div className="mt-8">
        {confirmDelete ? (
          <div className="card p-3.5">
            <p className="text-[14px]">이 대화와 메시지를 모두 지울까요? 되돌릴 수 없습니다.</p>
            <div className="mt-3 flex gap-2">
              <button type="button" className="btn btn-ghost flex-1" onClick={() => setConfirmDelete(false)}>취소</button>
              <button type="button" className="btn btn-danger flex-1" onClick={() => void remove()}>삭제</button>
            </div>
          </div>
        ) : (
          <button type="button" className="btn btn-ghost w-full !text-danger" onClick={() => setConfirmDelete(true)}><Trash2 className="h-4 w-4" />대화 삭제</button>
        )}
      </div>
    </Sheet>
  );
}
