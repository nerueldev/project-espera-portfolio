import { Hono } from 'hono';
import {
  ApproveMemorySchema,
  CreateMemoryManualSchema,
  DeleteMemorySchema,
  EditAndApproveMemorySchema,
  MemoryScopeSchema,
  RejectMemorySchema,
} from '@espera/shared';
import type { D1Database } from '../db/d1-interface.js';
import { MemoryRepository } from '../db/repositories/memory.repo.js';
import { UserRepository } from '../db/repositories/user.repo.js';
import { requestUserId } from '../auth/service.js';
import { indexMemory, removeMemoryVector, type AiEnv } from '../agents/ai.js';

const OptionalMemoryScopeSchema = MemoryScopeSchema.optional();

export function createMemoryRoutes(db: D1Database, ai: AiEnv = {}) {
  const router = new Hono();
  const memoryRepo = new MemoryRepository(db);
  const userRepo = new UserRepository(db);

  // GET /api/memories (list with filters)
  router.get('/', async (c) => {
    const userId = requestUserId(c);
    const statusRaw = c.req.query('status');
    const typeRaw = c.req.query('type');
    const statuses = ['pending','active','superseded','retracted','rejected','expired','deleted'];
    const types = ['fact','preference','constraint','goal','project','relationship'];
    if (statusRaw && !statuses.includes(statusRaw)) return c.json({ error: 'Invalid memory status' }, 400);
    if (typeRaw && !types.includes(typeRaw)) return c.json({ error: 'Invalid memory type' }, 400);
    const projectParam = c.req.query('projectId');
    const projectId = projectParam === 'global' ? null : projectParam;
    const limit = Math.min(Math.max(Number(c.req.query('limit')) || 50, 1), 100);
    const offset = Math.max(Number(c.req.query('offset')) || 0, 0);
    const sortRaw = c.req.query('sort');
    const sort = sortRaw === 'confidence' || sortRaw === 'updated' ? sortRaw : 'importance';
    const query = (c.req.query('q') || '').trim().slice(0, 200);
    const scopeRaw = c.req.query('scope');
    if (scopeRaw && !MemoryScopeSchema.safeParse(scopeRaw).success) return c.json({ error: 'Invalid memory scope' }, 400);

    const rows = await memoryRepo.getMemories(userId, { status: statusRaw as any, type: typeRaw as any, ...(projectParam !== undefined ? { projectId } : {}), query, limit: limit + 1, offset, sort, history: c.req.query('view') === 'history', ...(scopeRaw ? { scopes: [scopeRaw] } : {}) });

    return c.json({ memories: rows.slice(0, limit), hasMore: rows.length > limit, offset, limit });
  });

  // POST /api/memories (create manual memory directly as active)
  router.post('/', async (c) => {
    const userId = requestUserId(c);
    const raw = await c.req.json<{ scope?: unknown }>();
    const parsed = CreateMemoryManualSchema.safeParse(raw);
    if (!parsed.success) {
      return c.json({ error: 'Validation failed', details: parsed.error.flatten() }, 400);
    }
    const scope = OptionalMemoryScopeSchema.safeParse(raw.scope);
    if (!scope.success) return c.json({ error: 'Invalid memory scope' }, 400);

    await userRepo.ensureUser(userId, 'Espera User');
    const created = await memoryRepo.createCandidate({
      userId,
      type: parsed.data.type,
      subject: parsed.data.subject,
      predicate: parsed.data.predicate,
      valueJson: parsed.data.canonicalText,
      canonicalText: parsed.data.canonicalText,
      importance: parsed.data.importance,
      sensitivity: parsed.data.sensitivity,
      sourceKind: parsed.data.sourceKind,
      scope: scope.data,
    });

    // Manually created memories are immediately activated
    const activated = await memoryRepo.approveMemory(created.id, userId, 'Manually created by user', 'user');
    await indexMemory(ai, activated);
    return c.json({ memory: activated }, 201);
  });

  // GET /api/memories/:id (details with revisions and evidence)
  router.get('/:id', async (c) => {
    const userId = requestUserId(c);
    const id = c.req.param('id');
    const memory = await memoryRepo.getMemoryById(id, userId);
    if (!memory) {
      return c.json({ error: 'Memory not found' }, 404);
    }

    const revisions = await memoryRepo.getRevisions(id, userId);
    const evidence = await memoryRepo.getEvidence(id, userId);

    return c.json({ memory, revisions, evidence });
  });

  // POST /api/memories/:id/approve
  router.post('/:id/approve', async (c) => {
    const userId = requestUserId(c);
    const id = c.req.param('id');
    const raw = await c.req.json<{ scope?: unknown } | null>().catch(() => null);
    const parsed = ApproveMemorySchema.safeParse(raw);
    const reason = parsed.success ? parsed.data.changeReason : 'Approved by user';
    const scope = OptionalMemoryScopeSchema.safeParse(raw?.scope);
    if (!scope.success) return c.json({ error: 'Invalid memory scope' }, 400);

    try {
      const updated = await memoryRepo.approveMemory(id, userId, reason, 'user', scope.data);
      await indexMemory(ai, updated);
      return c.json({ memory: updated });
    } catch (err: any) {
      return c.json({ error: err.message }, 400);
    }
  });

  // POST /api/memories/:id/edit-and-approve
  router.post('/:id/edit-and-approve', async (c) => {
    const userId = requestUserId(c);
    const id = c.req.param('id');
    const raw = await c.req.json<{ scope?: unknown }>();
    const parsed = EditAndApproveMemorySchema.safeParse(raw);
    if (!parsed.success) {
      return c.json({ error: 'Validation failed', details: parsed.error.flatten() }, 400);
    }
    const scope = OptionalMemoryScopeSchema.safeParse(raw.scope);
    if (!scope.success) return c.json({ error: 'Invalid memory scope' }, 400);

    try {
      const updated = await memoryRepo.editAndApproveMemory(
        id,
        userId,
        {
          canonicalText: parsed.data.canonicalText,
          importance: parsed.data.importance,
          type: parsed.data.type,
          changeReason: parsed.data.changeReason,
          scope: scope.data,
        },
        'user'
      );
      await indexMemory(ai, updated);
      return c.json({ memory: updated });
    } catch (err: any) {
      return c.json({ error: err.message }, 400);
    }
  });

  // POST /api/memories/:id/reject
  router.post('/:id/reject', async (c) => {
    const userId = requestUserId(c);
    const id = c.req.param('id');
    const raw = await c.req.json().catch(() => ({}));
    const parsed = RejectMemorySchema.safeParse(raw);
    const reason = parsed.success ? parsed.data.reason : 'Rejected by user';

    try {
      const updated = await memoryRepo.rejectMemory(id, userId, reason, 'user');
      return c.json({ memory: updated });
    } catch (err: any) {
      return c.json({ error: err.message }, 400);
    }
  });

  // PATCH /api/memories/:id/scope — share with every AI or keep private to one.
  router.patch('/:id/scope', async (c) => {
    const userId = requestUserId(c);
    const id = c.req.param('id');
    const raw = await c.req.json().catch(() => ({}));
    const scope = MemoryScopeSchema.safeParse((raw as any)?.scope);
    if (!scope.success) return c.json({ error: 'Invalid memory scope' }, 400);
    const updated = await memoryRepo.setScope(id, userId, scope.data, typeof (raw as any)?.reason === 'string' ? (raw as any).reason.slice(0, 300) : undefined);
    if (!updated) return c.json({ error: 'Memory not found' }, 404);
    await indexMemory(ai, updated);
    return c.json({ memory: updated });
  });

  // DELETE /api/memories/:id
  router.delete('/:id', async (c) => {
    const userId = requestUserId(c);
    const id = c.req.param('id');
    const mode = c.req.query('mode') || 'soft';

    try {
      if (mode === 'hard') {
        const deleted = await memoryRepo.hardDeleteMemory(id, userId);
        if (!deleted) return c.json({ error: 'Memory not found' }, 404);
        await removeMemoryVector(ai, id);
        return c.json({ success: true, mode: 'hard' });
      } else {
        const updated = await memoryRepo.softDeleteMemory(id, userId, 'Soft deleted by user', 'user');
        await removeMemoryVector(ai, id);
        return c.json({ success: true, mode: 'soft', memory: updated });
      }
    } catch (err: any) {
      return c.json({ error: err.message }, 400);
    }
  });

  return router;
}
