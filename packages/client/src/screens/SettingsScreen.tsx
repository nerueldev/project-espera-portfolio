import React, { lazy, Suspense, useEffect, useState } from 'react';
import { Activity, Bot, ChevronRight, Database, FolderKanban, LogOut, MessageSquareText, Moon, RefreshCw, ScrollText, Server, Trash2 } from 'lucide-react';
import { AGENT_KEYS, DEFAULT_CHAT_SETTINGS, type ChatSettings } from '@espera/shared';
import { api, type AuthState } from '../services/api.js';
import { AGENT_META, agentsApi, errorText, formatAgo } from '../services/agents.js';
import { href, navigate } from '../app/router.js';
import { CLI_LABEL, CLI_OF, useStatus, useToast, type Signin } from '../app/status.js';
import { AgentAvatar, CopyCommand, Segmented, SigninDot, Toggle, TopBar } from '../app/ui.js';
import { useLanguage } from '../i18n.js';
import type { ThemePreference } from '../theme.js';
import { AgentEditor } from './AgentEditor.js';
import { DeleteAccountSheet } from './DeleteAccount.js';

const PersonaEditor = lazy(() => import('../components/Persona/PersonaEditor.js').then((m) => ({ default: m.PersonaEditor })));
const ProjectsView = lazy(() => import('../components/Projects/ProjectsView.js').then((m) => ({ default: m.ProjectsView })));

const DEMO = import.meta.env.MODE === 'demo';

const SECTIONS: Record<string, string> = {
  status: '상태와 로그인', ai: 'AI', principles: '공통 원칙', projects: '프로젝트', chat: '대화 설정',
  ...(DEMO ? {} : { backup: '백업과 복원' }),
};

export function SettingsScreen({ section, item, auth, onLoggedOut, theme, onThemeChange }: {
  section: string | null; item: string | null; auth: AuthState; onLoggedOut: () => void; theme: ThemePreference; onThemeChange: (t: ThemePreference) => void;
}) {
  if (section === 'ai' && item && AGENT_KEYS.includes(item as never)) return <AgentEditor agentKey={item as never} />;
  if (section && SECTIONS[section]) {
    const back = () => navigate({ name: 'settings', section: null, item: null });
    return (
      <div className="flex min-h-0 flex-1 flex-col">
        <TopBar title={SECTIONS[section]} onBack={back} />
        <div className="flex-1 overflow-y-auto">
          <Suspense fallback={<p className="empty">불러오는 중…</p>}>
            {section === 'status' && <StatusSection />}
            {section === 'ai' && <AiSection />}
            {section === 'principles' && <PersonaEditor />}
            {section === 'projects' && <ProjectsView />}
            {section === 'chat' && <ChatSection />}
            {section === 'backup' && <BackupSection />}
          </Suspense>
        </div>
      </div>
    );
  }
  return <SettingsHub auth={auth} onLoggedOut={onLoggedOut} theme={theme} onThemeChange={onThemeChange} />;
}

