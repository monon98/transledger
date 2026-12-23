/**
 * 守护进程路由（账本域·查询）：按任务整表/分页拉取与最近记录。分页时支持关键词/状态/正则筛选。
 * 由 ledger-routes.ts 装配入口调用，行为与原内嵌实现保持一致。
 */

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Storage } from '../../../../infrastructure/storage/storage.js';
import { listLedgerByTask, listLedgerRecent, listLedgerPage, countLedgerByTask } from '../../../../infrastructure/storage/repositories/ledger.js';

export interface LedgerQueryRouteDeps {
  app: FastifyInstance;
  storage: Storage;
}

export function registerLedgerQueryRoutes({ app, storage }: LedgerQueryRouteDeps): void {
  // 未分页整表拉取护栏：超阈值任务拒绝整表回传（曾单次同步阻塞事件循环约 2.3s 并触发长 GC 停滞），调用方改走 paged=1
  const LEDGER_LEGACY_MAX_ROWS = 50000;
  app.get('/ledger', { schema: { tags: ['账本'], summary: '查询账本词条', querystring: { type: 'object', properties: { taskId: { type: 'string' }, task_id: { type: 'string' }, paged: { type: 'string' }, page: { type: 'string' }, pageSize: { type: 'string' }, status: { type: 'string' }, sourceKeyword: { type: 'string' }, targetKeyword: { type: 'string' }, regex: { type: 'string' } } } } }, async (req: FastifyRequest<{ Querystring: { taskId?: string; task_id?: string; paged?: string; page?: string; pageSize?: string; status?: string; sourceKeyword?: string; targetKeyword?: string; regex?: string } }>, reply: FastifyReply) => {
    const taskId = req.query?.taskId ?? req.query?.task_id;
    try {
      if (req.query?.paged === '1' && taskId) {
        const pageSize = Math.min(200, Math.max(1, Number(req.query?.pageSize ?? 50) || 50));
        const page = Math.max(1, Number(req.query?.page ?? 1) || 1);
        const useRegex = req.query?.regex === '1' || req.query?.regex === 'true';
        let sourceRegex: RegExp | undefined;
        let targetRegex: RegExp | undefined;
        try {
          if (useRegex && req.query?.sourceKeyword) sourceRegex = new RegExp(req.query.sourceKeyword);
          if (useRegex && req.query?.targetKeyword) targetRegex = new RegExp(req.query.targetKeyword);
        } catch (e) {
          return reply.code(400).send({ error: 'invalid regex: ' + (e instanceof Error ? e.message : String(e)) });
        }
        const result = listLedgerPage(storage.db, {
          taskId,
          status: req.query?.status,
          sourceKeyword: req.query?.sourceKeyword,
          targetKeyword: req.query?.targetKeyword,
          sourceRegex,
          targetRegex,
          offset: (page - 1) * pageSize,
          limit: pageSize,
        });
        return { rows: result.rows, total: result.total, page, pageSize, counts: result.counts };
      }
      if (taskId) {
        const total = countLedgerByTask(storage.db, taskId);
        if (total > LEDGER_LEGACY_MAX_ROWS) {
          return reply.code(400).send({ error: 'ledger too large for unpaged fetch; use paged=1', total });
        }
        return listLedgerByTask(storage.db, taskId);
      }
      return listLedgerRecent(storage.db, 500);
    } catch { return []; }
  });
}
