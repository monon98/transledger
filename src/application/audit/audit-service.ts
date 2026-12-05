import type { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';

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

export interface AuditService {
  log(e: Omit<AuditEntry, 'id' | 'ts'>): void;
  query(taskId?: string, limit?: number): AuditEntry[];
  exportReport(taskId?: string): string;
}

export function createAuditService(db: DatabaseSync): AuditService {
  return {
    log(e) {
      db.prepare('INSERT INTO audit_log (id, task_id, actor, action, target, result, ts, meta) VALUES (?,?,?,?,?,?,?,?)')
        .run(randomUUID(), e.taskId ?? null, e.actor, e.action, e.target ?? null, e.result ?? null, Date.now(), e.meta ? JSON.stringify(e.meta) : null);
    },
    query(taskId, limit = 100) {
      const rows = (taskId
        ? db.prepare('SELECT * FROM audit_log WHERE task_id=? ORDER BY ts DESC LIMIT ?').all(taskId, limit)
        : db.prepare('SELECT * FROM audit_log ORDER BY ts DESC LIMIT ?').all(limit)) as any[];
      return rows.map(r => ({ id: r.id, taskId: r.task_id, actor: r.actor, action: r.action, target: r.target, result: r.result, ts: r.ts, meta: r.meta ? JSON.parse(r.meta) : undefined }));
    },
    exportReport(taskId) {
      const entries = this.query(taskId, 10000);
      return entries.map(e => `[${new Date(e.ts).toISOString()}] ${e.actor} ${e.action} ${e.target ?? ''} ${e.result ?? ''}`).join('\n');
    },
  };
}
