import type { Memory } from '@espera/shared';
import type { LLMProvider } from '../providers/types.js';

/** Minimal shapes of the Workers AI and Vectorize bindings (both optional). */
export interface WorkersAI { run(model: string, input: Record<string, unknown>): Promise<any> }
export interface VectorizeIndex {
  upsert(vectors: Array<{ id: string; values: number[]; metadata?: Record<string, string> }>): Promise<unknown>;
  deleteByIds(ids: string[]): Promise<unknown>;
  query(vector: number[], options: { topK: number; filter?: Record<string, unknown>; returnMetadata?: boolean | string }): Promise<{ matches: Array<{ id: string; score: number }> }>;
}

export interface AiEnv {
  AI?: WorkersAI;
  VECTORIZE?: VectorizeIndex;
  ESPERA_EMBEDDING_MODEL?: string;
  ESPERA_EXTRACTION_MODEL?: string;
}

async function embed(env: AiEnv, texts: string[]): Promise<number[][] | null> {
  if (!env.AI || !env.ESPERA_EMBEDDING_MODEL) return null;
  const out = await env.AI.run(env.ESPERA_EMBEDDING_MODEL, { text: texts });
  return Array.isArray(out?.data) ? out.data : null;
}

/** Vectorize is a secondary index (ADR-005): failures never block D1 writes. */
export async function indexMemory(env: AiEnv, memory: Memory): Promise<void> {
  if (!env.VECTORIZE) return;
  try {
    if (memory.status !== 'active') { await env.VECTORIZE.deleteByIds([memory.id]); return; }
    const vectors = await embed(env, [memory.canonicalText]);
    if (!vectors?.[0]) return;
    await env.VECTORIZE.upsert([{ id: memory.id, values: vectors[0], metadata: { userId: memory.userId, scope: memory.scope ?? 'shared' } }]);
  } catch (error) {
    console.error('[vectorize] index failed', error instanceof Error ? error.name : 'unknown');
  }
}

/** Indexes many active memories at once (backup restore). */
export async function indexMemories(env: AiEnv, memories: Array<Pick<Memory, 'id' | 'canonicalText' | 'scope' | 'userId'>>): Promise<void> {
  if (!env.VECTORIZE) return;
  for (let start = 0; start < memories.length; start += 50) {
    const batch = memories.slice(start, start + 50);
    try {
      const vectors = await embed(env, batch.map((m) => m.canonicalText));
      const rows = batch.flatMap((m, i) => (vectors?.[i] ? [{ id: m.id, values: vectors[i], metadata: { userId: m.userId, scope: m.scope ?? 'shared' } }] : []));
      if (rows.length) await env.VECTORIZE.upsert(rows);
    } catch (error) {
      console.error('[vectorize] index failed', error instanceof Error ? error.name : 'unknown');
    }
  }
}

export async function removeMemoryVector(env: AiEnv, id: string): Promise<void> {
  if (!env.VECTORIZE) return;
  try { await env.VECTORIZE.deleteByIds([id]); } catch { /* secondary index */ }
}

/** Account deletion: unlike a single removal, a failure here is reported so nothing is left behind silently. */
export async function removeMemoryVectors(env: AiEnv, ids: string[]): Promise<void> {
  if (!env.VECTORIZE) return;
  for (let start = 0; start < ids.length; start += 100) await env.VECTORIZE.deleteByIds(ids.slice(start, start + 100));
}

/** Semantic scores for memories this user owns; callers still filter by scope from D1. */
export async function semanticScores(env: AiEnv, userId: string, query: string): Promise<Record<string, number>> {
  if (!env.VECTORIZE || !query.trim()) return {};
  try {
    const vectors = await embed(env, [query.slice(0, 2000)]);
    if (!vectors?.[0]) return {};
    const result = await env.VECTORIZE.query(vectors[0], { topK: 20, filter: { userId } });
    return Object.fromEntries(result.matches.map((m) => [m.id, m.score]));
  } catch {
    return {};
  }
}

/** Adapts Workers AI to the 1.0 provider interface so the existing extractor can run without API keys. */
export function workersAiProvider(env: AiEnv): LLMProvider | null {
  if (!env.AI || !env.ESPERA_EXTRACTION_MODEL) return null;
  const ai = env.AI;
  const model = env.ESPERA_EXTRACTION_MODEL;
  return {
    id: 'workers-ai',
    name: 'Workers AI',
    async listModels() { return [{ id: model, name: model, contextWindow: 0, supportsStreaming: false }]; },
    async validateCredential() { return true; },
    async generate(request) {
      const out = await ai.run(model, { messages: request.messages, temperature: request.temperature ?? 0.1, max_tokens: 1024 });
      return { content: typeof out?.response === 'string' ? out.response : JSON.stringify(out?.response ?? ''), modelId: model };
    },
    async *stream() { throw new Error('not supported'); },
    getCapabilities() { return { supportsStreaming: false, supportsVision: false, supportsToolCalling: false }; },
  } as LLMProvider;
}
