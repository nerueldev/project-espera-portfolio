import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const engineKey = 'espera_demo_engine_v1';
const supportKey = 'espera_demo_support_v1';
const direct = { mode: 'direct', participants: ['gpt'] };
const denied = () => { throw new DOMException('Blocked', 'SecurityError'); };

function mockStorage() {
  const items = new Map<string, string>();
  return {
    get length() { return items.size; },
    key: (index: number) => [...items.keys()][index] ?? null,
    getItem: vi.fn((key: string) => items.get(key) ?? null),
    setItem: vi.fn((key: string, value: string) => { items.set(key, value); }),
    removeItem: vi.fn((key: string) => { items.delete(key); }),
    clear: () => items.clear(),
  } satisfies Storage;
}

let storage: ReturnType<typeof mockStorage>;
let handle: typeof import('../demo/transport.js').handle;

beforeEach(async () => {
  vi.resetModules();
  storage = mockStorage();
  vi.stubGlobal('localStorage', storage);
  vi.stubGlobal('location', { pathname: '/demo/', search: '?lang=en', replace: vi.fn(), reload: vi.fn() });
  vi.stubEnv('MODE', 'demo');
  ({ handle } = await import('../demo/transport.js'));
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

function request(path: string, method = 'GET', body?: unknown) {
  const response = handle(method, new URL(`/api/${path}`, 'https://demo.example'), body);
  expect(response.ok).toBe(true);
  return response.json();
}

describe('demo storage', () => {
  it('recovers from broken JSON and invalid rows without losing live rooms, jobs or stream events', async () => {
    const { subscribe } = await import('../demo/engine.js');
    vi.useFakeTimers();
    storage.setItem(engineKey, '{');
    expect(await request('rooms')).toEqual({ rooms: [] });
    const { room } = await request('rooms', 'POST', direct);
    await request(`rooms/${room.id}/turns`, 'POST', { content: 'Hello' });
    const { agentId } = await request('work', 'POST', { agentKey: 'claude', prompt: 'Review', cwd: '/demo' });
    const data = JSON.parse(storage.getItem(engineKey)!);
    const [thread] = data.threads;
    const [job] = data.jobs;
    data.threads.unshift(null, { ...thread, history: [null] }, { ...thread, turn: { ...thread.turn, replies: [] } });
    data.jobs.unshift({}, { ...job, assignments: [] }, { ...job, assignments: [{ ...job.assignments[0], start: -1e25 }] });
    storage.setItem(engineKey, JSON.stringify(data));

    expect((await request('rooms')).rooms).toEqual([expect.objectContaining({ id: room.id })]);
    expect((await request('work')).agents).toEqual([expect.objectContaining({ id: agentId })]);
    const emit = vi.fn();
    const stop = subscribe(`/api/rooms/${room.id}/stream`, emit);
    try {
      const messageId = thread.turn.replies[0].id;
      expect(emit).toHaveBeenCalledWith('turn.snapshot', expect.objectContaining({ messageId }));
      vi.advanceTimersByTime(1500);
      expect(emit).toHaveBeenCalledWith('turn.delta', expect.objectContaining({ runId: messageId }));
      expect(emit).toHaveBeenCalledWith('turn.done', expect.objectContaining({ messageId, status: 'ok' }));
    } finally { stop(); }
  });

  it('repairs missing profile snapshots and skips corrupt entries alongside valid edits', async () => {
    const { hasFocusTime } = await import('../demo/support.js');
    await request('agents/gpt', 'PATCH', { displayName: 'Planner' });
    await request('memories/demo-focus-time/approve', 'POST');
    const data = JSON.parse(storage.getItem(supportKey)!);
    data.profiles.agents = [null, {}, data.profiles.agents[0]];
    data.profiles.personas = [{ snapshot: null }];
    data.memories.unshift(null, { memory: {} }, { ...data.memories[0], revisions: [null] });
    data.projects.unshift(null, {});
    storage.setItem(supportKey, JSON.stringify(data));

    expect((await request('agents')).agents).toHaveLength(3);
    expect((await request('agents/gpt')).agent.displayName).toBe('Planner');
    expect((await request('persona')).persona.name).toBe('Espera');
    expect((await request('projects')).projects).toHaveLength(1);
    expect((await request('memories?q=11')).memories).toHaveLength(1);
    expect(hasFocusTime()).toBe(true);
    await request('memories/demo-focus-time/scope', 'PATCH', { scope: 'agent:claude' });
    expect(hasFocusTime()).toBe(false);
  });

  it('restores examples for unreadable lists but respects intentionally emptied lists', async () => {
    storage.setItem(supportKey, JSON.stringify({ profiles: { agents: [null], personas: [{}] }, projects: [null], memories: [{}] }));
    expect((await request('projects')).projects).toHaveLength(1);
    expect((await request('memories/demo-focus-time')).memory.status).toBe('pending');
    storage.setItem(supportKey, JSON.stringify({ projects: [], memories: [] }));
    expect((await request('projects')).projects).toEqual([]);
    expect((await request('memories')).memories).toEqual([]);
  });

  it('keeps both stores usable in memory and resets even if the localStorage getter throws', async () => {
    const { isDemoStorageVolatile, subscribeDemoStorage } = await import('../demo/storage.js');
    const { resetDemo } = await import('../demo/reset.js');
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, get: denied });
    const changes = vi.fn();
    const unsubscribe = subscribeDemoStorage(changes);
    const { room } = await request('rooms', 'POST', direct);
    await request('agents/gpt', 'PATCH', { displayName: 'Temporary' });
    expect((await request(`rooms/${room.id}`)).room).toEqual(room);
    expect((await request('agents/gpt')).agent.displayName).toBe('Temporary');
    expect(isDemoStorageVolatile()).toBe(true);
    expect(changes).toHaveBeenCalledTimes(1);
    unsubscribe();
    resetDemo();
    expect(location.replace).toHaveBeenCalledWith('#/rooms');
    expect(location.reload).toHaveBeenCalledOnce();
    expect((await request('rooms')).rooms).toEqual([]);
    expect((await request('agents/gpt')).agent.displayName).toBe('GPT');
  });

  it('retains unsaved changes across a failed write and retries on the next edit', async () => {
    const { isDemoStorageVolatile } = await import('../demo/storage.js');
    storage.setItem.mockImplementationOnce(denied);
    await request('rooms', 'POST', direct);
    expect(isDemoStorageVolatile()).toBe(true);
    expect((await request('rooms')).rooms).toHaveLength(1);
    await request('rooms', 'POST', direct);
    expect(isDemoStorageVolatile()).toBe(false);
    expect(JSON.parse(storage.getItem(engineKey)!).threads).toHaveLength(2);
  });

  it('continues reset after a failed removal and preserves non-demo keys', async () => {
    const { resetDemo } = await import('../demo/reset.js');
    storage.setItem('espera_language', 'en');
    storage.setItem(engineKey, 'broken');
    storage.setItem(supportKey, 'broken');
    storage.setItem('espera_demo_reply_style', 'parallel');
    storage.removeItem.mockImplementationOnce(denied);
    resetDemo();
    expect(storage.getItem(engineKey)).toBeNull();
    expect(storage.getItem(supportKey)).toBeNull();
    expect(storage.getItem('espera_language')).toBe('en');
    expect(location.reload).toHaveBeenCalledOnce();
  });
});
