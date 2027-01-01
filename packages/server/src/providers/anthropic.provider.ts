import type { LLMProvider } from './types.js';
import type {
  ModelDescriptor,
  ProviderCapabilities,
  ProviderCredential,
  ProviderGenerateRequest,
  ProviderResponse,
  ProviderStreamChunk,
} from '@espera/shared';
import { endpoint, normalizeBaseUrl, safeFetch, statusError, streamError } from './http.js';
import { parseEvent, sseData } from './sse.js';

// Current models think before they answer, and thinking counts against this
// limit. A small limit cuts the answer off or leaves it empty.
const DEFAULT_MAX_TOKENS = 16000;

export class AnthropicProvider implements LLMProvider {
  public readonly id = 'anthropic';
  public readonly name = 'Anthropic Claude';

  async listModels(credential?: ProviderCredential): Promise<ModelDescriptor[]> {
    if (!credential?.apiKey) return [];
    const base=normalizeBaseUrl(credential.endpointUrl, 'https://api.anthropic.com/v1').replace(/\/messages$/, '');
    const res=await safeFetch(endpoint(base, 'models'), { headers: { 'x-api-key': credential.apiKey, 'anthropic-version':'2023-06-01' } }, credential.apiKey);
    if (!res.ok) throw statusError(res.status);
    const data:any=await res.json();
    return (data.data||[]).map((m:any)=>({id:m.id,name:m.display_name||m.id,contextWindow:0,supportsStreaming:true,available:true}));
  }

  async validateCredential(credential: ProviderCredential): Promise<boolean> {
    try { await this.listModels(credential); return true; } catch { return false; }
  }

  private send(request: ProviderGenerateRequest, apiKey: string, stream: boolean): Promise<Response> {
    const base = normalizeBaseUrl(request.credential?.endpointUrl, 'https://api.anthropic.com/v1').replace(/\/messages$/, '');
    // The context engine sends several system messages (instructions, then the
    // summary of the earlier conversation); Anthropic takes them as one field.
    const system = request.messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n\n');
    return safeFetch(endpoint(base, 'messages'), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model: request.modelId,
        system: system || undefined,
        messages: request.messages.filter((m) => m.role !== 'system').map((m) => ({ role: m.role, content: m.content })),
        max_tokens: request.maxTokens ?? DEFAULT_MAX_TOKENS,
        // Current models reject a non-default temperature, so only send one that was asked for.
        temperature: request.temperature,
        ...(stream ? { stream: true } : {}),
      }),
      signal: request.signal,
    }, apiKey);
  }

  async generate(request: ProviderGenerateRequest): Promise<ProviderResponse> {
    const apiKey = request.credential?.apiKey;
    if (!apiKey) throw statusError(401);

    const res = await this.send(request, apiKey, false);

    if (!res.ok) throw statusError(res.status);

    const data: any = await res.json();
    const content = (data.content || [])
      .filter((c: any) => c.type === 'text')
      .map((c: any) => c.text)
      .join('');

    return {
      content,
      modelId: request.modelId,
      usage: data.usage
        ? {
            promptTokens: data.usage.input_tokens,
            completionTokens: data.usage.output_tokens,
            totalTokens: data.usage.input_tokens + data.usage.output_tokens,
          }
        : undefined,
    };
  }

  async *stream(request: ProviderGenerateRequest): AsyncIterable<ProviderStreamChunk> {
    const apiKey = request.credential?.apiKey;
    if (!apiKey) throw statusError(401);

    const res = await this.send(request, apiKey, true);

    if (!res.ok || !res.body) throw statusError(res.status);

    for await (const data of sseData(res.body)) {
      const event = parseEvent(data);
      if (!event) continue;
      if (event.type === 'error') throw streamError(event.error);
      if (event.type === 'content_block_delta' && event.delta?.text) {
        yield { delta: event.delta.text, isComplete: false };
      } else if (event.type === 'message_stop') {
        break;
      }
    }

    yield { delta: '', isComplete: true };
  }

  getCapabilities(): ProviderCapabilities {
    return {
      supportsStreaming: true,
      supportsVision: true,
      supportsToolCalling: true,
    };
  }
}
