import type { CliAdapter, ChatRequest, Invocation, ParseOutcome, StreamParser } from './types.js';
import { classifyFailure, safeJson, tail } from './types.js';

/**
 * Session-only settings (`--settings`, never saved) that deny every tool
 * action the Antigravity permission engine knows. Deny > Ask > Allow, so the
 * user's own allow rules cannot re-enable anything in chat mode.
 * Docs: antigravity.google/docs/permissions, /docs/cli/headless.
 */
export const AGY_CHAT_SETTINGS = {
  permissions: {
    deny: ['command(*)', 'read_file(*)', 'write_file(*)', 'read_url(*)', 'execute_url(*)', 'download_url(*)', 'mcp(*)'],
  },
};

export function antigravityAdapter(binary = 'agy'): CliAdapter {
  return {
    provider: 'antigravity',
    binary,
    authRequiredPattern: /(authentication required|please sign in|please visit the url to log in|sign in to)/i,
    chatInvocation(req: ChatRequest): Invocation {
      const args = [
        '--input-format', 'stream-json',
        '--output-format', 'stream-json',
        '--disable-slash-commands',
        '--sandbox',
        '--settings', JSON.stringify(AGY_CHAT_SETTINGS),
      ];
      if (req.model) args.push('--model', req.model);
      if (req.effort) args.push('--effort', req.effort);
      // One stream-json user message on stdin, then stdin closes: exactly one turn.
      const content = `${req.systemPrompt}\n\n=== Current request ===\n${req.prompt}`;
      const stdin = JSON.stringify({ event: 'user', message: { content } }) + '\n';
      return { command: binary, args, stdin };
    },
    parser(): StreamParser {
      let streamed = '';
      let result: any = null;
      let model: string | null = null;
      return {
        line(line) {
          const event = safeJson(line);
          if (!event) return null;
          if (event.event === 'init' && typeof event.init?.model === 'string') model = event.init.model;
          if (event.event === 'step_update') {
            const step = event.step_update;
            if (step?.step_type === 'agent_response' && typeof step.text_delta === 'string' && step.text_delta) {
              streamed += step.text_delta;
              return step.text_delta;
            }
            return null;
          }
          if (event.event === 'result') result = event.result;
          return null;
        },
        finish(exitCode, stderrTail): ParseOutcome {
          const u = result?.usage;
          const usage = u ? {
            inputTokens: u.input_tokens, outputTokens: u.output_tokens, thinkingTokens: u.thinking_tokens, totalTokens: u.total_tokens,
          } : null;
          const text = (typeof result?.response === 'string' && result.response) || streamed;
          if (result?.status === 'SUCCESS' && (exitCode === 0 || exitCode === null)) return { status: 'ok', text, error: null, usage, model };
          const message = [result?.error, result?.status && result.status !== 'SUCCESS' ? `status ${result.status}` : '', stderrTail].filter(Boolean).join('\n')
            || `agy exited with code ${exitCode}`;
          return { status: classifyFailure(message), text, error: tail(message, 1000), usage, model };
        },
      };
    },
  };
}
