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

export function insertEntryVersion(db: DatabaseSync, v: { taskId: string; idx: number; target: string | null; nodeId: string | null; selected: number; createdAt: number; sourceHash?: string }): void {
  const sh = v.sourceHash ?? (cachedGet<{ source_hash?: unknown }>(db, 'SELECT source_hash FROM ledger WHERE task_id=? AND idx=?', v.taskId, v.idx)?.source_hash) ?? '';
  cachedPrepare(db, 'INSERT INTO entry_versions (task_id, idx, source_hash, target, node_id, selected, created_at) VALUES (?,?,?,?,?,?,?)')
    .run(v.taskId, v.idx, String(sh), v.target, v.nodeId, v.selected, v.createdAt);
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

export function getLatestVersionNodeId(db: DatabaseSync, taskId: string, idx: number): unknown {
  const row = cachedGet<{ node_id?: unknown }>(db, 'SELECT node_id FROM entry_versions WHERE task_id=? AND idx=? ORDER BY created_at DESC LIMIT 1', taskId, idx);
  return row?.node_id;
}

/** 最新一条非空候选版本的译文及来源节点，供「保留原文」在无台账旧译文可备份时留痕。 */
export function getLatestEntryVersionInfo(db: DatabaseSync, taskId: string, idx: number): { target?: unknown; node_id?: unknown } | undefined {
  const rows = cachedAll<{ target?: unknown; node_id?: unknown }>(db, 'SELECT target, node_id FROM entry_versions WHERE task_id=? AND idx=? ORDER BY created_at DESC, id DESC', taskId, idx);
  return rows.find((row) => row.target != null && String(row.target).trim() !== '');
}

export function listEntryVersionsByTask(db: DatabaseSync, taskId: string): EntryVersionRow[] {
  return cachedAll<EntryVersionRow>(db, 'SELECT id, idx, source_hash, target, node_id, selected, created_at FROM entry_versions WHERE task_id=? ORDER BY idx, created_at', taskId);
}

/** 仅取指定 idx 集的版本（分页/状态过滤页避免整表版本载入）；每 500 个 idx 一发查询。 */
export function listEntryVersionsByTaskIdxs(db: DatabaseSync, taskId: string, idxs: number[]): EntryVersionRow[] {
  const out: EntryVersionRow[] = [];
  for (let k = 0; k < idxs.length; k += 500) {
    const part = idxs.slice(k, k + 500);
    if (part.length === 0) continue;
    out.push(...cachedAll<EntryVersionRow>(db, `SELECT id, idx, source_hash, target, node_id, selected, created_at FROM entry_versions WHERE task_id=? AND idx IN (${part.map(() => '?').join(',')}) ORDER BY idx, created_at`, taskId, ...part));
  }
  return out;
}

export interface VersionTargetMaps {
  selected: Map<number, unknown>;
  latest: Map<number, unknown>;
}

/** 按 idx 集预载选中/最新版本译文映射（查询序 idx, created_at 升序，latest 取最后写入）；
 *  供整表导出等场景批量解析，替代逐行两次查询（大任务删除导出实测逐行查询与拼装叠加致长时阻塞）。 */
export function getVersionTargetsByIdxs(db: DatabaseSync, taskId: string, idxs: number[]): VersionTargetMaps {
  const selected = new Map<number, unknown>();
  const latest = new Map<number, unknown>();
  for (const r of listEntryVersionsByTaskIdxs(db, taskId, idxs)) {
    const k = Number(r.idx);
    latest.set(k, r.target);
    if (r.selected) selected.set(k, r.target);
  }
  return { selected, latest };
}

export function getEntryVersionById(db: DatabaseSync, versionId: number, taskId: string): { idx: number; target?: unknown; node_id?: unknown } | undefined {
  return cachedGet<{ idx: number; target?: unknown; node_id?: unknown }>(db, 'SELECT idx, target, node_id FROM entry_versions WHERE id=? AND task_id=?', versionId, taskId);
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

export function deleteEntryVersionsByIdx(db: DatabaseSync, taskId: string, idx: number): void {
  cachedPrepare(db, 'DELETE FROM entry_versions WHERE task_id=? AND idx=?').run(taskId, idx);
}

export function deleteEntryVersionsByTask(db: DatabaseSync, taskId: string): void {
  cachedPrepare(db, 'DELETE FROM entry_versions WHERE task_id=?').run(taskId);
}

/** 尝试期版本入册：节点每次返回文本即以未选中状态入册（重译采纳时结算再自动选中最新，待选择时全部候选可供挑选）。
 *  无任何版本行时先把重译前旧译文留痕（priorTarget 为真实旧译文且异于新文本与源文时），再入册新文本；
 *  已有版本且最新版文本相同时不重复入册。空白文本不入册。返回是否新入册至少一行。 */
export function recordEntryVersionAttempt(db: DatabaseSync, taskId: string, idx: number, text: string, nodeId: string, priorTarget: string, sourceText: string): boolean {
  const t = text ?? '';
  if (!t.trim()) return false;
  const latest = getLatestVersionTarget(db, taskId, idx);
  const now = Date.now();
  if (latest === undefined) {
    const prior = priorTarget ?? '';
    if (prior && prior !== t && prior !== sourceText) {
      insertEntryVersion(db, { taskId, idx, target: prior, nodeId, selected: 0, createdAt: now - 1000, sourceHash: '' });
    }
    insertEntryVersion(db, { taskId, idx, target: t, nodeId, selected: 0, createdAt: now, sourceHash: '' });
    return true;
  }
  if (String(latest ?? '') !== t) {
    insertEntryVersion(db, { taskId, idx, target: t, nodeId, selected: 0, createdAt: now, sourceHash: '' });
    return true;
  }
  return false;
}
