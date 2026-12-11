import type { DatabaseSync } from 'node:sqlite';
import { cachedPrepare, cachedAll, cachedGet } from '../statement-cache.js';

export interface LedgerRow {
  task_id: string;
  idx: number;
  source_hash?: unknown;
  target?: unknown;
  source?: unknown;
  channel?: unknown;
  node_id?: unknown;
  attempts?: unknown;
  ok?: unknown;
  error?: unknown;
  duration_ms?: unknown;
  retranslate?: unknown;
  retranslated?: unknown;
  retranslate_reason?: unknown;
  created_at?: unknown;
  [key: string]: unknown;
}

export const LEDGER_COLUMNS = 'task_id, idx, source_hash, target, source, channel, node_id, attempts, ok, error, duration_ms, retranslate, retranslated, retranslate_reason, created_at';

function countOf(db: DatabaseSync, sql: string, ...params: (string | number)[]): number {
  const row = cachedGet<{ c?: unknown }>(db, sql, ...params);
  const v = row?.c;
  return (typeof v === 'number' && Number.isFinite(v)) ? v : Number(v ?? 0) || 0;
}

export function countLedgerByTask(db: DatabaseSync, taskId: string): number {
  return countOf(db, 'SELECT COUNT(*) AS c FROM ledger WHERE task_id=?', taskId);
}

export function countLedgerDoneByTask(db: DatabaseSync, taskId: string): number {
  return countOf(db, "SELECT COUNT(*) AS c FROM ledger WHERE task_id=? AND ok=1 AND target IS NOT NULL AND target != ''", taskId);
}

export function countLedgerDoneAltByTask(db: DatabaseSync, taskId: string): number {
  return countOf(db, "SELECT COUNT(*) c FROM ledger WHERE task_id=? AND ok=1 AND target IS NOT NULL AND target <> ''", taskId);
}

export function countDistinctLedgerIdxByTask(db: DatabaseSync, taskId: string): number {
  return countOf(db, 'SELECT COUNT(DISTINCT idx) c FROM ledger WHERE task_id=?', taskId);
}

export function countLedgerByChannel(db: DatabaseSync, taskId: string, channel: string): number {
  return countOf(db, 'SELECT COUNT(*) c FROM ledger WHERE task_id=? AND channel=?', taskId, channel);
}

export function countLedgerRetranslateTotalByTask(db: DatabaseSync, taskId: string): number {
  return countOf(db, 'SELECT COUNT(*) AS c FROM ledger WHERE task_id=? AND (retranslate=1 OR retranslated=1)', taskId);
}

export function countLedgerRetranslatedByTask(db: DatabaseSync, taskId: string): number {
  return countOf(db, 'SELECT COUNT(*) AS c FROM ledger WHERE task_id=? AND retranslated=1', taskId);
}

export function getLedgerSource(db: DatabaseSync, taskId: string, idx: number): { source?: unknown } | undefined {
  return cachedGet<{ source?: unknown }>(db, 'SELECT source FROM ledger WHERE task_id=? AND idx=?', taskId, idx);
}

export function getLedgerTargetNode(db: DatabaseSync, taskId: string, idx: number): { target?: unknown; node_id?: unknown } | undefined {
  return cachedGet<{ target?: unknown; node_id?: unknown }>(db, 'SELECT target, node_id FROM ledger WHERE task_id=? AND idx=?', taskId, idx);
}

export function listLedgerByTask(db: DatabaseSync, taskId: string): LedgerRow[] {
  return cachedAll<LedgerRow>(db, `SELECT ${LEDGER_COLUMNS} FROM ledger WHERE task_id=? ORDER BY idx`, taskId);
}

export function listLedgerRecent(db: DatabaseSync, limit: number): LedgerRow[] {
  return cachedAll<LedgerRow>(db, `SELECT ${LEDGER_COLUMNS} FROM ledger ORDER BY task_id, idx LIMIT ?`, limit);
}

export interface LedgerExportRow { idx?: unknown; source?: unknown; source_hash?: unknown; target?: unknown; ok?: unknown; channel?: unknown }

export function listLedgerExportRows(db: DatabaseSync, taskId: string): LedgerExportRow[] {
  return cachedAll<LedgerExportRow>(db, 'SELECT idx, source, source_hash, target, ok, channel FROM ledger WHERE task_id=? ORDER BY idx', taskId);
}

export function listLedgerExportRowsForDelete(db: DatabaseSync, taskId: string): LedgerExportRow[] {
  return cachedAll<LedgerExportRow>(db, 'SELECT idx, source, source_hash, target, ok FROM ledger WHERE task_id=? ORDER BY idx', taskId);
}

export interface LedgerVersionRow { idx: number; source?: unknown; target?: unknown; node_id?: unknown; retranslate?: unknown; retranslated?: unknown }