function SettingsHub({ auth, onLoggedOut, theme, onThemeChange }: { auth: AuthState; onLoggedOut: () => void; theme: ThemePreference; onThemeChange: (t: ThemePreference) => void }) {
  const status = useStatus();
  const { t } = useLanguage();
  const [deleting, setDeleting] = useState(false);
  const errors = status.issues.filter((i) => i.level === 'error').length;
  const warns = status.issues.length - errors;
  const link = (section: string) => href({ name: 'settings', section, item: null });
  return (
    <div className="flex-1 overflow-y-auto">
      <div className="page !pt-[max(env(safe-area-inset-top),16px)]">
        <h1 className="page-title mb-2 pt-2">설정</h1>

        <div className="group mt-5">
          <a href={link('status')} className="row">
            <IconBox color="#16a34a"><Activity /></IconBox>
            <span className="flex-1">상태와 로그인</span>
            {status.loading ? <span className="row-sub">확인 중</span>
              : errors ? <span className="rounded-full bg-danger px-2 text-[12px] font-semibold text-white">{errors}</span>
                : warns ? <span className="rounded-full bg-warn/20 px-2 text-[12px] font-semibold text-warn">{warns}</span>
                  : <span className="row-sub">{DEMO ? '시뮬레이션' : '정상'}</span>}
            <ChevronRight className="h-4 w-4 text-fg-3" />
          </a>
        </div>

        <p className="section-label">AI</p>
        <div className="group">
          {AGENT_KEYS.map((agent) => {
            const profile = status.profile(agent);
            return (
              <a key={agent} href={href({ name: 'settings', section: 'ai', item: agent })} className="row">
                <AgentAvatar agent={agent} size={30} />
                <div className="min-w-0 flex-1">
                  <div>{profile?.displayName ?? AGENT_META[agent].name}{profile && !profile.enabled && <span className="ml-2 text-[12px] text-fg-3">꺼짐</span>}</div>
                  <div className="row-sub truncate">{profile?.chatModel ?? 'CLI 기본 모델'} · {profile?.chatEffort ?? '가장 낮은 추론'}</div>
                </div>
                <SigninDot state={status.chatSignin(agent)} />
                <ChevronRight className="h-4 w-4 text-fg-3" />
              </a>
            );
          })}
          <a href={link('principles')} className="row"><IconBox color="#7c3aed"><ScrollText /></IconBox><span className="flex-1">공통 원칙 <span className="row-sub">· 세 AI 모두에게</span></span><ChevronRight className="h-4 w-4 text-fg-3" /></a>
          <a href={link('chat')} className="row"><IconBox color="#0ea5e9"><MessageSquareText /></IconBox><span className="flex-1">대화 설정</span><ChevronRight className="h-4 w-4 text-fg-3" /></a>
        </div>

        <p className="section-label">데이터</p>
        <div className="group">
          <a href={link('projects')} className="row"><IconBox color="#f59e0b"><FolderKanban /></IconBox><span className="flex-1">프로젝트</span><ChevronRight className="h-4 w-4 text-fg-3" /></a>
          {!DEMO && <a href={link('backup')} className="row"><IconBox color="#64748b"><Database /></IconBox><span className="flex-1">백업과 복원</span><ChevronRight className="h-4 w-4 text-fg-3" /></a>}
        </div>

        <p className="section-label">화면</p>
        <div className="group">
          <div className="row">
            <IconBox color="#334155"><Moon /></IconBox>
            <span className="flex-1">테마</span>
            <div className="w-48"><Segmented value={theme} onChange={onThemeChange} label="테마" options={[{ value: 'system', label: '자동' }, { value: 'light', label: '라이트' }, { value: 'dark', label: '다크' }]} /></div>
          </div>
        </div>

        <p className="section-label">계정</p>
        <div className="group">
          <div className="row">
            {auth.user?.avatarUrl ? <img src={auth.user.avatarUrl} alt="" className="h-8 w-8 rounded-full" /> : <IconBox color="#111827"><Bot /></IconBox>}
            {DEMO
              ? <div className="min-w-0 flex-1"><div className="truncate">체험 사용자</div><div className="row-sub">로그인 없이 이 기기에서만 동작</div></div>
              : <div className="min-w-0 flex-1"><div className="truncate">{auth.user?.name ?? '소유자'}</div><div className="row-sub">GitHub 로그인</div></div>}
          </div>
          {!DEMO && auth.required && (
            <>
              <button type="button" className="row !text-danger" onClick={() => { void api.logout().finally(onLoggedOut); }}>
                <IconBox color="#dc2626"><LogOut /></IconBox><span className="flex-1">로그아웃</span>
              </button>
              <button type="button" className="row !text-danger" onClick={() => setDeleting(true)}>
                <IconBox color="#dc2626"><Trash2 /></IconBox><span className="flex-1">{t('account.delete')}</span>
              </button>
            </>
          )}
        </div>
        {deleting && <DeleteAccountSheet onClose={() => setDeleting(false)} onDeleted={onLoggedOut} />}
        <p className="mt-6 text-center text-[12px] text-fg-3">Espera 2.0 · 에이전트 서버 {status.server?.hello?.agentdVersion ?? '—'}</p>
      </div>
    </div>
  );
}

function IconBox({ color, children }: { color: string; children: React.ReactElement }) {
  return <span className="flex h-[30px] w-[30px] shrink-0 items-center justify-center rounded-lg text-white [&>svg]:h-[17px] [&>svg]:w-[17px]" style={{ background: color }}>{children}</span>;
}

