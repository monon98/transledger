/**
 * 守护进程路由（节点域）：翻译节点列表、启用状态与优先级更新。
 * 新旧写入口共用同一严格校验与更新逻辑；版本内不自动生效，下次开始翻译读取节点配置时生效。
 */

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Storage } from '../../../infrastructure/storage/storage.js';
import { listNodes, getNode, updateNodeFields } from '../../../infrastructure/storage/repositories/nodes.js';
import { parseNodePatch } from '../../../domain/nodes/node-update.js';

export interface NodesRouteDeps {
  app: FastifyInstance;
  storage: Storage;
  sanitizeName: (value: unknown) => string;
}

export function registerNodesRoutes({ app, storage, sanitizeName }: NodesRouteDeps): void {
  app.get('/nodes', async () => listNodes(storage.db));

  const updateNode = async (req: FastifyRequest, reply: FastifyReply) => {
    const parsed = parseNodePatch(req.body);
    if (!parsed.ok) {
      reply.code(400);
      return { error: parsed.error };
    }
    const id = sanitizeName((req.params as { id?: unknown }).id);
    if (!id) {
      reply.code(404);
      return { error: 'node not found' };
    }
    try {
      if (!getNode(storage.db, id)) {
        reply.code(404);
        return { error: 'node not found' };
      }
      const fields: { enabled?: number; priority?: number } = {};
      if (parsed.value.enabled !== undefined) fields.enabled = parsed.value.enabled ? 1 : 0;
      if (parsed.value.priority !== undefined) fields.priority = parsed.value.priority;
      const changed = updateNodeFields(storage.db, id, fields);
      const updated = getNode(storage.db, id);
      if (changed === 0 || !updated) {
        reply.code(404);
        return { error: 'node not found' };
      }
      return { ok: true, node: updated };
    } catch (e) {
      try { req.log.error({ err: e, nodeId: id }, 'failed to update translation node'); } catch (_) { /* 日志不可用时仍返回稳定错误 */ }
      reply.code(500);
      return { error: 'failed to update node' };
    }
  };

  // 旧入口保留兼容，但不再绕过 enabled/priority 校验，也不再忽略同请求携带的 priority。
  app.post('/nodes/:id/enabled', updateNode);
  app.post('/nodes/:id', updateNode);
}
