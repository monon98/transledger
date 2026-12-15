import type { DatabaseSync } from 'node:sqlite';
import { cachedPrepare, cachedAll, cachedGet } from '../statement-cache.js';

export interface ArtifactRow {
  id?: unknown;
  task_id?: unknown;
  task_name?: unknown;
  file_name?: unknown;
  file_path?: unknown;
  kind?: unknown;
  target_lang?: unknown;
  size_bytes?: unknown;
  source_file_name?: unknown;
  created_at?: unknown;
  expires_at?: unknown;
  deleted_at?: unknown;
  fingerprint?: unknown;
  [key: string]: unknown;
}

export const ARTIFACT_COLUMNS = 'id, task_id, task_name, file_name, file_path, kind, target_lang, size_bytes, source_file_name, created_at, expires_at, deleted_at, fingerprint';

type SqlVal = string | number | null;

export function upsertArtifact(db: DatabaseSync, a: {
  id: string;
  taskId: SqlVal;
  taskName: SqlVal;
  fileName: string;
  filePath: string;
  kind: string;
  targetLang: SqlVal;
  sizeBytes: number;
  sourceFileName: string;
  createdAt: number;
  expiresAt: number;
  deletedAt: SqlVal;
  fingerprint?: SqlVal;
}): void {
  cachedPrepare(db, 'INSERT OR REPLACE INTO artifacts (id, task_id, task_name, file_name, file_path, kind, target_lang, size_bytes, source_file_name, created_at, expires_at, deleted_at, fingerprint) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)')
    .run(a.id, a.taskId, a.taskName, a.fileName, a.filePath, a.kind, a.targetLang, a.sizeBytes, a.sourceFileName, a.createdAt, a.expiresAt, a.deletedAt, a.fingerprint ?? null);
}

export function listActiveArtifacts(db: DatabaseSync, now: number, retentionDays = 7): ArtifactRow[] {
  // 过期按当前保留期动态计算（created_at + retentionDays），不依赖创建时写入的 expires_at：
  // 缩短保留期后存量产物立即过期，与保留期设置实时对齐。
  const cutoff = now - retentionDays * 86400000;
  return cachedAll<ArtifactRow>(db, `SELECT ${ARTIFACT_COLUMNS} FROM artifacts WHERE deleted_at IS NULL AND created_at > ?`, cutoff);
}

export function getArtifactByIdOrFileName(db: DatabaseSync, key: string): ArtifactRow | undefined {
  return cachedGet<ArtifactRow>(db, `SELECT ${ARTIFACT_COLUMNS} FROM artifacts WHERE id=? OR file_name=?`, key, key);
}

export function getArtifactByTaskAndFileName(db: DatabaseSync, taskId: string, fileName: string): ArtifactRow | undefined {
  return cachedGet<ArtifactRow>(db, `SELECT ${ARTIFACT_COLUMNS} FROM artifacts WHERE task_id=? AND file_name=? AND deleted_at IS NULL`, taskId, fileName);
}

export function markArtifactDeleted(db: DatabaseSync, key: string, now: number): void {
  cachedPrepare(db, 'UPDATE artifacts SET deleted_at=? WHERE id=? OR file_name=?').run(now, key, key);
}

export function deleteArtifactByIdOrFileName(db: DatabaseSync, key: string): void {
  cachedPrepare(db, 'DELETE FROM artifacts WHERE id=? OR file_name=?').run(key, key);
}

export function deleteArtifactById(db: DatabaseSync, id: string): void {
  cachedPrepare(db, 'DELETE FROM artifacts WHERE id=?').run(id);
}

export function listExpiredOrDeletedArtifacts(db: DatabaseSync, now: number, retentionDays = 7): { id: string; task_id?: string | null; file_path?: string | null; file_name?: string | null }[] {
  const cutoff = now - retentionDays * 86400000;
  return cachedAll<{ id: string; task_id?: string | null; file_path?: string | null; file_name?: string | null }>(db, 'SELECT id, task_id, file_path, file_name FROM artifacts WHERE created_at <= ? OR deleted_at IS NOT NULL', cutoff);
}

export function countArtifactsByTask(db: DatabaseSync, taskId: string): number {
  const row = cachedGet<{ c?: unknown }>(db, 'SELECT COUNT(*) AS c FROM artifacts WHERE task_id=?', taskId);
  return Number(row?.c ?? 0) || 0;
}