// ------------------------------------------------------------------ status
function StatusSection() {
  const status = useStatus();
  const toast = useToast();
  const [refreshing, setRefreshing] = useState(false);
  const server = status.server;
  const metrics = server?.metrics ?? server?.hello?.metrics;
  const paseo = server?.hello?.paseo;

  async function refresh() {
    setRefreshing(true);
    try { await status.refreshClis(); toast('info', 'CLI 로그인 상태와 모델 목록을 새로 확인했습니다.'); }
    catch (e) { toast('error', errorText(e)); }
    finally { setRefreshing(false); }
  }

  const rows: Array<{ key: string; name: React.ReactNode; cli: string; chat: Signin | null; work: Signin }> = status.agents.map((agent) => ({
    key: agent.agentKey,
    name: <span className="flex items-center gap-2"><AgentAvatar agent={agent.agentKey} size={22} />{agent.displayName}</span>,
    cli: CLI_LABEL[agent.provider],
    chat: status.chatSignin(agent.agentKey),
    work: status.workSignin(agent.agentKey),
  }));
  const gh: Signin = !server?.connected ? 'unknown' : status.github?.authenticated === true ? 'ok' : status.github?.authenticated === false ? 'signed_out' : 'unknown';

  return (
    <div className="page">
      <div className="card p-4">
        <div className="flex items-center gap-2">
          <Server className="h-5 w-5 text-fg-2" />
          <span className="font-semibold">{DEMO ? '가상 에이전트' : '에이전트 서버'}</span>
          <span className={`ml-auto inline-flex items-center gap-1.5 text-[14px] font-medium ${server?.connected ? 'text-success' : 'text-danger'}`}>
            <span className={`h-2 w-2 rounded-full ${server?.connected ? 'bg-success' : 'bg-danger'}`} />
            {DEMO ? '체험 모드' : status.loading ? '확인 중' : server?.connected ? '연결됨' : '오프라인'}
          </span>
        </div>
        <dl className="mt-3 grid grid-cols-2 gap-x-6 gap-y-1.5 text-[13px]">
          <Stat label="마지막 신호" value={formatAgo(server?.lastSeenAt ?? null)} />
          <Stat label="작업 엔진(Paseo)" value={DEMO ? '시뮬레이션' : paseo?.connected ? `연결 ${paseo.version ?? ''}` : paseo ? '끊김' : '—'} />
          {metrics && <>
            <Stat label="메모리 여유" value={`${metrics.memAvailableMb} / ${metrics.memTotalMb} MB`} />
            <Stat label="디스크 여유" value={metrics.diskFreeGb != null ? `${metrics.diskFreeGb} GB` : '—'} />
            <Stat label="실행 중" value={`${metrics.activeRuns}개`} />
            <Stat label="가동" value={`${Math.round(metrics.uptimeSec / 3600)}시간`} />
          </>}
        </dl>
        <button type="button" className="btn btn-secondary btn-sm mt-4" onClick={() => void refresh()} disabled={refreshing || !server?.connected}>
          <RefreshCw className={`h-4 w-4 ${refreshing ? 'animate-spin' : ''}`} />CLI 다시 확인
        </button>
      </div>

      <p className="section-label">{DEMO ? '로그인 상태 예시' : '로그인 상태'}</p>
      <div className="card overflow-hidden">
        <table className="w-full text-[14px]">
          <thead>
            <tr className="text-left text-[12px] text-fg-3">
              <th className="px-4 py-2.5 font-medium">CLI</th>
              <th className="px-2 py-2.5 font-medium">대화용<div className="font-normal">espera-chat</div></th>
              <th className="px-2 py-2.5 font-medium">작업용<div className="font-normal">espera</div></th>
            </tr>
          </thead>
          <tbody className="[&>tr]:border-t [&>tr]:border-line/70">
            {rows.map((r) => (
              <tr key={r.key}>
                <td className="px-4 py-3"><div>{r.name}</div><div className="mt-0.5 text-[12px] text-fg-3">{r.cli}</div></td>
                <td className="px-2 py-3">{r.chat && <SigninDot state={r.chat} withLabel />}</td>
                <td className="px-2 py-3"><SigninDot state={r.work} withLabel /></td>
              </tr>
            ))}
            <tr>
              <td className="px-4 py-3"><div>GitHub</div><div className="mt-0.5 text-[12px] text-fg-3">gh · clone, push, PR</div></td>
              <td className="px-2 py-3 text-[13px] text-fg-3">—</td>
              <td className="px-2 py-3"><SigninDot state={gh} withLabel /></td>
            </tr>
          </tbody>
        </table>
      </div>
      {DEMO
        ? <p className="hint px-1">체험 모드의 상태는 시뮬레이션입니다. 실제 AI·AWS 서버에 연결하지 않으며 설치나 로그인이 필요 없습니다.</p>
        : <p className="hint px-1">대화는 도구가 꺼진 <b>espera-chat</b> 사용자로, 작업(Paseo)은 <b>espera</b> 사용자로 실행되어 로그인이 따로 필요합니다. Claude는 한 번의 setup-token으로 둘 다 로그인됩니다.</p>}

      {status.issues.length > 0 && (
        <>
          <p className="section-label">해결 방법</p>
          <div className="space-y-2.5">
            {status.issues.map((issue) => (
              <div key={issue.id} className="card p-3.5">
                <div className={`flex items-center gap-2 text-[14px] font-medium ${issue.level === 'error' ? 'text-danger' : 'text-warn'}`}>
                  <span className={`h-2 w-2 rounded-full ${issue.level === 'error' ? 'bg-danger' : 'bg-warn'}`} />{issue.title}
                </div>
                {issue.detail && <p className="mt-1 text-[13px] text-fg-3">{issue.detail}</p>}
                {!DEMO && issue.fix && <div className="mt-2.5"><CopyCommand command={issue.fix} small /></div>}
              </div>
            ))}
          </div>
          {!DEMO && <p className="hint px-1">서버 접속: AWS 콘솔 → EC2 → 인스턴스 → 연결 → Session Manager, 또는 설치 때 출력된 <code className="kbd">aws ssm start-session</code> 명령.</p>}
        </>
      )}

      {!DEMO && <>
        <p className="section-label">서버 설치</p>
        <InstallGuide connected={Boolean(server?.connected)} />
      </>}
    </div>
  );
}

