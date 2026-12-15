import {
  CreateMemoryManualSchema, EditAndApproveMemorySchema, MemoryScopeSchema, MemoryStatusSchema, MemoryTypeSchema,
  type Memory, type MemoryEvidence, type MemoryRevision, type MemoryScope, type Project,
} from '@espera/shared';

export interface MemoryEntry {
  memory: Memory;
  revisions: MemoryRevision[];
  evidence: MemoryEvidence[];
}

function revision(memory: Memory, previous: Memory | null, changeReason: string, actor: MemoryRevision['actor'] = 'user'): MemoryRevision {
  return {
    id: crypto.randomUUID(), memoryId: memory.id, actor, changeReason, createdAt: memory.updatedAt,
    previousStatus: previous?.status ?? null, newStatus: memory.status,
    previousCanonicalText: previous?.canonicalText ?? null, newCanonicalText: memory.canonicalText,
  };
}

export function seedMemories(project: Project): MemoryEntry[] {
  function example(predicate: string, type: Memory['type'], canonicalText: string, snippet: string,
    status: 'pending' | 'active', importance: number, scope: MemoryScope = 'shared', global = false): MemoryEntry {
    const id = `demo-${predicate}`;
    const createdAt = project.createdAt;
    const memory: Memory = {
      id, userId: project.userId, projectId: global ? null : project.id, subject: global ? '사용자' : project.name,
      predicate, type, canonicalText, valueJson: canonicalText, scope, importance, sensitivity: 'low', status,
      sourceKind: status === 'pending' ? 'inferred_from_conversation' : 'user_confirmed',
      confidence: status === 'pending' ? 0.86 : 1, validFrom: createdAt, validUntil: null, createdAt, updatedAt: createdAt,
    };
    const candidate = { ...memory, status: 'pending' as const };
    const revisions = [revision(candidate, null, '대화에서 기억 후보를 찾았습니다.', 'system')];
    if (status === 'active') revisions.unshift(revision(memory, candidate, '사용자가 승인했습니다.'));
    return { memory, revisions, evidence: [{ id: `ev-${id}`, memoryId: id, messageId: `msg-${id}`, snippet, createdAt }] };
  }
  return [
    example('focus-time', 'constraint', '평일 오전 9시부터 11시까지는 집중 시간으로 비워 둔다.',
      '아침 두 시간은 회의 없이 집중할 수 있게 해 줘.', 'pending', 5, 'shared', true),
    example('buffer', 'preference', '외부 미팅 사이에 이동 시간 30분을 둔다.',
      '밖에서 미팅이 연달아 있으면 중간에 30분 정도는 필요해.', 'pending', 3, 'agent:claude'),
    example('weekly-view', 'project', '일정 플래너의 첫 화면은 월요일부터 시작하는 주간 달력이다.',
      '첫 화면은 주간 보기로 정하자. 한 주는 월요일부터 시작하고.', 'active', 5),
    example('daily-summary', 'preference', '오늘의 일정은 시간순으로 정리하고 가장 중요한 일 세 가지를 먼저 보여 준다.',
      '매일 핵심 할 일 세 개부터 알려 주고 그 아래에 시간표를 보여 줘.', 'active', 4, 'shared', true),
  ];
}

const invalid = () => Response.json({ error: 'invalid_memory', message: '기억 내용이나 상태를 확인해 주세요.' }, { status: 400 });

function list(entries: MemoryEntry[], query: URLSearchParams): Response {
  const status = query.get('status');
  const type = query.get('type');
  const scope = query.get('scope');
  if ((status && !MemoryStatusSchema.safeParse(status).success) || (type && !MemoryTypeSchema.safeParse(type).success)
    || (scope && !MemoryScopeSchema.safeParse(scope).success)) return invalid();
  const history = query.get('view') === 'history';
  const project = query.get('projectId');
  const text = query.get('q')?.trim().slice(0, 200).toLowerCase();
  const sort = query.get('sort');
  const score = (m: Memory) => sort === 'updated' ? 0 : sort === 'confidence' ? m.confidence : m.importance;
  const rows = entries.map((entry) => entry.memory).filter((m) => {
    if (status ? m.status !== status : !history && m.status === 'deleted') return false;
    if (history && (m.status === 'pending' || m.status === 'active')) return false;
    if ((type && m.type !== type) || (scope && m.scope !== scope)) return false;
    if (project && m.projectId !== (project === 'global' ? null : project)) return false;
    return !text || [m.canonicalText, m.subject, m.predicate].some((s) => s.toLowerCase().includes(text));
  }).sort((a, b) => score(b) - score(a) || b.updatedAt.localeCompare(a.updatedAt));
  const offset = Math.max(0, Math.trunc(Number(query.get('offset')) || 0));
  const limit = Math.min(100, Math.max(1, Math.trunc(Number(query.get('limit')) || 50)));
  return Response.json({ memories: rows.slice(offset, offset + limit), hasMore: rows.length > offset + limit, offset, limit });
}

