import React, { useEffect, useMemo, useState } from 'react';
import { History } from 'lucide-react';
import { lowestEffort, type AgentKey, type AgentProfile, type ProviderStatus } from '@espera/shared';
import { AGENT_META, agentsApi, errorText, formatAgo } from '../services/agents.js';
import { navigate } from '../app/router.js';
import { CLI_LABEL, useStatus, useToast } from '../app/status.js';
import { AgentAvatar, CopyCommand, Field, SigninDot, Toggle, TopBar } from '../app/ui.js';

function toForm(agent: AgentProfile) {
  return {
    displayName: agent.displayName,
    instructions: agent.instructions,
    toneAndManner: agent.toneAndManner,
    principles: agent.principles.join('\n'),
    chatModel: agent.chatModel ?? '',
    chatEffort: agent.chatEffort ?? '',
    workModel: agent.workModel ?? '',
    workEffort: agent.workEffort ?? '',
    dailyCallLimit: agent.dailyCallLimit,
    enabled: agent.enabled,
  };
}

export function AgentEditor({ agentKey }: { agentKey: AgentKey }) {
  const status = useStatus();
  const toast = useToast();
  const agent = status.profile(agentKey);
  const provider = status.provider(agentKey);
  const usage = status.usage.find((u) => u.agentKey === agentKey) ?? null;
  const [form, setForm] = useState(() => (agent ? toForm(agent) : null));
  const [saving, setSaving] = useState(false);
  const [revisions, setRevisions] = useState<Array<{ version: number; changeReason: string; createdAt: string }> | null>(null);
  // The status poll hands over a new object every 30 seconds. Only another agent or
  // a saved change (new version) may replace what is being typed.
  useEffect(() => { if (agent) setForm(toForm(agent)); }, [agentKey, agent?.version]); // eslint-disable-line react-hooks/exhaustive-deps

  const models = provider?.models ?? [];
  const effortsFor = (id: string) => (models.find((m) => m.id === id) ?? models.find((m) => m.isDefault) ?? models[0])?.efforts ?? [];
  const chatEfforts = useMemo(() => effortsFor(form?.chatModel ?? ''), [form?.chatModel, models]); // eslint-disable-line react-hooks/exhaustive-deps
  const workEfforts = useMemo(() => effortsFor(form?.workModel ?? ''), [form?.workModel, models]); // eslint-disable-line react-hooks/exhaustive-deps
  const back = () => navigate({ name: 'settings', section: null, item: null });

  if (!agent || !form) {
    return <div className="flex flex-1 flex-col"><TopBar title={AGENT_META[agentKey].name} onBack={back} /><p className="empty">{status.loading ? '불러오는 중…' : (status.error ?? 'AI 정보를 불러오지 못했습니다.')}</p></div>;
  }
  const dirty = JSON.stringify(form) !== JSON.stringify(toForm(agent));

  async function save() {
    if (!form || !agent) return;
    setSaving(true);
    try {
      const { agent: updated } = await agentsApi.update(agentKey, {
        displayName: form.displayName.trim() || AGENT_META[agentKey].name,
        instructions: form.instructions,
        toneAndManner: form.toneAndManner,
        principles: form.principles.split('\n').map((p) => p.trim()).filter(Boolean).slice(0, 20),
        chatModel: form.chatModel || null,
        chatEffort: form.chatEffort || null,
        workModel: form.workModel || null,
        workEffort: form.workEffort || null,
        dailyCallLimit: form.dailyCallLimit,
        enabled: form.enabled,
        changeReason: 'Edited in settings',
      });
      status.setAgent(updated);
      toast('info', `${updated.displayName} 설정을 저장했습니다.`);
    } catch (e) { toast('error', errorText(e)); }
    finally { setSaving(false); }
  }

  async function showRevisions() {
    try { setRevisions((await agentsApi.revisions(agentKey)).revisions); } catch (e) { toast('error', errorText(e)); }
  }
  async function restore(version: number) {
    try { const { agent: restored } = await agentsApi.restore(agentKey, version); status.setAgent(restored); setRevisions(null); toast('info', `v${version}로 되돌렸습니다.`); }
    catch (e) { toast('error', errorText(e)); }
  }

  const chatSignin = status.chatSignin(agentKey);
  const workSignin = status.workSignin(agentKey);
  const cli = agent.provider === 'antigravity' ? 'agy' : agent.provider;

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <TopBar title={agent.displayName} subtitle={`${CLI_LABEL[agent.provider]}${provider?.version ? ` · ${provider.version}` : ''}`} onBack={back}
        actions={<button type="button" className="btn btn-primary btn-sm mr-1" disabled={!dirty || saving} onClick={() => void save()}>{saving ? '저장 중…' : '저장'}</button>} />
      <div className="flex-1 overflow-y-auto">
        <div className="page">
          <div className="card flex items-center gap-3 p-4">
            <AgentAvatar agent={agentKey} size={44} />
            <div className="min-w-0 flex-1">
              <div className="text-[17px] font-semibold">{agent.displayName} <span className="text-[12px] font-normal text-fg-3">v{agent.version}</span></div>
              <div className="mt-1 flex flex-wrap gap-x-4 gap-y-1 text-[13px] text-fg-2">
                <span className="inline-flex items-center gap-1.5">대화 <SigninDot state={chatSignin} withLabel /></span>
                <span className="inline-flex items-center gap-1.5">작업 <SigninDot state={workSignin} withLabel /></span>
              </div>
            </div>
            <Toggle checked={form.enabled} onChange={(v) => setForm({ ...form, enabled: v })} label="사용" />
          </div>
          {(chatSignin === 'signed_out' || workSignin === 'signed_out' || chatSignin === 'not_installed') && (
            <div className="mt-3 space-y-1.5">
              {chatSignin === 'not_installed' && <CopyCommand command="sudo espera-update" small />}
              {chatSignin === 'signed_out' && <CopyCommand command={cli === 'claude' ? 'sudo espera-login claude' : `sudo espera-login ${cli} chat`} small />}
              {workSignin === 'signed_out' && <CopyCommand command={cli === 'claude' ? 'sudo espera-login claude' : `sudo espera-login ${cli} work`} small />}
            </div>
          )}
          {usage && <p className="mt-3 px-1 text-[12px] text-fg-3">최근 24시간 {usage.calls24h}회 (오류 {usage.errors24h}) · 7일 {usage.calls7d}회 · 평균 {usage.avgMs ? `${(usage.avgMs / 1000).toFixed(1)}초` : '—'} · 마지막 {formatAgo(usage.lastAt)}</p>}

          <p className="section-label">대화 모드 기본값</p>
          <div className="card grid gap-3 p-4 sm:grid-cols-2">
            <ModelSelect label="모델" models={models} value={form.chatModel} onChange={(v) => setForm({ ...form, chatModel: v, chatEffort: '' })} />
            <EffortSelect label="추론 단계" efforts={chatEfforts} value={form.chatEffort} autoLabel={`자동 (가장 낮음${lowestEffort(chatEfforts) ? `: ${lowestEffort(chatEfforts)}` : ''})`} onChange={(v) => setForm({ ...form, chatEffort: v })} />
            <Field label="하루 호출 한도" hint="넘으면 이 AI는 답하지 않습니다. 유료 API로 넘어가지 않습니다.">
              <input type="number" min={0} max={10000} className="input" value={form.dailyCallLimit} onChange={(e) => setForm({ ...form, dailyCallLimit: Math.max(0, Number(e.target.value) || 0) })} />
            </Field>
            <Field label="표시 이름"><input className="input" maxLength={60} value={form.displayName} onChange={(e) => setForm({ ...form, displayName: e.target.value })} /></Field>
          </div>
          <p className="hint px-1">대화방마다 상단 <b>모델</b> 버튼으로 따로 바꿀 수 있습니다.{provider?.catalogSource ? ` 목록 출처: ${provider.catalogSource}` : ''}</p>

          <p className="section-label">작업 모드 기본값</p>
          <div className="card grid gap-3 p-4 sm:grid-cols-2">
            <ModelSelect label="모델" models={models} value={form.workModel} onChange={(v) => setForm({ ...form, workModel: v, workEffort: '' })} />
            <EffortSelect label="추론 단계" efforts={workEfforts} value={form.workEffort} autoLabel="CLI 기본값" onChange={(v) => setForm({ ...form, workEffort: v })} />
          </div>

          <p className="section-label">페르소나</p>
          <div className="card space-y-3 p-4">
            <Field label="역할과 지침"><textarea className="input min-h-[120px]" maxLength={8000} value={form.instructions} onChange={(e) => setForm({ ...form, instructions: e.target.value })} /></Field>
            <Field label="말투"><textarea className="input min-h-[64px]" maxLength={2000} value={form.toneAndManner} onChange={(e) => setForm({ ...form, toneAndManner: e.target.value })} /></Field>
            <Field label="원칙 (한 줄에 하나)"><textarea className="input min-h-[100px]" value={form.principles} onChange={(e) => setForm({ ...form, principles: e.target.value })} /></Field>
          </div>

          <div className="mt-4 flex items-center gap-2">
            {dirty && <button type="button" className="btn btn-ghost btn-sm" onClick={() => setForm(toForm(agent))}>변경 취소</button>}
            <button type="button" className="btn btn-ghost btn-sm ml-auto" onClick={() => void showRevisions()}><History className="h-4 w-4" />변경 기록</button>
          </div>
          {revisions && (
            <ul className="list mt-2 text-[14px]">
              {revisions.length === 0 && <li className="py-3 text-fg-3">기록 없음</li>}
              {revisions.map((r) => (
                <li key={r.version} className="flex items-center gap-3 py-2.5">
                  <span className="tag">v{r.version}</span>
                  <span className="min-w-0 flex-1 truncate text-fg-2">{r.changeReason} · {formatAgo(r.createdAt)}</span>
                  <button type="button" className="btn btn-ghost btn-sm" onClick={() => void restore(r.version)}>복원</button>
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>
    </div>
  );
}

function ModelSelect({ label, models, value, onChange }: { label: string; models: ProviderStatus['models']; value: string; onChange: (v: string) => void }) {
  return (
    <Field label={label}>
      <select className="input" value={value} onChange={(e) => onChange(e.target.value)}>
        <option value="">CLI 기본 모델</option>
        {models.map((m) => <option key={m.id} value={m.id}>{m.label ?? m.id}{m.isDefault ? ' (기본)' : ''}</option>)}
        {value && !models.some((m) => m.id === value) && <option value={value}>{value} (목록에 없음)</option>}
      </select>
    </Field>
  );
}

function EffortSelect({ label, efforts, value, autoLabel, onChange }: { label: string; efforts: Array<{ id: string; label?: string }>; value: string; autoLabel: string; onChange: (v: string) => void }) {
  return (
    <Field label={label}>
      <select className="input" value={value} onChange={(e) => onChange(e.target.value)} disabled={efforts.length === 0 && !value}>
        <option value="">{autoLabel}</option>
        {efforts.map((e) => <option key={e.id} value={e.id}>{e.label ?? e.id}</option>)}
        {value && !efforts.some((e) => e.id === value) && <option value={value}>{value} (지원 안 될 수 있음)</option>}
      </select>
    </Field>
  );
}
