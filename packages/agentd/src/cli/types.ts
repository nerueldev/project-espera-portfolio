import type { CliProvider } from '@espera/shared';

export interface ChatRequest {
  model: string | null;
  effort: string | null;
  systemPrompt: string;
  prompt: string;
  /** Empty scratch directory the CLI runs in. Never a project checkout. */
  cwd: string;
}

export interface Invocation {
  command: string;
  args: string[];
  /** Written to stdin, then stdin is closed. Keeps prompts out of argv / `ps`. */
  stdin: string;
}

export type ParsedStatus = 'ok' | 'error' | 'auth_required' | 'quota_exceeded';

export interface ParseOutcome {
  status: ParsedStatus;
  text: string;
  error: string | null;
  usage: { inputTokens?: number; outputTokens?: number; thinkingTokens?: number; totalTokens?: number } | null;
  model: string | null;
}

export interface StreamParser {
  /** Feed one stdout line; returns new response text to stream, if any. */
  line(line: string): string | null;
  /** Called after the process exits. */
  finish(exitCode: number | null, stderrTail: string): ParseOutcome;
}

export interface CliAdapter {
  provider: CliProvider;
  binary: string;
  chatInvocation(req: ChatRequest): Invocation;
  parser(): StreamParser;
  /** Matched against early stderr/stdout to abort quickly when login is needed. */
  authRequiredPattern: RegExp;
}

export const QUOTA_PATTERN = /(usage limit|rate limit|quota (?:exceeded|exhausted)|limit reached|too many requests|resource[_ ]exhausted|429)/i;
export const AUTH_PATTERN_COMMON = /(not logged in|please (?:run|use) \/?login|authentication required|invalid api key|oauth token (?:has )?expired|please sign in|login required|unauthori[sz]ed|401)/i;

export function classifyFailure(message: string): ParsedStatus {
  if (AUTH_PATTERN_COMMON.test(message)) return 'auth_required';
  if (QUOTA_PATTERN.test(message)) return 'quota_exceeded';
  return 'error';
}

export function safeJson(line: string): any | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith('{')) return null;
  try { return JSON.parse(trimmed); } catch { return null; }
}

export function tail(text: string, max = 1500): string {
  return text.length > max ? text.slice(-max) : text;
}