function Stat({ label, value }: { label: string; value: string }) {
  return <div><dt className="text-fg-3">{label}</dt><dd className="font-medium tabular-nums">{value}</dd></div>;
}

function InstallGuide({ connected }: { connected: boolean }) {
  const [data, setData] = useState<{ command: string; region: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState(!connected);
  useEffect(() => { if (open && !data) agentsApi.install().then(setData).catch((e) => setError(errorText(e))); }, [open, data]);
  if (!open) return <button type="button" className="btn btn-secondary w-full" onClick={() => setOpen(true)}>설치·재설치 방법 보기</button>;
  const region = data?.region || 'ap-southeast-2';
  return (
    <div className="card space-y-3 p-4 text-[14px]">
      <ol className="list-decimal space-y-2 pl-5 text-fg-2">
        <li>AWS 콘솔 오른쪽 위 지역을 <b>{region}</b>로 맞추고 CloudShell을 엽니다.</li>
        <li>아래 명령을 붙여넣어 실행합니다. 인바운드 포트 없는 서버, SSM 접속 권한, 예산 알림과 자동 중지가 설정됩니다. 유료 플랜 전환은 하지 않습니다.</li>
        <li>몇 분 뒤 위 상태가 <b>연결됨</b>이 되면 SSM 세션에서 각 CLI에 공식 방식으로 로그인합니다.</li>
      </ol>
      {error && <p className="alert">{error}</p>}
      {data && <CopyCommand command={data.command} />}
      <p className="hint">이 명령에는 서버 연결 토큰이 들어 있습니다. 다른 사람과 공유하지 마세요.</p>
      <div className="space-y-1.5">
        {['sudo espera-login claude', 'sudo espera-login codex', 'sudo espera-login agy', 'sudo espera-login github', 'sudo espera-login status'].map((c) => <CopyCommand key={c} command={c} small />)}
      </div>
    </div>
  );
}

// ------------------------------------------------------------------ AI list (phone path to editors)
function AiSection() {
  const status = useStatus();
  return (
    <div className="page">
      <div className="group">
        {AGENT_KEYS.map((agent) => {
          const profile = status.profile(agent);
          return (
            <a key={agent} href={href({ name: 'settings', section: 'ai', item: agent })} className="row">
              <AgentAvatar agent={agent} size={32} />
              <div className="min-w-0 flex-1"><div>{profile?.displayName ?? AGENT_META[agent].name}</div><div className="row-sub">{profile ? CLI_LABEL[profile.provider] : ''} · {CLI_OF[profile?.provider ?? 'claude']}</div></div>
              <ChevronRight className="h-4 w-4 text-fg-3" />
            </a>
          );
        })}
      </div>
    </div>
  );
}

// ------------------------------------------------------------------ chat settings
/** Saves once typing is done: clamping every keystroke turns "600" into "30". */
function NumberField({ value, min, max, label, className, onCommit }: { value: number; min: number; max: number; label: string; className: string; onCommit: (value: number) => void }) {
  const [draft, setDraft] = useState(String(value));
  useEffect(() => { setDraft(String(value)); }, [value]);
  function commit() {
    const typed = Math.round(Number(draft));
    const next = draft.trim() && Number.isFinite(typed) ? Math.min(max, Math.max(min, typed)) : value;
    setDraft(String(next));
    if (next !== value) onCommit(next);
  }
  return (
    <input type="number" min={min} max={max} className={className} value={draft} aria-label={label}
      onChange={(e) => setDraft(e.target.value)} onBlur={commit}
      onKeyDown={(e) => { if (e.key === 'Enter') e.currentTarget.blur(); }} />
  );
}

function ChatSection() {
  const toast = useToast();
  const [settings, setSettings] = useState<ChatSettings>(DEFAULT_CHAT_SETTINGS);
  const [loaded, setLoaded] = useState(false);
  useEffect(() => { agentsApi.getSettings().then((d) => { setSettings(d.settings); setLoaded(true); }).catch((e) => toast('error', errorText(e))); }, [toast]);
  async function save(next: ChatSettings) {
    const previous = settings;
    setSettings(next);
    try { await agentsApi.putSettings(next); } catch (e) { setSettings(previous); toast('error', errorText(e)); }
  }
  if (!loaded) return <p className="empty">불러오는 중…</p>;
  return (
    <div className="page">
      <div className="group">
        <div className="row">
          <div className="flex-1"><div>토론 기본 턴 수</div><div className="row-sub">AI끼리는 사용자가 시작한 토론에서만, 이 횟수까지 말합니다.</div></div>
          <NumberField min={1} max={30} className="input !w-20 text-center" value={settings.defaultMaxTurns} label="토론 기본 턴 수"
            onCommit={(defaultMaxTurns) => void save({ ...settings, defaultMaxTurns })} />
        </div>
        <div className="row">
          <div className="flex-1"><div>답변 제한 시간(초)</div><div className="row-sub">이 시간 안에 답이 없으면 멈춥니다.</div></div>
          <NumberField min={30} max={1800} className="input !w-24 text-center" value={settings.runTimeoutSec} label="답변 제한 시간"
            onCommit={(runTimeoutSec) => void save({ ...settings, runTimeoutSec })} />
        </div>
        <div className="row">
          <div className="flex-1"><div>기억 후보 만들기</div><div className="row-sub">대화에서 기억 후보를 뽑아 ‘기억’ 탭에 올립니다. 승인 전에는 어떤 AI에게도 보이지 않습니다.</div></div>
          <Toggle checked={settings.memoryExtraction} onChange={(v) => void save({ ...settings, memoryExtraction: v })} label="기억 후보 만들기" />
        </div>
      </div>
    </div>
  );
}

// ------------------------------------------------------------------ backup
function BackupSection() {
  const toast = useToast();
  const status = useStatus();
  async function exportBackup() {
    try {
      const blob = await agentsApi.exportBackup();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url; a.download = `espera-backup-${new Date().toISOString().slice(0, 10)}.json`; a.click();
      URL.revokeObjectURL(url);
    } catch (e) { toast('error', errorText(e)); }
  }
  async function importBackup(file: File) {
    try {
      const result = await agentsApi.importBackup(JSON.parse(await file.text()));
      toast('info', `복원 완료: AI ${result.agents}개, 새 기억 ${result.memories}개`);
      await status.reload();
    } catch (e) { toast('error', errorText(e, '백업 파일을 읽지 못했습니다.')); }
  }
  return (
    <div className="page">
      <p className="mb-4 px-1 text-[14px] leading-6 text-fg-2">페르소나, 기억, 대화 기록을 JSON 파일로 내려받거나 복원합니다. 복원은 기존 기억을 덮어쓰지 않습니다.</p>
      <div className="grid gap-2.5 sm:grid-cols-2">
        <button type="button" className="btn btn-secondary btn-block" onClick={() => void exportBackup()}>내보내기</button>
        <label className="btn btn-secondary btn-block cursor-pointer">복원
          <input type="file" accept="application/json" className="hidden" onChange={(e) => { const f = e.target.files?.[0]; if (f) void importBackup(f); e.target.value = ''; }} />
        </label>
      </div>
    </div>
  );
}
