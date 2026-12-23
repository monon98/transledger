/**
 * 守护进程路由（运维域）：审计日志入口；产物、设置与日志子域由独立模块注册。
 * 由 routes.ts 的 registerRoutes 调用，对外路径与行为保持不变。
 */

import type { FastifyInstance } from 'fastify';
import type { Storage } from '../../../infrastructure/storage/storage.js';
import { queryAudit, listAuditFiltered, type AuditFilter } from '../../../infrastructure/storage/repositories/audit.js';
import { auditRowsToCsv } from '../audit-csv.js';
import { registerOpsArtifactRoutes } from './ops/ops-artifact-routes.js';
import { registerOpsSettingsRoutes } from './ops/ops-settings-routes.js';
import { registerOpsLogRoutes } from './ops/ops-log-routes.js';

export interface OpsRouteDeps {
  app: FastifyInstance;
  storage: Storage;
  sanitizeName: (value: unknown) => string;
  safeOutputPath: (input: unknown) => string | null;
  setSetting: (key: string, value: string) => void;
  getRetentionDays: (storage: Storage, key: string, def: number) => number;
  getEntryConcurrency: () => number;
}

const AUDIT_DEFAULT_LIMIT = 50;
const AUDIT_MAX_LIMIT = 200;

function auditText(value: unknown, maxLength: number): string {
  return typeof value === 'string' ? value.trim().slice(0, maxLength) : '';
}

function auditTimestamp(value: unknown): number | undefined {
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) {
    const n = Number(value.trim());
    return Number.isSafeInteger(n) ? n : undefined;
  }
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return value;
  return undefined;
}

function parseAuditQuery(raw: unknown): { filter: AuditFilter; limit: number; offset: number } {
  const query = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const actor = auditText(query.actor, 64);
  const action = auditText(query.action, 128);
  const result = auditText(query.result, 32);
  const taskId = auditText(query.taskId ?? query.task_id, 128);
  const from = auditTimestamp(query.from);
  const to = auditTimestamp(query.to);
  const q = auditText(query.q, 200);
  const filter: AuditFilter = {};
  if (actor) filter.actor = actor;
  if (action) filter.action = action;
  if (result) filter.result = result;
  if (taskId) filter.taskId = taskId;
  if (from !== undefined) filter.from = from;
  if (to !== undefined) filter.to = to;
  if (q) filter.q = q;

  const rawLimit = Number(query.limit);
  const limit = Number.isFinite(rawLimit) && rawLimit > 0
    ? Math.min(AUDIT_MAX_LIMIT, Math.max(1, Math.floor(rawLimit)))
    : AUDIT_DEFAULT_LIMIT;
  const rawOffset = Number(query.offset);
  const offset = Number.isFinite(rawOffset) && rawOffset > 0
    ? Math.min(Number.MAX_SAFE_INTEGER, Math.floor(rawOffset))
    : 0;
  return { filter, limit, offset };
}

export function registerOpsRoutes({ app, storage, sanitizeName, safeOutputPath, setSetting, getRetentionDays, getEntryConcurrency }: OpsRouteDeps): void {
  const auditQuerySchema = {
    type: 'object',
    properties: {
      limit: { type: 'string', description: '每页条数，默认 50，最大 200' },
      offset: { type: 'string', description: '偏移量，默认 0' },
      actor: { type: 'string', description: '操作者，user 表示人工，system 含空串/NULL 的历史系统记录' },
      action: { type: 'string', description: '操作动作名（精确匹配，最长 128 字符）' },
      result: { type: 'string', description: '操作结果（精确匹配，如 ok/failed）' },
      taskId: { type: 'string', description: '按任务 ID 精确筛选' },
      task_id: { type: 'string', description: 'taskId 的 snake_case 别名' },
      from: { type: 'string', description: '起始毫秒时间戳（含）' },
      to: { type: 'string', description: '结束毫秒时间戳（不含）' },
      q: { type: 'string', description: '对 id/task_id/actor/action/target/result/meta/ts 做字面 LIKE 搜索，最长 200 字符' },
    },
  };
  app.get('/audit', { schema: { tags: ['运行维护'], summary: '分页查询审计记录', description: '按 ts DESC, id DESC 返回 {items,total,limit,offset,hasMore,retentionDays}。', querystring: auditQuerySchema } }, async (req) => {
    const { filter, limit, offset } = parseAuditQuery(req.query);
    const { items, total } = queryAudit(storage.db, filter, limit, offset);
    return {
      items,
      total,
      limit,
      offset,
      hasMore: offset + items.length < total,
      retentionDays: getRetentionDays(storage, 'logRetentionDays', 30),
    };
  });
  app.get('/audit/export', { schema: { tags: ['运行维护'], summary: '导出审计 CSV', description: '按与 GET /audit 相同的筛选条件导出全部匹配记录，忽略 limit/offset；返回带 BOM 的 UTF-8 CSV，CRLF 行尾。', querystring: auditQuerySchema } }, async (req, reply) => {
    const { filter } = parseAuditQuery(req.query);
    const rows = listAuditFiltered(storage.db, filter);
    reply.header('Content-Type', 'text/csv; charset=utf-8');
    reply.header('Content-Disposition', 'attachment; filename="audit.csv"');
    reply.header('Cache-Control', 'no-store');
    return `\uFEFF${auditRowsToCsv(rows)}`;
  });

  registerOpsArtifactRoutes({ app, storage, sanitizeName, safeOutputPath, setSetting, getRetentionDays });
  registerOpsSettingsRoutes({ app, storage, setSetting, getRetentionDays, getEntryConcurrency });
  registerOpsLogRoutes({ app });
}