export function memoryRequest(entries: MemoryEntry[], projects: Project[], userId: string, method: string, url: URL, body: any): Response | null {
  const match = /^\/api\/memories(?:\/([^/]+)(?:\/(approve|edit-and-approve|reject|scope))?)?$/.exec(url.pathname);
  if (!match) return null;
  const [, id, action] = match;
  const now = new Date().toISOString();
  if (!id) {
    if (method === 'GET') return list(entries, url.searchParams);
    if (method !== 'POST') return null;
    const input = CreateMemoryManualSchema.safeParse(body);
    const scope = MemoryScopeSchema.safeParse(body?.scope ?? 'shared');
    const projectId = body?.projectId ?? null;
    if (!input.success || !scope.success || (projectId !== null && !projects.some((p) => p.id === projectId))) return invalid();
    const memory: Memory = {
      ...input.data, id: `memory_${crypto.randomUUID()}`, userId, projectId, scope: scope.data,
      valueJson: input.data.canonicalText, status: 'active', confidence: 1,
      createdAt: now, updatedAt: now, validFrom: now, validUntil: null,
    };
    entries.unshift({ memory, evidence: [], revisions: [revision(memory, null, '직접 추가한 기억')] });
    return Response.json({ memory }, { status: 201 });
  }
  if (action && method !== (action === 'scope' ? 'PATCH' : 'POST')) return null;
  if (!action && !['GET', 'DELETE', 'PATCH', 'PUT'].includes(method)) return null;
  const entry = entries.find((e) => e.memory.id === id);
  if (!entry) return Response.json({ error: 'memory_not_found' }, { status: 404 });
  if (method === 'GET') return Response.json(entry);

  const previous = entry.memory;
  const memory = { ...previous, updatedAt: now };
  let reason: string;
  if (method === 'DELETE') {
    if (url.searchParams.get('mode') === 'hard') {
      entries.splice(entries.indexOf(entry), 1);
      return Response.json({ success: true, mode: 'hard' });
    }
    if (previous.status === 'deleted') return Response.json({ success: true, mode: 'soft', memory: previous });
    memory.status = 'deleted';
    reason = '기억 보관';
  } else if (action === 'reject') {
    if (previous.status === 'rejected') return Response.json({ memory: previous });
    if (previous.status !== 'pending') return invalid();
    memory.status = 'rejected';
    reason = typeof body?.reason === 'string' ? body.reason : '기억 거절';
  } else {
    if (previous.status !== 'active' && previous.status !== 'pending') return invalid();
    const scope = MemoryScopeSchema.safeParse(action === 'scope' ? body?.scope : body?.scope ?? previous.scope);
    if (!scope.success) return invalid();
    memory.scope = scope.data;
    if (action === 'scope') {
      if (memory.scope === previous.scope) return Response.json({ memory: previous });
      reason = `공개 범위 변경: ${previous.scope} → ${memory.scope}`;
    } else if (action === 'approve') {
      if (previous.status === 'active') return Response.json({ memory: previous });
      memory.status = 'active';
      reason = typeof body?.changeReason === 'string' ? body.changeReason : '기억 승인';
    } else if (action === 'edit-and-approve') {
      const edit = EditAndApproveMemorySchema.safeParse({ action: 'edit_and_approve', changeReason: '수정 후 승인', ...body });
      if (!edit.success) return invalid();
      const { canonicalText, importance, type, changeReason } = edit.data;
      memory.canonicalText = memory.valueJson = canonicalText;
      memory.importance = importance ?? previous.importance;
      memory.type = type ?? previous.type;
      memory.status = 'active';
      reason = changeReason;
    } else {
      const edit = CreateMemoryManualSchema.safeParse({ ...previous, ...body });
      if (!edit.success) return invalid();
      Object.assign(memory, edit.data, { valueJson: edit.data.canonicalText });
      reason = '기억 수정';
    }
  }
  entry.memory = memory;
  entry.revisions.unshift(revision(memory, previous, reason));
  return Response.json(method === 'DELETE' ? { success: true, mode: 'soft', memory } : { memory });
}