export function listLedgerVersionRows(db: DatabaseSync, taskId: string): LedgerVersionRow[] {
  return cachedAll<LedgerVersionRow>(db, 'SELECT idx, source, target, node_id, retranslate, retranslated FROM ledger WHERE task_id=? ORDER BY idx', taskId);
}

export interface RetranslateMarkedRow { idx: number; source_hash?: unknown; target?: unknown; node_id?: unknown }

export function listRetranslateMarked(db: DatabaseSync, taskId: string): RetranslateMarkedRow[] {
  return cachedAll<RetranslateMarkedRow>(db, 'SELECT idx, source_hash, target, node_id FROM ledger WHERE task_id=? AND retranslate=1', taskId);
}

export interface LedgerEntryScanRow { idx: unknown; source?: unknown; target?: unknown; ok?: unknown }

export function listLedgerEntriesByTask(db: DatabaseSync, taskId: string): LedgerEntryScanRow[] {
  return cachedAll<LedgerEntryScanRow>(db, 'SELECT idx, source, target, ok FROM ledger WHERE task_id=?', taskId);
}

export function listLedgerSourcesByTask(db: DatabaseSync, taskId: string): { source?: unknown }[] {
  return cachedAll<{ source?: unknown }>(db, "SELECT source FROM ledger WHERE task_id=? AND source IS NOT NULL AND TRIM(source) <> ''", taskId);
}

export interface RetranslateAffectedRow { task_id: unknown; idx: unknown; source?: unknown; target?: unknown; channel?: unknown }

export function listLedgerForRetranslateAffected(db: DatabaseSync, taskId: string): RetranslateAffectedRow[] {
  if (taskId) {
    return cachedAll<RetranslateAffectedRow>(db, 'SELECT task_id, idx, source, target, channel FROM ledger WHERE task_id=?', taskId);
  }
  return cachedAll<RetranslateAffectedRow>(db, 'SELECT task_id, idx, source, target, channel FROM ledger');
}

export function findLedgerBySourceLike(db: DatabaseSync, like: string, taskId: string): { task_id: unknown; idx: unknown }[] {
  if (taskId) {
    return cachedAll<{ task_id: unknown; idx: unknown }>(db, "SELECT task_id, idx FROM ledger WHERE task_id=? AND source LIKE ? ESCAPE '\\'", taskId, like);
  }
  return cachedAll<{ task_id: unknown; idx: unknown }>(db, "SELECT task_id, idx FROM ledger WHERE source LIKE ? ESCAPE '\\'", like);
}

export function markLedgerRetranslate(db: DatabaseSync, taskId: string, idx: number): number {
  const info = cachedPrepare(db, 'UPDATE ledger SET retranslate=1, retranslated=0 WHERE task_id=? AND idx=?').run(taskId, idx);
  return Number(info?.changes ?? 0);
}

export function clearLedgerRetranslate(db: DatabaseSync, taskId: string, idx: number): void {
  cachedPrepare(db, 'UPDATE ledger SET retranslate=0 WHERE task_id=? AND idx=?').run(taskId, idx);
}

export function keepOriginalLedgerEntry(db: DatabaseSync, taskId: string, idx: number): void {
  cachedPrepare(db, "UPDATE ledger SET target=source, channel='no-translation', ok=1, retranslate=0, retranslated=0 WHERE task_id=? AND idx=?").run(taskId, idx);
}

export function applyLedgerTranslation(db: DatabaseSync, taskId: string, idx: number, target: string, channel: string): void {
  cachedPrepare(db, 'UPDATE ledger SET target=?, channel=?, ok=1, retranslate=0, retranslated=0 WHERE task_id=? AND idx=?').run(target, channel, taskId, idx);
}

export function resetLedgerTargetForRetry(db: DatabaseSync, taskId: string, idx: number): void {
  cachedPrepare(db, 'UPDATE ledger SET target=NULL, retranslate=0, retranslated=0 WHERE task_id=? AND idx=?').run(taskId, idx);
}

export function applySelectedVersionToLedger(db: DatabaseSync, taskId: string, idx: number, target: string | null): void {
  cachedPrepare(db, 'UPDATE ledger SET target=?, retranslate=0, retranslated=0 WHERE task_id=? AND idx=?').run(target, taskId, idx);
}

export function deleteLedgerByTask(db: DatabaseSync, taskId: string): void {
  cachedPrepare(db, 'DELETE FROM ledger WHERE task_id=?').run(taskId);
}

export function deleteLedgerEntry(db: DatabaseSync, taskId: string, idx: number): void {
  cachedPrepare(db, 'DELETE FROM ledger WHERE task_id=? AND idx=?').run(taskId, idx);
}
