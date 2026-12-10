/**
 * 守护进程路由（节点域）：翻译节点列表、启用状态与优先级更新。
 * 由 routes.ts 的 registerRoutes 调用，行为与原内嵌实现保持一致。
 */

import type { FastifyInstance } from 'fastify';
import type { Storage } from '../../infrastructure/storage/storage.js';

export interface NodesRouteDeps {
  app: FastifyInstance;
  storage: Storage;
  sanitizeName: (value: unknown) => string;
}

export function registerNodesRoutes({ app, storage, sanitizeName }: NodesRouteDeps): void {
  app.get('/nodes', async () => storage.db.prepare('SELECT * FROM nodes ORDER BY priority DESC, id ASC').all());

  app.post('/nodes/:id/enabled', async (req) => {
    const id = sanitizeName((req.params as { id?: unknown }).id);
    const body = (req.body ?? null) as { enabled?: unknown; priority?: unknown } | null;
    storage.db.prepare('UPDATE nodes SET enabled=? WHERE id=?').run(body?.enabled ? 1 : 0, id);
    return { ok: true };
  });

  app.post('/nodes/:id', async (req) => {
    const id = sanitizeName((req.params as { id?: unknown }).id);
    const body = (req.body ?? null) as { enabled?: unknown; priority?: unknown } | null;
    const fields: string[] = [];
    const vals: (string | number)[] = [];
    if (body?.enabled !== undefined) { fields.push('enabled=?'); vals.push(body.enabled ? 1 : 0); }
    if (body?.priority !== undefined) { fields.push('priority=?'); vals.push(Number(body.priority)); }
    if (fields.length) {
      vals.push(id);
      storage.db.prepare(`UPDATE nodes SET ${fields.join(',')} WHERE id=?`).run(...vals);
    }
    return { ok: true };
  });
}
