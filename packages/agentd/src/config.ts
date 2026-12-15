import type { CliProvider } from '@espera/shared';

export interface AgentdConfig {
  linkUrl: string;
  token: string;
  stateDir: string;
  runAs: { user: string; wrapper: string } | null;
  maxConcurrentRuns: number;
  paseoUrl: string;
  paseoPassword: string | null;
  paseoHome: string | null;
  binaries: Record<CliProvider, string>;
  /** Work-mode sign-in probe: sudo -u <user> <script>, or the script directly when no user is set (dev). */
  workProbe: { user: string | null; script: string } | null;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AgentdConfig {
  const linkUrl = env.ESPERA_LINK_URL;
  const token = env.ESPERA_AGENTD_TOKEN;
  if (!linkUrl || !/^wss?:\/\//.test(linkUrl)) throw new Error('ESPERA_LINK_URL must be a ws:// or wss:// URL');
  if (!linkUrl.startsWith('wss://') && !/^ws:\/\/(127\.0\.0\.1|localhost)(:\d+)?\//.test(linkUrl)) throw new Error('ESPERA_LINK_URL must use wss:// outside localhost');
  if (!token || token.length < 32) throw new Error('ESPERA_AGENTD_TOKEN is missing or shorter than 32 characters');
  const chatUser = env.ESPERA_CHAT_USER?.trim();
  const wrapper = env.ESPERA_CHAT_WRAPPER?.trim() || '/usr/local/lib/espera/chat-exec';
  return {
    linkUrl,
    token,
    stateDir: env.ESPERA_STATE_DIR || '/var/lib/espera-agentd',
    runAs: chatUser ? { user: chatUser, wrapper } : null,
    maxConcurrentRuns: Math.max(1, Math.min(6, Number(env.ESPERA_MAX_CONCURRENT_RUNS) || 2)),
    paseoUrl: env.PASEO_URL || 'ws://127.0.0.1:6767/ws',
    paseoPassword: env.PASEO_PASSWORD || null,
    paseoHome: env.PASEO_HOME || null,
    workProbe: env.ESPERA_WORK_STATUS?.trim() ? { user: env.ESPERA_WORK_USER?.trim() || null, script: env.ESPERA_WORK_STATUS.trim() } : null,
    binaries: {
      claude: env.ESPERA_BIN_CLAUDE || 'claude',
      codex: env.ESPERA_BIN_CODEX || 'codex',
      antigravity: env.ESPERA_BIN_AGY || 'agy',
    },
  };
}
