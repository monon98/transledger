import type { DatabaseSync } from 'node:sqlite';
import { cachedPrepare, cachedAll } from '../statement-cache.js';

export interface AuditRow {
  id: unknown;
  ts: unknown;
  task_id?: unknown;
  actor?: unknown;
  action?: unknown;
  target?: unknown;
  result?: unknown;
  meta?: unknown;
  [key: string]: unknown;
}

export const AUDIT_COLUMNS = 'id, task_id, actor, action, target, result, ts, meta';

export function insertAudit(db: DatabaseSync, a: {
  id: string;
  taskId: string | null;
  actor: string;
  action: string;
  target: string;
  result: string;
  ts: number;
  meta: string;
}): void {
  cachedPrepare(db, 'INSERT INTO audit_log (id,task_id,actor,action,target,result,ts,meta) VALUES (?,?,?,?,?,?,?,?)')
    .run(a.id, a.taskId, a.actor, a.action, a.target, a.result, a.ts, a.meta);
}

export function listAuditRecent(db: DatabaseSync, limit: number): AuditRow[] {
  return cachedAll<AuditRow>(db, `SELECT ${AUDIT_COLUMNS} FROM audit_log ORDER BY ts DESC LIMIT ?`, limit);
}

export function listAuditAll(db: DatabaseSync): AuditRow[] {
  return cachedAll<AuditRow>(db, `SELECT ${AUDIT_COLUMNS} FROM audit_log ORDER BY ts DESC`);
}

export function deleteAuditOlderThan(db: DatabaseSync, cutoff: number): void {
  cachedPrepare(db, 'DELETE FROM audit_log WHERE ts < ?').run(cutoff);
}
