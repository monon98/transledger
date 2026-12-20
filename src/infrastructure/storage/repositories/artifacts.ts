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
export const ARTIFACT_RETENTION_DEFAULT = 7;
export const ARTIFACT_RETENTION_MAX = 3650;
const DAY_MS = 86400000;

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

export function normalizeArtifactRetentionDays(value: unknown): number {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n) || n < 1) return ARTIFACT_RETENTION_DEFAULT;
  return Math.min(ARTIFACT_RETENTION_MAX, Math.floor(n));
}

/** 有效到期时间统一按 created_at + 当前保留期动态计算，不依赖创建时写入的 expires_at。 */
export function effectiveArtifactExpiresAt(createdAt: unknown, retentionDays: number): number | null {
  const created = typeof createdAt === 'number' ? createdAt : Number(createdAt);
  if (!Number.isFinite(created)) return null;
  return created + normalizeArtifactRetentionDays(retentionDays) * DAY_MS;
}

export function isArtifactExpired(rec: ArtifactRow, now: number, retentionDays: number): boolean {
  const expiresAt = effectiveArtifactExpiresAt(rec.created_at, retentionDays);
  if (expiresAt !== null) return now >= expiresAt;
  return typeof rec.expires_at === 'number' && now >= rec.expires_at;
}

export function listActiveArtifacts(db: DatabaseSync, now: number, retentionDays = ARTIFACT_RETENTION_DEFAULT): ArtifactRow[] {
  // 过期按当前保留期动态计算（created_at + retentionDays），不依赖创建时写入的 expires_at：
  // 缩短保留期后存量产物立即过期，与保留期设置实时对齐。
  const days = normalizeArtifactRetentionDays(retentionDays);
  const rows = cachedAll<ArtifactRow>(db, `SELECT ${ARTIFACT_COLUMNS} FROM artifacts WHERE deleted_at IS NULL ORDER BY created_at DESC, id DESC`);
  return rows.filter((rec) => !isArtifactExpired(rec, now, days));
}

export function getArtifactById(db: DatabaseSync, id: string): ArtifactRow | undefined {
  return cachedGet<ArtifactRow>(db, `SELECT ${ARTIFACT_COLUMNS} FROM artifacts WHERE id=?`, id);
}

export function listArtifactFileRefs(db: DatabaseSync, excludeId: string): Pick<ArtifactRow, 'id' | 'file_path' | 'file_name'>[] {
  return cachedAll<Pick<ArtifactRow, 'id' | 'file_path' | 'file_name'>>(db, 'SELECT id, file_path, file_name FROM artifacts WHERE id<>? AND deleted_at IS NULL', excludeId);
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

export function listExpiredOrDeletedArtifacts(db: DatabaseSync, now: number, retentionDays = ARTIFACT_RETENTION_DEFAULT): ArtifactRow[] {
  // 与列表页共用同一到期判定；除正常数值 created_at 外，也兼容历史字符串时间戳及 stored expires_at。
  const days = normalizeArtifactRetentionDays(retentionDays);
  const rows = cachedAll<ArtifactRow>(db, `SELECT ${ARTIFACT_COLUMNS} FROM artifacts`);
  return rows.filter((rec) => rec.deleted_at != null || isArtifactExpired(rec, now, days));
}

export function countArtifactsByTask(db: DatabaseSync, taskId: string): number {
  const row = cachedGet<{ c?: unknown }>(db, 'SELECT COUNT(*) AS c FROM artifacts WHERE task_id=?', taskId);
  return Number(row?.c ?? 0) || 0;
}
