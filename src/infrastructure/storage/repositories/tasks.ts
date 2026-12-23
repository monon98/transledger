/**
 * 基础设施层：tasks 表仓库（显式列清单，替代 SELECT *）。
 */
import type { DatabaseSync } from 'node:sqlite';
import { cachedPrepare, cachedAll, cachedGet } from '../statement-cache.js';

export interface TaskRow {
  id: string;
  profile: string;
  status: string;
  created_at: number;
  updated_at: number;
  target_lang?: string | null;
  name?: string | null;
  display_name?: string | null;
  delete_after?: number | null;
  run_started_at?: number | null;
  run_finished_at?: number | null;
}

export const TASK_COLUMNS = 'id, profile, status, created_at, updated_at, target_lang, name, display_name, delete_after, run_started_at, run_finished_at';

export function getTask(db: DatabaseSync, id: string): TaskRow | undefined {
  return cachedGet<TaskRow>(db, `SELECT ${TASK_COLUMNS} FROM tasks WHERE id=?`, id);
}

export function listTasks(db: DatabaseSync): TaskRow[] {
  return cachedAll<TaskRow>(db, `SELECT ${TASK_COLUMNS} FROM tasks`);
}

export function getTaskStatus(db: DatabaseSync, id: string): string | undefined {
  const r = cachedGet<{ status?: unknown }>(db, 'SELECT status FROM tasks WHERE id=?', id);
  return r?.status != null ? String(r.status) : undefined;
}

export function getTaskTargetLang(db: DatabaseSync, id: string): string | undefined {
  const r = cachedGet<{ target_lang?: unknown }>(db, 'SELECT target_lang FROM tasks WHERE id=?', id);
  return r?.target_lang != null && String(r.target_lang) ? String(r.target_lang) : undefined;
}

export function getTaskNameRow(db: DatabaseSync, id: string): { name?: unknown; display_name?: unknown } | undefined {
  return cachedGet<{ name?: unknown; display_name?: unknown }>(db, 'SELECT name, display_name FROM tasks WHERE id=?', id);
}

export function listTasksFiltered(db: DatabaseSync, opts: { excludePendingDelete?: boolean; status?: string | undefined }): TaskRow[] {
  const params: string[] = [];
  const conds: string[] = [];
  if (opts.excludePendingDelete) conds.push("status <> 'pending_delete'");
  if (opts.status) { conds.push('status = ?'); params.push(opts.status); }
  const where = conds.length ? ` WHERE ${conds.join(' AND ')}` : '';
  return cachedAll<TaskRow>(db, `SELECT ${TASK_COLUMNS} FROM tasks${where}`, ...params);
}

export function listAllTaskIds(db: DatabaseSync): string[] {
  return (cachedAll<{ id: unknown }>(db, 'SELECT id FROM tasks')).map((x) => String(x.id));
}

export function taskExists(db: DatabaseSync, id: string): boolean {
  return cachedPrepare(db, 'SELECT 1 FROM tasks WHERE id=?').get(id) !== undefined;
}

export function insertImportingTask(db: DatabaseSync, t: { id: string; profile: string; name: string; now: number; targetLang?: string }): void {
  cachedPrepare(db, 'INSERT INTO tasks (id, profile, status, created_at, updated_at, name, display_name, target_lang) VALUES (?,?,?,?,?,?,?,?)')
    .run(t.id, t.profile, 'importing', t.now, t.now, t.name, t.name, t.targetLang ?? 'zh-CN');
}

export function insertRunningTask(db: DatabaseSync, t: { id: string; profile: string; now: number }): void {
  cachedPrepare(db, 'INSERT INTO tasks (id, profile, status, created_at, updated_at) VALUES (?,?,?,?,?)')
    .run(t.id, t.profile, 'running', t.now, t.now);
}

export function setTaskTargetLang(db: DatabaseSync, id: string, targetLang: string): void {
  cachedPrepare(db, 'UPDATE tasks SET target_lang=? WHERE id=?').run(targetLang, id);
}

export function setTaskStatus(db: DatabaseSync, id: string, status: string, now: number): void {
  cachedPrepare(db, 'UPDATE tasks SET status=?, updated_at=? WHERE id=?').run(status, now, id);
}

export function setTaskStatusFrom(db: DatabaseSync, id: string, status: string, now: number, fromStatuses: readonly string[]): boolean {
  if (!fromStatuses.length) return false;
  const placeholders = fromStatuses.map(() => '?').join(',');
  const result = cachedPrepare(db, `UPDATE tasks SET status=?, updated_at=? WHERE id=? AND status IN (${placeholders})`)
    .run(status, now, id, ...fromStatuses);
  return Number(result.changes) > 0;
}

/**
 * 原子标记待删除。传入 fromStatuses 时只允许从指定状态迁移，避免与启动任务互相覆盖；
 * 返回是否真的完成了标记（false 表示任务状态已改变，需要调用方重新读取）。
 */
export function markTaskPendingDelete(db: DatabaseSync, id: string, deleteAfter: number, now: number, fromStatuses: readonly string[] = []): boolean {
  const placeholders = fromStatuses.map(() => '?').join(',');
  const guard = fromStatuses.length ? ` AND status IN (${placeholders})` : '';
  const result = cachedPrepare(db, `UPDATE tasks SET status=?, updated_at=?, delete_after=? WHERE id=?${guard}`)
    .run('pending_delete', now, deleteAfter, id, ...fromStatuses);
  return Number(result.changes) > 0;
}

export function markImportingTasksFailed(db: DatabaseSync, now: number): void {
  cachedPrepare(db, "UPDATE tasks SET status='failed', updated_at=? WHERE status='importing'").run(now);
}

export function listExpiredPendingDeleteTaskIds(db: DatabaseSync, now: number): string[] {
  return (cachedAll<{ id: string }>(db, 'SELECT id FROM tasks WHERE status=? AND delete_after IS NOT NULL AND delete_after <= ?', 'pending_delete', now)).map((r) => r.id);
}

export function listRunningTaskIds(db: DatabaseSync): string[] {
  return (cachedAll<{ id: string }>(db, "SELECT id FROM tasks WHERE status='running'")).map((r) => r.id);
}

export function deleteTask(db: DatabaseSync, id: string): void {
  cachedPrepare(db, 'DELETE FROM tasks WHERE id=?').run(id);
}

export interface TaskPushRow {
  id: string;
  profile: string;
  status: string;
  updated_at: number;
}

export function listTaskPushRows(db: DatabaseSync): TaskPushRow[] {
  return cachedAll<TaskPushRow>(db, 'SELECT id, profile, status, updated_at FROM tasks');
}

export function markTaskRunStarted(db: DatabaseSync, id: string, now: number): void {
  cachedPrepare(db, 'UPDATE tasks SET run_started_at=?, run_finished_at=NULL WHERE id=?').run(now, id);
}

export function markTaskRunFinished(db: DatabaseSync, id: string, now: number): void {
  cachedPrepare(db, 'UPDATE tasks SET run_finished_at=? WHERE id=?').run(now, id);
}
