/**
 * 基础设施层：nodes 表仓库（显式列清单，替代 SELECT *）。
 */
import type { DatabaseSync } from 'node:sqlite';
import { cachedPrepare, cachedGet, cachedAll } from '../statement-cache.js';

export interface NodeRow {
  id: string;
  type: string;
  enabled: number;
  priority: number;
  max_chars: number;
  max_concurrent: number;
  batch: number;
  adult: number;
  config?: string | null;
  circuit: string;
  cooldown_until: number;
  failure_count: number;
  last_failure_type?: string | null;
  [key: string]: unknown;
}

export const NODE_COLUMNS = 'id, type, enabled, priority, max_chars, max_concurrent, batch, adult, config, circuit, cooldown_until, failure_count, last_failure_type';

export function listNodes(db: DatabaseSync): NodeRow[] {
  return cachedAll<NodeRow>(db, `SELECT ${NODE_COLUMNS} FROM nodes ORDER BY priority DESC, id ASC`);
}

export function getNode(db: DatabaseSync, id: string): NodeRow | undefined {
  return cachedGet<NodeRow>(db, `SELECT ${NODE_COLUMNS} FROM nodes WHERE id=?`, id);
}

export function listEnabledNodeIds(db: DatabaseSync): string[] {
  return (cachedAll<{ id: unknown }>(db, 'SELECT id FROM nodes WHERE enabled=1 ORDER BY priority DESC, id ASC')).map((x) => String(x.id));
}

export interface NodeSchedulerRow {
  id: string;
  enabled: number;
  priority: number;
  max_chars: number;
  batch: number;
  adult: number;
  failure_count: number;
  max_concurrent: number;
}

export function listNodeSchedulerRows(db: DatabaseSync): NodeSchedulerRow[] {
  return cachedAll<NodeSchedulerRow>(db, 'SELECT id, enabled, priority, max_chars, batch, adult, failure_count, max_concurrent FROM nodes');
}

export interface NodeRunRow {
  id?: unknown;
  type?: unknown;
  enabled?: unknown;
  priority?: unknown;
  max_chars?: unknown;
  batch?: unknown;
  adult?: unknown;
  failure_count?: unknown;
  max_concurrent?: unknown;
}

/** 翻译运行启动时读取节点配置（按运行期字段清单）。 */
export function listNodeRunRows(db: DatabaseSync): NodeRunRow[] {
  return cachedAll<NodeRunRow>(db, 'SELECT id, type, enabled, priority, max_chars, batch, adult, failure_count, max_concurrent FROM nodes');
}

export interface NodePushRow {
  id: string;
  type: string;
  enabled: number;
}

export function listNodePushRows(db: DatabaseSync): NodePushRow[] {
  return cachedAll<NodePushRow>(db, 'SELECT id, type, enabled FROM nodes');
}

export function setNodeEnabled(db: DatabaseSync, id: string, enabled: number): number {
  const result = cachedPrepare(db, 'UPDATE nodes SET enabled=? WHERE id=?').run(enabled, id);
  return Number(result.changes);
}

export function updateNodeFields(db: DatabaseSync, id: string, fields: { enabled?: number; priority?: number }): number {
  const sets: string[] = [];
  const vals: (string | number)[] = [];
  if (fields.enabled !== undefined) { sets.push('enabled=?'); vals.push(fields.enabled); }
  if (fields.priority !== undefined) { sets.push('priority=?'); vals.push(fields.priority); }
  if (!sets.length) return 0;
  vals.push(id);
  const result = cachedPrepare(db, `UPDATE nodes SET ${sets.join(',')} WHERE id=?`).run(...vals);
  return Number(result.changes);
}

export function resetNodeFailureCount(db: DatabaseSync, id: string): void {
  cachedPrepare(db, 'UPDATE nodes SET failure_count = 0 WHERE id=?').run(id);
}

export function incrementNodeFailureCount(db: DatabaseSync, id: string, failureType: string): void {
  cachedPrepare(db, 'UPDATE nodes SET failure_count = failure_count + 1, last_failure_type=? WHERE id=?').run(failureType, id);
}
