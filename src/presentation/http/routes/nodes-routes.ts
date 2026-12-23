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
  app.get('/nodes', { schema: { tags: ['翻译节点'], summary: '查询翻译节点列表', description: '按 priority DESC, id ASC 排序；含启用状态、优先级、熔断与冷却信息。' } }, async () => listNodes(storage.db));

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

  const updateNodeSchema = {
    tags: ['翻译节点'],
    summary: '更新翻译节点（启用状态/优先级）',
    description: '请求体仅允许 enabled（布尔）与/或 priority（安全整数），至少一个；不转换类型，未知字段拒绝。成功返回 {ok:true,node}，节点不存在 404，非法体 400。配置在后续调度读取时生效。',
    params: { type: 'object', required: ['id'], properties: { id: { type: 'string', description: '翻译节点 ID（规范名）' } } },
  };
  // 旧入口保留兼容，但不再绕过 enabled/priority 校验，也不再忽略同请求携带的 priority。
  app.post('/nodes/:id/enabled', { schema: updateNodeSchema }, updateNode);
  app.post('/nodes/:id', { schema: { ...updateNodeSchema, summary: '更新翻译节点（兼容路径）' } }, updateNode);
}
