/**
 * 守护进程路由（节点域）：翻译节点列表、启用状态与优先级更新。
 * 由 routes.ts 的 registerRoutes 调用，行为与原内嵌实现保持一致。
 */

import type { FastifyInstance } from 'fastify';
import type { Storage } from '../../infrastructure/storage/storage.js';
import { listNodes, setNodeEnabled, updateNodeFields } from '../../infrastructure/storage/repositories/nodes.js';

export interface NodesRouteDeps {
  app: FastifyInstance;
  storage: Storage;
  sanitizeName: (value: unknown) => string;
}

export function registerNodesRoutes({ app, storage, sanitizeName }: NodesRouteDeps): void {
  app.get('/nodes', async () => listNodes(storage.db));

  app.post('/nodes/:id/enabled', { schema: { body: { type: 'object', properties: { enabled: { type: 'boolean' }, priority: { type: 'number' } }, additionalProperties: false } } }, async (req) => {
    const id = sanitizeName((req.params as { id?: unknown }).id);
    const body = (req.body ?? null) as { enabled?: unknown; priority?: unknown } | null;
    setNodeEnabled(storage.db, id, body?.enabled ? 1 : 0);
    return { ok: true };
  });

  app.post('/nodes/:id', { schema: { body: { type: 'object', properties: { enabled: { type: 'boolean' }, priority: { type: 'number' } }, additionalProperties: false } } }, async (req) => {
    const id = sanitizeName((req.params as { id?: unknown }).id);
    const body = (req.body ?? null) as { enabled?: unknown; priority?: unknown } | null;
    updateNodeFields(storage.db, id, {
      ...(body?.enabled !== undefined ? { enabled: body.enabled ? 1 : 0 } : {}),
      ...(body?.priority !== undefined ? { priority: Number(body.priority) } : {}),
    });
    return { ok: true };
  });
}
