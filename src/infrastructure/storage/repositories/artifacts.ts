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
  [key: string]: unknown;
}

export const ARTIFACT_COLUMNS = 'id, task_id, task_name, file_name, file_path, kind, target_lang, size_bytes, source_file_name, created_at, expires_at, deleted_at';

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
}): void {
  cachedPrepare(db, 'INSERT OR REPLACE INTO artifacts (id, task_id, task_name, file_name, file_path, kind, target_lang, size_bytes, source_file_name, created_at, expires_at, deleted_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)')
    .run(a.id, a.taskId, a.taskName, a.fileName, a.filePath, a.kind, a.targetLang, a.sizeBytes, a.sourceFileName, a.createdAt, a.expiresAt, a.deletedAt);
}

export function listActiveArtifacts(db: DatabaseSync, now: number): ArtifactRow[] {
  return cachedAll<ArtifactRow>(db, `SELECT ${ARTIFACT_COLUMNS} FROM artifacts WHERE deleted_at IS NULL AND expires_at > ?`, now);
}

export function getArtifactByIdOrFileName(db: DatabaseSync, key: string): ArtifactRow | undefined {
  return cachedGet<ArtifactRow>(db, `SELECT ${ARTIFACT_COLUMNS} FROM artifacts WHERE id=? OR file_name=?`, key, key);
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

export function listExpiredOrDeletedArtifacts(db: DatabaseSync, now: number): { id: string; file_path?: string | null; file_name?: string | null }[] {
  return cachedAll<{ id: string; file_path?: string | null; file_name?: string | null }>(db, 'SELECT id, file_path, file_name FROM artifacts WHERE expires_at <= ? OR deleted_at IS NOT NULL', now);
}
