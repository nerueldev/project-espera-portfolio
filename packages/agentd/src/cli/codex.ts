import type { CliAdapter, ChatRequest, Invocation, ParseOutcome, StreamParser } from './types.js';
import { AUTH_PATTERN_COMMON, classifyFailure, safeJson, tail } from './types.js';

/**
 * Codex CLI `exec` with a read-only sandbox, no approvals, no web search, no
 * session files, in an empty directory. Codex has no switch that removes its
 * shell tool, so chat-mode isolation additionally relies on the OS: agentd runs
 * as a separate Unix user that cannot read work-mode repositories or secrets.
 */
export function codexAdapter(binary = 'codex'): CliAdapter {
  return {
    provider: 'codex',
    binary,
    authRequiredPattern: AUTH_PATTERN_COMMON,
    chatInvocation(req: ChatRequest): Invocation {
      const args = [
        'exec',
        '--json',
        '--skip-git-repo-check',
        '--ephemeral',
        '--ignore-rules',
        '--sandbox', 'read-only',
        '-c', 'approval_policy="never"',
        '-c', 'web_search="disabled"',
        '-C', req.cwd,
      ];
      if (req.model) args.push('-m', req.model);
      if (req.effort) args.push('-c', `model_reasoning_effort=${JSON.stringify(req.effort)}`);
      args.push('-');
      // Codex reads the prompt from stdin ('-'). Persona/context goes first,
      // clearly separated, because -c developer_instructions would need TOML quoting.
      const stdin = `${req.systemPrompt}\n\n=== Current request ===\n${req.prompt}`;
      return { command: binary, args, stdin };
    },
    parser(): StreamParser {
      const agentTexts = new Map<string, string>();
      let order: string[] = [];
      let usage: ParseOutcome['usage'] = null;
      let failure: string | null = null;
      return {
        line(line) {
          const event = safeJson(line);
          if (!event || typeof event.type !== 'string') return null;
          if (event.type === 'item.started' || event.type === 'item.updated' || event.type === 'item.completed') {
            const item = event.item;
            if (item?.type !== 'agent_message' || typeof item.text !== 'string') return null;
            const id = String(item.id ?? order.length);
            if (!agentTexts.has(id)) order.push(id);
            const previous = agentTexts.get(id) ?? '';
            agentTexts.set(id, item.text);
            if (item.text.startsWith(previous)) {
              const delta = item.text.slice(previous.length);
              const prefix = previous === '' && order.length > 1 ? '\n\n' : '';
              return delta ? prefix + delta : null;
            }
            return null;
          }
          if (event.type === 'turn.completed' && event.usage) {
            const u = event.usage;
            usage = {
              inputTokens: typeof u.input_tokens === 'number' ? u.input_tokens : undefined,
              outputTokens: typeof u.output_tokens === 'number' ? u.output_tokens : undefined,
              thinkingTokens: typeof u.reasoning_output_tokens === 'number' ? u.reasoning_output_tokens : undefined,
            };
          }
          if (event.type === 'turn.failed') failure = String(event.error?.message ?? 'turn failed');
          if (event.type === 'error') failure = String(event.message ?? 'error');
          return null;
        },
        finish(exitCode, stderrTail): ParseOutcome {
          const text = order.map((id) => agentTexts.get(id) ?? '').filter(Boolean).join('\n\n');
          if (!failure && exitCode === 0) return { status: 'ok', text, error: null, usage, model: null };
          const message = [failure, stderrTail].filter(Boolean).join('\n') || `codex exited with code ${exitCode}`;
          return { status: classifyFailure(message), text, error: tail(message, 1000), usage, model: null };
        },
      };
    },
  };
}
