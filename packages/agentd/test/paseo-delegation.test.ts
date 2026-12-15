import { describe, expect, it, vi } from 'vitest';
import { PaseoBridge } from '../src/paseo.js';

const delegationId = 'msg_01234567-89ab-4def-8123-456789abcdef';
const input = { provider: 'codex', model: 'm1', agentKey: 'dev', cwd: '/repo', prompt: 'Review' };
const labels = { source: 'espera', agent: 'dev', esperaDelegationId: delegationId };

function fakePaseo() {
  const bridge = new PaseoBridge({ url: 'unused', password: null, exec: vi.fn() });
  const agents = { create: vi.fn().mockResolvedValue({ id: 'a' }), list: vi.fn() };
  Object.assign(bridge, {
    connection: { daemon: { getConnectionState: () => ({ status: 'connected' }) }, api: { agents } },
  });
  return { bridge, agents };
}

function page(agents: object[], nextCursor: string | null = null) {
  return { entries: agents.map(agent => ({ agent })), pageInfo: { hasMore: nextCursor !== null, nextCursor } };
}

describe('Paseo delegation recovery', () => {
  it('recovers a created agent by its persisted labels after a lost reply', async () => {
    const { bridge, agents } = fakePaseo();
    await bridge.rpc('work.create', { ...input, delegationId });
    const created = agents.create.mock.calls[0][0];
    expect(created.labels).toEqual(labels);
    agents.list.mockResolvedValueOnce(page([], 'next')).mockResolvedValueOnce(page([{ id: 'a', labels: created.labels }]));
    expect(await bridge.rpc('work.findDelegation', { delegationId })).toEqual({ agentId: 'a' });
    expect(agents.list.mock.calls[0][0].filter.labels).toEqual({ source: 'espera', esperaDelegationId: delegationId });
    expect(agents.list.mock.calls[1][0].page.cursor).toBe('next');
    expect(agents.create).toHaveBeenCalledTimes(1);
  });

  it('preserves the original create contract when delegationId is omitted', async () => {
    const { bridge, agents } = fakePaseo();
    expect(await bridge.rpc('work.create', input)).toEqual({ agentId: 'a' });
    expect(agents.create.mock.calls[0][0].labels).toStrictEqual({ source: 'espera', agent: 'dev' });
  });

  it('requires both exact labels even if the directory returns unrelated agents', async () => {
    const { bridge, agents } = fakePaseo();
    agents.list.mockResolvedValue(page([
      { id: 'a', title: delegationId },
      { id: 'b', labels: { ...labels, source: 'Espera' } },
      { id: 'c', labels: { ...labels, esperaDelegationId: delegationId + '-extra' } },
    ]));
    expect(await bridge.rpc('work.findDelegation', { delegationId })).toEqual({ agentId: null });
  });

  it('rejects distinct matches across pages', async () => {
    const { bridge, agents } = fakePaseo();
    agents.list.mockResolvedValueOnce(page([{ id: 'a', labels }], 'next')).mockResolvedValueOnce(page([{ id: 'b', labels }]));
    await expect(bridge.rpc('work.findDelegation', { delegationId })).rejects.toThrow(/ambiguous/i);
  });

  it('fails rather than returning a partial result when pagination never ends', async () => {
    const { bridge, agents } = fakePaseo();
    let count = 0;
    agents.list.mockImplementation(() => page([{ id: 'a', labels }], String(++count)));
    await expect(bridge.rpc('work.findDelegation', { delegationId })).rejects.toThrow(/incomplete/i);
    expect(count).toBe(10);
  });

  it('rejects malformed IDs before calling Paseo and requires an ID for lookup', async () => {
    const { bridge, agents } = fakePaseo();
    for (const id of [null, 42, '', 'msg_bad', delegationId.slice(4), delegationId + ' ']) {
      await expect(bridge.rpc('work.create', { ...input, delegationId: id })).rejects.toThrow(/delegationId/);
      await expect(bridge.rpc('work.findDelegation', { delegationId: id })).rejects.toThrow(/delegationId/);
    }
    await expect(bridge.rpc('work.findDelegation', {})).rejects.toThrow(/delegationId/);
    expect(agents.create).not.toHaveBeenCalled();
    expect(agents.list).not.toHaveBeenCalled();
  });
});
