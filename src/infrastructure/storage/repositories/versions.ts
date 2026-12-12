import type { DatabaseSync } from 'node:sqlite';
import { cachedPrepare, cachedAll, cachedGet } from '../statement-cache.js';

export interface EntryVersionRow {
  id: unknown;
  idx: number;
  target?: unknown;
  node_id?: unknown;
  selected?: unknown;
  created_at?: unknown;
  [key: string]: unknown;
}

export function insertEntryVersion(db: DatabaseSync, v: { taskId: string; idx: number; target: string; nodeId: string | null; selected: number; createdAt: number }): void {
  cachedPrepare(db, 'INSERT INTO entry_versions (task_id, idx, target, node_id, selected, created_at) VALUES (?,?,?,?,?,?)')
    .run(v.taskId, v.idx, v.target, v.nodeId, v.selected, v.createdAt);
}

export function hasEntryVersions(db: DatabaseSync, taskId: string, idx: number): boolean {
  const row = cachedGet<{ c?: unknown }>(db, 'SELECT 1 AS c FROM entry_versions WHERE task_id=? AND idx=? LIMIT 1', taskId, idx);
  return row !== undefined;
}

export function countEntryVersions(db: DatabaseSync, taskId: string, idx: number): number {
  const row = cachedGet<{ c?: unknown }>(db, 'SELECT COUNT(*) AS c FROM entry_versions WHERE task_id=? AND idx=?', taskId, idx);
  const v = row?.c;
  return (typeof v === 'number' && Number.isFinite(v)) ? v : Number(v ?? 0) || 0;
}

export function getSelectedVersionTarget(db: DatabaseSync, taskId: string, idx: number): unknown {
  const row = cachedGet<{ target?: unknown }>(db, 'SELECT target FROM entry_versions WHERE task_id=? AND idx=? AND selected=1 ORDER BY created_at DESC LIMIT 1', taskId, idx);
  return row?.target;
}

export function getLatestVersionTarget(db: DatabaseSync, taskId: string, idx: number): unknown {
  const row = cachedGet<{ target?: unknown }>(db, 'SELECT target FROM entry_versions WHERE task_id=? AND idx=? ORDER BY created_at DESC LIMIT 1', taskId, idx);
  return row?.target;
}

export function listEntryVersionsByTask(db: DatabaseSync, taskId: string): EntryVersionRow[] {
  return cachedAll<EntryVersionRow>(db, 'SELECT id, idx, target, node_id, selected, created_at FROM entry_versions WHERE task_id=? ORDER BY idx, created_at', taskId);
}

export function getEntryVersionById(db: DatabaseSync, versionId: number, taskId: string): { idx: number; target?: unknown } | undefined {
  return cachedGet<{ idx: number; target?: unknown }>(db, 'SELECT idx, target FROM entry_versions WHERE id=? AND task_id=?', versionId, taskId);
}

export function clearSelectedByIdx(db: DatabaseSync, taskId: string, idx: number): void {
  cachedPrepare(db, 'UPDATE entry_versions SET selected=0 WHERE task_id=? AND idx=?').run(taskId, idx);
}

export function selectEntryVersionById(db: DatabaseSync, versionId: number): void {
  cachedPrepare(db, 'UPDATE entry_versions SET selected=1 WHERE id=?').run(versionId);
}

export function deleteOtherEntryVersions(db: DatabaseSync, taskId: string, idx: number, keepId: number): void {
  cachedPrepare(db, 'DELETE FROM entry_versions WHERE task_id=? AND idx=? AND id<>?').run(taskId, idx, keepId);
}

export function deleteEntryVersionsByTask(db: DatabaseSync, taskId: string): void {
  cachedPrepare(db, 'DELETE FROM entry_versions WHERE task_id=?').run(taskId);
}

export function deleteEntryVersion(db: DatabaseSync, taskId: string, idx: number): void {
  cachedPrepare(db, 'DELETE FROM entry_versions WHERE task_id=? AND idx=?').run(taskId, idx);
}
