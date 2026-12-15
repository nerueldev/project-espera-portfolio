import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import type { AgentKey, AgentProfile, AuthProbe, CliProvider, ProviderStatus } from '@espera/shared';
import { agentsApi, errorText, type ServerStatus, type UsageRow } from '../services/agents.js';

/**
 * One poll of /api/agents feeds every screen: server link, each CLI's sign-in
 * for the chat user and the work user, GitHub, Paseo, AI profiles and usage.
 */

export const CLI_OF: Record<CliProvider, string> = { claude: 'claude', codex: 'codex', antigravity: 'agy' };
export const CLI_LABEL: Record<CliProvider, string> = { claude: 'Claude Code', codex: 'Codex', antigravity: 'Antigravity (agy)' };

export type Signin = 'ok' | 'missing' | 'signed_out' | 'unknown' | 'not_installed';

export interface Issue {
  id: string;
  level: 'error' | 'warn';
  title: string;
  detail?: string;
  /** Command to run in the server's SSM session. */
  fix?: string;
  agentKey?: AgentKey;
  scope?: 'chat' | 'work' | 'server';
}

interface StatusValue {
  loading: boolean;
  error: string | null;
  server: ServerStatus | null;
  agents: AgentProfile[];
  usage: UsageRow[];
  providers: ProviderStatus[];
  github: AuthProbe | null;
  issues: Issue[];
  provider: (agent: AgentKey) => ProviderStatus | null;
  profile: (agent: AgentKey) => AgentProfile | null;
  chatSignin: (agent: AgentKey) => Signin;
  workSignin: (agent: AgentKey) => Signin;
  reload: () => Promise<void>;
  refreshClis: () => Promise<void>;
  setAgent: (agent: AgentProfile) => void;
}

const StatusContext = createContext<StatusValue | null>(null);

function probe(authenticated: boolean | null | undefined): Signin {
  return authenticated === true ? 'ok' : authenticated === false ? 'signed_out' : 'unknown';
}

