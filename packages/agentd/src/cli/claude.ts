import type { CliAdapter, ChatRequest, Invocation, ParseOutcome, StreamParser } from './types.js';
import { AUTH_PATTERN_COMMON, classifyFailure, safeJson, tail } from './types.js';

/**
 * Claude Code in print mode with every built-in tool removed (`--tools ""`),
 * no MCP servers (`--strict-mcp-config` with none given), no skills/slash
 * commands and no session files. Docs: code.claude.com/docs/en/headless.
 */
export function claudeAdapter(binary = 'claude'): CliAdapter {
  return {
    provider: 'claude',
    binary,
    authRequiredPattern: AUTH_PATTERN_COMMON,
    chatInvocation(req: ChatRequest): Invocation {
      const args = [
        '-p',
        '--output-format', 'stream-json',
        '--verbose',
        '--include-partial-messages',
        '--tools', '',
        '--strict-mcp-config',
        '--disable-slash-commands',
        '--no-session-persistence',
        '--setting-sources', 'user',
        '--permission-mode', 'default',
        '--max-turns', '1',
        // argv is hidden from other Unix users: the bootstrap mounts /proc with hidepid=invisible.
        '--system-prompt', req.systemPrompt,
      ];
      if (req.model) args.push('--model', req.model);
      if (req.effort) args.push('--effort', req.effort);
      return { command: binary, args, stdin: req.prompt };
    },
    parser(): StreamParser {
      let streamed = '';
      let assistantText = '';
      let result: any = null;
      let model: string | null = null;
      return {
        line(line) {
          const event = safeJson(line);
          if (!event) return null;
          if (event.type === 'system' && event.subtype === 'init' && typeof event.model === 'string') model = event.model;
          if (event.type === 'stream_event') {
            const inner = event.event;
            if (inner?.type === 'content_block_delta' && inner.delta?.type === 'text_delta' && typeof inner.delta.text === 'string') {
              streamed += inner.delta.text;
              return inner.delta.text;
            }
            return null;
          }
          if (event.type === 'assistant' && Array.isArray(event.message?.content)) {
            for (const block of event.message.content) if (block?.type === 'text' && typeof block.text === 'string') assistantText += block.text;
            if (typeof event.message?.model === 'string') model = event.message.model;
            return null;
          }
          if (event.type === 'result') result = event;
          return null;
        },
        finish(exitCode, stderrTail): ParseOutcome {
          const usage = result?.usage ? {
            inputTokens: num(result.usage.input_tokens),
            outputTokens: num(result.usage.output_tokens),
            totalTokens: sum(result.usage.input_tokens, result.usage.output_tokens),
          } : null;
          const text = (typeof result?.result === 'string' && result.result) || streamed || assistantText;
          const failed = !result || result.is_error === true || (result.subtype && result.subtype !== 'success') || (exitCode !== 0 && exitCode !== null);
          if (!failed) return { status: 'ok', text, error: null, usage, model };
          const message = [typeof result?.result === 'string' ? result.result : '', Array.isArray(result?.errors) ? result.errors.join(' ') : '', stderrTail].filter(Boolean).join('\n');
          return { status: classifyFailure(message), text: result?.is_error ? '' : text, error: tail(message || `claude exited with code ${exitCode}`, 1000), usage, model };
        },
      };
    },
  };
}

function num(v: unknown): number | undefined { return typeof v === 'number' ? v : undefined; }
function sum(a: unknown, b: unknown): number | undefined { return typeof a === 'number' && typeof b === 'number' ? a + b : undefined; }
