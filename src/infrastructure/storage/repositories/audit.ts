import type { DatabaseSync } from 'node:sqlite';
import { cachedPrepare, cachedAll, cachedGet } from '../statement-cache.js';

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

/** 审计日志查询筛选；from 含、to 不含（毫秒时间戳）。 */
export interface AuditFilter {
  actor?: string;
  action?: string;
  result?: string;
  taskId?: string;
  from?: number;
  to?: number;
  q?: string;
}

export interface AuditQueryResult {
  items: AuditRow[];
  total: number;
}

const AUDIT_SEARCH_COLUMNS = ['id', 'task_id', 'actor', 'action', 'target', 'result', 'meta', 'ts'] as const;

function buildAuditWhere(filter: AuditFilter): { sql: string; params: Array<string | number> } {
  const clauses: string[] = [];
  const params: Array<string | number> = [];
  if (filter.actor === 'system') {
    // 系统来源历史上有 'system' 与空串两种写法，统一归入系统筛选。
    clauses.push("(actor = 'system' OR actor = '' OR actor IS NULL)");
  } else if (filter.actor) {
    clauses.push('actor = ?');
    params.push(filter.actor);
  }
  if (filter.action) {
    clauses.push('action = ?');
    params.push(filter.action);
  }
  if (filter.result) {
    clauses.push('result = ?');
    params.push(filter.result);
  }
  if (filter.taskId) {
    clauses.push('task_id = ?');
    params.push(filter.taskId);
  }
  if (typeof filter.from === 'number') {
    clauses.push('ts >= ?');
    params.push(filter.from);
  }
  if (typeof filter.to === 'number') {
    clauses.push('ts < ?');
    params.push(filter.to);
  }
  if (filter.q) {
    const needle = `%${filter.q.replace(/[\\%_]/g, '\\$&')}%`;
    clauses.push(`(${AUDIT_SEARCH_COLUMNS.map((c) => `CAST(${c} AS TEXT) LIKE ? ESCAPE '\\'`).join(' OR ')})`);
    for (let i = 0; i < AUDIT_SEARCH_COLUMNS.length; i++) params.push(needle);
  }
  return { sql: clauses.length ? ` WHERE ${clauses.join(' AND ')}` : '', params };
}

/**
 * 分页查询审计日志：筛选条件全部参数化；按时间倒序、同毫秒以 id 倒序保证翻页稳定。
 * 返回当前页与筛选后的总数。
 */
export function queryAudit(db: DatabaseSync, filter: AuditFilter, limit: number, offset: number): AuditQueryResult {
  const where = buildAuditWhere(filter);
  const countRow = cachedGet<{ total?: unknown }>(db, `SELECT COUNT(*) AS total FROM audit_log${where.sql}`, ...where.params);
  const total = Number(countRow?.total ?? 0);
  const items = cachedAll<AuditRow>(
    db,
    `SELECT ${AUDIT_COLUMNS} FROM audit_log${where.sql} ORDER BY ts DESC, id DESC LIMIT ? OFFSET ?`,
    ...where.params, limit, offset,
  );
  return { items, total };
}

/** 导出用：与列表相同的筛选条件，不分页，顺序与分页查询一致。 */
export function listAuditFiltered(db: DatabaseSync, filter: AuditFilter): AuditRow[] {
  const where = buildAuditWhere(filter);
  return cachedAll<AuditRow>(
    db,
    `SELECT ${AUDIT_COLUMNS} FROM audit_log${where.sql} ORDER BY ts DESC, id DESC`,
    ...where.params,
  );
}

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