export function StatusProvider({ children }: { children: React.ReactNode }) {
  const [server, setServer] = useState<ServerStatus | null>(null);
  const [agents, setAgents] = useState<AgentProfile[]>([]);
  const [usage, setUsage] = useState<UsageRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const inflight = useRef(false);

  const reload = useCallback(async () => {
    if (inflight.current) return;
    inflight.current = true;
    try {
      const data = await agentsApi.overview();
      setServer(data.server); setAgents(data.agents); setUsage(data.usage); setError(null);
    } catch (e) {
      setError(errorText(e, '상태를 불러오지 못했습니다.'));
    } finally {
      inflight.current = false;
      setLoading(false);
    }
  }, []);

  const refreshClis = useCallback(async () => {
    await agentsApi.refresh();
    await reload();
  }, [reload]);

  useEffect(() => {
    void reload();
    const timer = window.setInterval(() => { if (document.visibilityState === 'visible') void reload(); }, 30_000);
    const onVisible = () => { if (document.visibilityState === 'visible') void reload(); };
    document.addEventListener('visibilitychange', onVisible);
    return () => { window.clearInterval(timer); document.removeEventListener('visibilitychange', onVisible); };
  }, [reload]);

  const value = useMemo<StatusValue>(() => {
    const providers = server?.hello?.providers ?? [];
    const github = server?.hello?.github ?? null;
    const profile = (agent: AgentKey) => agents.find((a) => a.agentKey === agent) ?? null;
    const provider = (agent: AgentKey) => {
      const p = profile(agent);
      return p ? providers.find((x) => x.provider === p.provider) ?? null : null;
    };
    const chatSignin = (agent: AgentKey): Signin => {
      const p = provider(agent);
      if (!server?.connected || !p) return 'unknown';
      if (!p.installed) return 'not_installed';
      return probe(p.authenticated);
    };
    const workSignin = (agent: AgentKey): Signin => {
      const p = provider(agent);
      if (!server?.connected || !p) return 'unknown';
      if (!p.installed) return 'not_installed';
      return probe(p.workAuth?.authenticated);
    };

    const issues: Issue[] = [];
    if (!loading && !error && server && !server.connected) {
      issues.push({ id: 'server', level: 'error', scope: 'server', title: '에이전트 서버가 연결되어 있지 않습니다', detail: 'EC2 서버가 꺼져 있거나 아직 설치되지 않았습니다. 설정 → 상태에서 설치 안내를 볼 수 있습니다.' });
    }
    if (server?.connected) {
      for (const agent of agents) {
        const p = providers.find((x) => x.provider === agent.provider);
        if (!p) continue;
        const cli = CLI_OF[agent.provider];
        if (!p.installed) { issues.push({ id: `${agent.agentKey}:install`, level: 'error', scope: 'chat', agentKey: agent.agentKey, title: `${agent.displayName}: 서버에 ${CLI_LABEL[agent.provider]} CLI가 없습니다`, fix: 'sudo espera-update' }); continue; }
        if (p.authenticated === false) issues.push({ id: `${agent.agentKey}:chat`, level: 'error', scope: 'chat', agentKey: agent.agentKey, title: `${agent.displayName} 대화용 로그인 필요`, detail: p.authDetail ?? undefined, fix: agent.provider === 'claude' ? 'sudo espera-login claude' : `sudo espera-login ${cli} chat` });
        if (p.workAuth?.authenticated === false) issues.push({ id: `${agent.agentKey}:work`, level: 'warn', scope: 'work', agentKey: agent.agentKey, title: `${agent.displayName} 작업용 로그인 필요`, detail: p.workAuth.detail ?? undefined, fix: agent.provider === 'claude' ? 'sudo espera-login claude' : `sudo espera-login ${cli} work` });
      }
      if (server.hello?.paseo && !server.hello.paseo.connected) issues.push({ id: 'paseo', level: 'warn', scope: 'work', title: '작업 엔진(Paseo)이 연결되어 있지 않습니다', detail: server.hello.paseo.error ?? undefined, fix: 'sudo systemctl restart espera-paseo' });
      if (github?.authenticated === false) issues.push({ id: 'github', level: 'warn', scope: 'work', title: 'GitHub 로그인 필요 (작업 모드 clone·push)', fix: 'sudo espera-login github' });
    }
    return {
      loading, error, server, agents, usage, providers, github, issues,
      provider, profile, chatSignin, workSignin, reload, refreshClis,
      setAgent: (updated) => setAgents((list) => list.map((a) => (a.agentKey === updated.agentKey ? updated : a))),
    };
  }, [server, agents, usage, loading, error, reload, refreshClis]);

  return <StatusContext.Provider value={value}>{children}</StatusContext.Provider>;
}

export function useStatus(): StatusValue {
  const value = useContext(StatusContext);
  if (!value) throw new Error('useStatus outside StatusProvider');
  return value;
}

// ------------------------------------------------------------------ toasts
type Toast = { id: number; level: 'info' | 'warn' | 'error'; text: string };
const ToastContext = createContext<(level: Toast['level'], text: string) => void>(() => undefined);

export function ToastProvider({ children }: { children: React.ReactNode }) {
  const [toasts, setToasts] = useState<Toast[]>([]);
  const next = useRef(0);
  const push = useCallback((level: Toast['level'], text: string) => {
    const id = ++next.current;
    setToasts((list) => [...list.slice(-2), { id, level, text }]);
    window.setTimeout(() => setToasts((list) => list.filter((t) => t.id !== id)), level === 'error' ? 9000 : 5000);
  }, []);
  return (
    <ToastContext.Provider value={push}>
      {children}
      <div className="pointer-events-none fixed inset-x-0 top-[max(env(safe-area-inset-top),12px)] z-[90] flex flex-col items-center gap-2 px-4">
        {toasts.map((t) => (
          <div key={t.id} role="status" onClick={() => setToasts((list) => list.filter((x) => x.id !== t.id))}
            className={`fade-in pointer-events-auto max-w-md rounded-2xl px-4 py-2.5 text-[14px] shadow-[var(--shadow)] ${t.level === 'error' ? 'bg-danger text-white' : t.level === 'warn' ? 'bg-elevated text-fg ring-1 ring-warn/40' : 'bg-elevated text-fg'}`}>
            {t.text}
          </div>
        ))}
      </div>
    </ToastContext.Provider>
  );
}

export function useToast() { return useContext(ToastContext); }
