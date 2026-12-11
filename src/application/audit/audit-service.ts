/**
 * 应用层：审计服务，记录与查询操作审计日志并导出报告。
 */

import type { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { cachedAll } from '../../infrastructure/storage/statement-cache.js';

type AuditLogRow = { id: unknown; task_id: unknown; actor: unknown; action: unknown; target: unknown; result: unknown; ts: unknown; meta: unknown };

/** 单条审计记录。 */
export interface AuditEntry {
  id: string;
  taskId?: string;
  actor: string;
  action: string;
  target?: string;
  result?: string;
  ts: number;
  meta?: Record<string, unknown>;
}

/** 审计服务接口。 */
export interface AuditService {
  log(e: Omit<AuditEntry, 'id' | 'ts'>): void;
  query(taskId?: string, limit?: number): AuditEntry[];
  exportReport(taskId?: string): string;
}

/**
 * 创建基于 SQLite 的审计服务。
 * @param db SQLite 数据库连接。
 * @returns 审计服务实例。
 */
export function createAuditService(db: DatabaseSync): AuditService {
  return {
    log(e) {
      db.prepare('INSERT INTO audit_log (id, task_id, actor, action, target, result, ts, meta) VALUES (?,?,?,?,?,?,?,?)')
        .run(randomUUID(), e.taskId ?? null, e.actor, e.action, e.target ?? null, e.result ?? null, Date.now(), e.meta ? JSON.stringify(e.meta) : null);
    },
    query(taskId, limit = 100) {
      // 按 task 过滤或全量查询，按时间倒序并限制条数
      const rows: AuditLogRow[] = taskId
        ? cachedAll<AuditLogRow>(db, 'SELECT * FROM audit_log WHERE task_id=? ORDER BY ts DESC LIMIT ?', taskId, limit)
        : cachedAll<AuditLogRow>(db, 'SELECT * FROM audit_log ORDER BY ts DESC LIMIT ?', limit);
      return rows.map(r => ({ id: String(r.id), ...(r.task_id != null ? { taskId: String(r.task_id) } : {}), actor: String(r.actor), action: String(r.action), ...(r.target != null ? { target: String(r.target) } : {}), ...(r.result != null ? { result: String(r.result) } : {}), ts: Number(r.ts), ...(r.meta ? { meta: JSON.parse(String(r.meta)) as Record<string, unknown> } : {}) }));
    },
    exportReport(taskId) {
      const entries = this.query(taskId, 10000);
      return entries.map(e => `[${new Date(e.ts).toISOString()}] ${e.actor} ${e.action} ${e.target ?? ''} ${e.result ?? ''}`).join('\n');
    },
  };
}
