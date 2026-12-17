import type { DatabaseSync } from 'node:sqlite';
import { cachedPrepare, cachedAll, cachedGet } from '../statement-cache.js';

export interface GlossaryRow {
  term: string;
  kind: string;
  target?: string | null;
  task_id: string;
  retranslate: number;
  count: number;
  source: string;
  normalized_key?: string | null;
  cluster_id?: string | null;
  created_at: number;
  [key: string]: unknown;
}

export const GLOSSARY_COLUMNS = 'term, kind, target, task_id, retranslate, count, source, normalized_key, cluster_id, created_at';

type SqlVal = string | number | bigint | null;

export function listGlossaryByTask(db: DatabaseSync, taskId: string): GlossaryRow[] {
  return cachedAll<GlossaryRow>(db, `SELECT ${GLOSSARY_COLUMNS} FROM glossary WHERE task_id=?`, taskId);
}

export function getGlossaryKindTarget(db: DatabaseSync, term: string, taskId: string): { kind?: unknown; target?: unknown; source?: unknown; count?: unknown } | undefined {
  return cachedGet<{ kind?: unknown; target?: unknown; source?: unknown; count?: unknown }>(db, 'SELECT kind, target, source, count FROM glossary WHERE term=? AND task_id=?', term, taskId);
}

export function upsertGlossary(db: DatabaseSync, g: {
  term: string;
  kind: string;
  target: string | null;
  taskId: string;
  retranslate: number;
  count: number;
  createdAt: number;
  source: string;
}): void {
  cachedPrepare(db, `INSERT INTO glossary (term, kind, target, task_id, retranslate, count, created_at, source) VALUES (?,?,?,?,?,?,?,?)
      ON CONFLICT(term, task_id) DO UPDATE SET kind=excluded.kind, target=excluded.target, retranslate=excluded.retranslate, count=excluded.count, source=CASE WHEN excluded.source='manual' THEN 'manual' ELSE glossary.source END`)
    .run(g.term, g.kind, g.target, g.taskId, g.retranslate, g.count, g.createdAt, g.source);
}

export function updateGlossaryTargetByTerm(db: DatabaseSync, term: string, target: string): void {
  cachedPrepare(db, 'UPDATE glossary SET target=?, retranslate=0 WHERE term=?').run(target, term);
}

/** 仅回填 fixed 行译文（keep 行不得写入译文，防止历史脏数据与门禁误用）。 */
export function updateFixedGlossaryTargetByTerm(db: DatabaseSync, term: string, target: string): void {
  cachedPrepare(db, "UPDATE glossary SET target=?, retranslate=0 WHERE term=? AND kind='fixed'").run(target, term);
}

/** 仅回填指定作用域的 fixed 行译文。 */
export function updateFixedGlossaryTargetByTermTask(db: DatabaseSync, term: string, taskId: string, target: string): void {
  if (taskId) {
    cachedPrepare(db, "UPDATE glossary SET target=?, retranslate=0 WHERE term=? AND task_id=? AND kind='fixed'").run(target, term, taskId);
  } else {
    // 全局行历史上 task_id 可能为 '' 或 NULL，统一按全局更新。
    cachedPrepare(db, "UPDATE glossary SET target=?, retranslate=0 WHERE term=? AND (task_id IS NULL OR task_id='') AND kind='fixed'").run(target, term);
  }
}

export function updateGlossaryTargetByTermTask(db: DatabaseSync, term: string, taskId: string, target: string): void {
  cachedPrepare(db, 'UPDATE glossary SET target=?, retranslate=0 WHERE term=? AND task_id=?').run(target, term, taskId);
}

export function glossaryTermExists(db: DatabaseSync, term: string): boolean {
  return !!cachedPrepare(db, 'SELECT 1 FROM glossary WHERE term=? LIMIT 1').get(term);
}

/** 某术语在全部范围的行（kind/target/task_id），供译文变更前快照比对。 */
export function listGlossaryRowsByTerm(db: DatabaseSync, term: string): Array<{ kind?: unknown; target?: unknown; task_id?: unknown }> {
  return cachedAll<{ kind?: unknown; target?: unknown; task_id?: unknown }>(db, 'SELECT kind, target, task_id FROM glossary WHERE term=?', term);
}

export function insertGlossaryRow(db: DatabaseSync, g: {
  term: string;
  kind: string;
  target: string;
  taskId: string;
  retranslate: number;
  count: number;
  createdAt: number;
  source: string;
}): void {
  cachedPrepare(db, 'INSERT INTO glossary (term, kind, target, task_id, retranslate, count, created_at, source) VALUES (?,?,?,?,?,?,?,?)')
    .run(g.term, g.kind, g.target, g.taskId, g.retranslate, g.count, g.createdAt, g.source);
}

export function deleteGlossaryByTermTask(db: DatabaseSync, term: string, taskId: string): void {
  cachedPrepare(db, 'DELETE FROM glossary WHERE term=? AND task_id=?').run(term, taskId);
}

export function deleteGlossaryByTermGlobal(db: DatabaseSync, term: string): void {
  cachedPrepare(db, "DELETE FROM glossary WHERE term=? AND (task_id IS NULL OR task_id='')").run(term);
}

export function deleteGlossaryByTask(db: DatabaseSync, taskId: string): void {
  cachedPrepare(db, 'DELETE FROM glossary WHERE task_id=?').run(taskId);
}

