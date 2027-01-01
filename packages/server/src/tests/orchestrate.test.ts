import { describe, expect, it } from 'vitest';
import { parseDelegations, orchestrationSection, lastAssistantText, workCwd } from '../agents/orchestrate.js';

const base = { conductor: 'claude' as const, participants: ['claude', 'gpt', 'gemini'] as Array<'claude' | 'gpt' | 'gemini'>, allowWork: true };

describe('orchestrate delegation parsing', () => {
  it('accepts mixed case and whitespace, ignoring unrelated metadata', () => {
    const input = '<delegate TO = " GPT "\n KIND="work" repo = "espera" data-to="gemini">review</delegate>';
    expect(parseDelegations(input, base)).toEqual({
      delegations: [{ agent: 'gpt', kind: 'work', repo: 'espera', task: 'review' }],
      dropped: [],
    });
  });
  it('requires the actual recipient attribute', () => {
    const result = parseDelegations('<delegate data-to="gpt">review</delegate>', base);
    expect(result.delegations).toEqual([]);
    expect(result.dropped).toHaveLength(1);
  });
  it('reads chat and work delegations', () => {
    const { delegations, dropped } = parseDelegations('계획입니다.\n<delegate to="gpt">요약해 줘</delegate>\n<delegate to="제미나이" kind="work" repo="espera">테스트 고쳐 줘</delegate>', base);
    expect(dropped).toEqual([]);
    expect(delegations).toEqual([
      { agent: 'gpt', kind: 'chat', task: '요약해 줘', repo: null },
      { agent: 'gemini', kind: 'work', task: '테스트 고쳐 줘', repo: 'espera' },
    ]);
  });
  it('refuses self-delegation, non-participants and unknown targets', () => {
    const { delegations, dropped } = parseDelegations('<delegate to="claude">x</delegate><delegate to="gemini">y</delegate><delegate to="bob">z</delegate>', { ...base, participants: ['claude', 'gpt'] });
    expect(delegations).toEqual([]);
    expect(dropped).toHaveLength(3);
  });
  it('merges several tasks for one AI and downgrades work when the room forbids it', () => {
    const { delegations, dropped } = parseDelegations('<delegate to="gpt" kind="work">a</delegate><delegate to="gpt">b</delegate>', { ...base, allowWork: false });
    expect(delegations).toEqual([{ agent: 'gpt', kind: 'chat', task: 'a\n\nb', repo: null }]);
    expect(dropped).toHaveLength(1);
  });
  it('never lets a repo attribute escape the work root', () => {
    for (const repo of ['../etc', '.ssh', 'a/b', '/root']) {
      const { delegations } = parseDelegations(`<delegate to="gpt" kind="work" repo="${repo}">x</delegate>`, base);
      expect(delegations[0].repo).toBeNull();
      expect(workCwd(delegations[0].repo)).toBe('/home/espera/work');
    }
  });
  it('tells each role what it may do', () => {
    const args = { self: 'claude' as const, conductor: 'claude' as const, participants: base.participants, allowWork: false, round: 1, maxRounds: 3 };
    expect(orchestrationSection({ ...args, role: 'conductor' })).toContain('작업 모드(파일 수정·명령 실행) 위임이 꺼져');
    expect(orchestrationSection({ ...args, role: 'final' })).toContain('더 이상 위임하지 마세요');
    expect(orchestrationSection({ ...args, self: 'gpt', role: 'worker' })).toContain('<delegate>를 쓰지 마세요');
  });
  it('takes the last assistant message of a work timeline', () => {
    expect(lastAssistantText([{ type: 'assistant_message', text: 'first' }, { type: 'tool_call' }, { type: 'assistant_message', text: ' done ' }])).toBe('done');
  });
});