export function deleteOrphanGlossary(db: DatabaseSync): number {
  const info = cachedPrepare(db, "DELETE FROM glossary WHERE task_id IS NOT NULL AND task_id<>'' AND NOT EXISTS (SELECT 1 FROM tasks WHERE tasks.id = glossary.task_id)").run() as { changes?: number | bigint };
  return Number(info?.changes ?? 0);
}

export function batchDeleteCandidateGlossary(db: DatabaseSync, opts: { maxCount: number; scope: unknown }): number {
  const where: string[] = ["kind='candidate'", 'COALESCE(count,1)<=?', "(source IS NULL OR source<>'manual')"];
  const params: SqlVal[] = [Math.floor(opts.maxCount)];
  if (opts.scope === 'global' || opts.scope === '') where.push("(task_id IS NULL OR task_id='')");
  else if (opts.scope && opts.scope !== 'all') { where.push('task_id=?'); params.push(String(opts.scope)); }
  const info = cachedPrepare(db, `DELETE FROM glossary WHERE ${where.join(' AND ')}`).run(...params) as { changes?: number | bigint };
  return Number(info?.changes ?? 0);
}

export function listGlossaryTerms(db: DatabaseSync, taskId: string): { term: string; kind?: unknown }[] {
  if (taskId) {
    return cachedAll<{ term: string; kind?: unknown }>(db, 'SELECT term, kind FROM glossary WHERE task_id=?', taskId);
  }
  return cachedAll<{ term: string; kind?: unknown }>(db, 'SELECT term, kind FROM glossary');
}

function escapeLike(input: string): string {
  return input.replace(/[\\%_]/g, '\\$&');
}

function listWhere(scope: string, kind: string, pendingOnly = false, keyword = ''): { whereSql: string; params: SqlVal[] } {
  const where: string[] = [];
  const params: SqlVal[] = [];
  if (scope === 'global') where.push("(task_id IS NULL OR task_id='')");
  else if (scope !== 'all' && scope !== '') { where.push('task_id=?'); params.push(scope); }
  if (pendingOnly) {
    where.push("kind='fixed'", "(target IS NULL OR TRIM(target)='')");
  } else if (kind !== 'all' && kind !== '') { where.push('kind=?'); params.push(kind); }
  if (keyword) {
    const pattern = `%${escapeLike(keyword)}%`;
    where.push("(term LIKE ? ESCAPE '\\' OR COALESCE(target,'') LIKE ? ESCAPE '\\')");
    params.push(pattern, pattern);
  }
  return { whereSql: where.length ? ` WHERE ${where.join(' AND ')}` : '', params };
}

export function countGlossaryFiltered(db: DatabaseSync, opts: { scope: string; kind: string; pendingOnly?: boolean; keyword?: string }): number {
  const { whereSql, params } = listWhere(opts.scope, opts.kind, !!opts.pendingOnly, opts.keyword ?? '');
  const row = cachedGet<{ c?: unknown }>(db, `SELECT COUNT(*) c FROM glossary${whereSql}`, ...params);
  const v = row?.c;
  return (typeof v === 'number' && Number.isFinite(v)) ? v : Number(v ?? 0) || 0;
}

export function listGlossaryPage(db: DatabaseSync, opts: { scope: string; kind: string; limit: number; offset: number; pendingOnly?: boolean; keyword?: string }): GlossaryRow[] {
  const { whereSql, params } = listWhere(opts.scope, opts.kind, !!opts.pendingOnly, opts.keyword ?? '');
  return cachedAll<GlossaryRow>(db, `SELECT ${GLOSSARY_COLUMNS} FROM glossary${whereSql} ORDER BY CASE WHEN source='manual' THEN 0 ELSE 1 END, COALESCE(count,1) DESC, term ASC, task_id ASC LIMIT ? OFFSET ?`, ...params, opts.limit, opts.offset);
}

/** 待补译术语：kind=fixed 且译文为空/纯空白；scope 语义同 listWhere（global/任务id/all 或空）。 */
export function listPendingFixedGlossary(db: DatabaseSync, scope: string): Array<{ term: string; task_id: string }> {
  const { whereSql, params } = listWhere(scope, 'all', true);
  return cachedAll<{ term: string; task_id: string }>(db, `SELECT term, task_id FROM glossary${whereSql} ORDER BY task_id ASC, term ASC`, ...params);
}

/** 一键翻译候选：指定作用域内全部 fixed 行；scope 语义同 listWhere（global/任务id/all 或空）。 */
export function listFixedGlossaryByScope(db: DatabaseSync, scope: string): Array<{ term: string; kind?: unknown }> {
  const { whereSql, params } = listWhere(scope, 'fixed');
  return cachedAll<{ term: string; kind?: unknown }>(db, `SELECT term, kind FROM glossary${whereSql} ORDER BY term ASC`, ...params);
}

export function listGlossaryDedupCandidates(db: DatabaseSync, kind: string): GlossaryRow[] {
  const orphanCond = "(task_id IS NULL OR task_id='' OR EXISTS (SELECT 1 FROM tasks t WHERE t.id = glossary.task_id))";
  const where: string[] = [orphanCond];
  const params: SqlVal[] = [];
  if (kind !== 'all' && kind !== '') { where.push('kind=?'); params.push(kind); }
  return cachedAll<GlossaryRow>(db, `SELECT ${GLOSSARY_COLUMNS} FROM glossary WHERE ${where.join(' AND ')}`, ...params);
}
