import type { DatabaseSync } from 'node:sqlite';
import { cachedPrepare, cachedAll, cachedGet } from '../statement-cache.js';
import { normalizeTermKey } from '../../../domain/term/normalize.js';

export type GlossaryTargetSource = 'auto' | 'manual';

export interface GlossaryTargetProvenance {
  targetSource?: GlossaryTargetSource;
  nodeId?: string | null;
  reviewedAt?: number | null;
  /** 自动写入默认不得覆盖人工译文；须由明确的用户覆盖入口显式打开。 */
  allowOverwriteManual?: boolean;
}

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
  target_source?: string | null;
  target_node_id?: string | null;
  reviewed_at?: number | null;
  created_at: number;
  [key: string]: unknown;
}

export const GLOSSARY_COLUMNS = 'term, kind, target, task_id, retranslate, count, source, normalized_key, cluster_id, target_source, target_node_id, reviewed_at, created_at';

type SqlVal = string | number | bigint | null;

export function listGlossaryByTask(db: DatabaseSync, taskId: string): GlossaryRow[] {
  return cachedAll<GlossaryRow>(db, `SELECT ${GLOSSARY_COLUMNS} FROM glossary WHERE task_id=?`, taskId);
}

/** 运行期术语快照：任务级优先于全局级（按 task_id 匹配优先排序）。 */
export function listGlossaryForTranslation(db: DatabaseSync, taskId: string): Array<{ term?: unknown; kind?: unknown; target?: unknown }> {
  return cachedAll<{ term?: unknown; kind?: unknown; target?: unknown }>(db, "SELECT term, kind, target FROM glossary WHERE task_id = '' OR task_id=? ORDER BY (task_id=?) DESC", taskId, taskId);
}

/** 全量校验术语：任务级与全局级合并读取（保持查询自然顺序）。 */
export function listGlossaryTermTargetsByTaskAndGlobal(db: DatabaseSync, taskId: string): Array<{ term?: unknown; kind?: unknown; target?: unknown }> {
  return cachedAll<{ term?: unknown; kind?: unknown; target?: unknown }>(db, "SELECT term, kind, target FROM glossary WHERE task_id = '' OR task_id=?", taskId);
}

export function getGlossaryKindTarget(db: DatabaseSync, term: string, taskId: string): { kind?: unknown; target?: unknown; source?: unknown; count?: unknown; target_source?: unknown; target_node_id?: unknown; reviewed_at?: unknown } | undefined {
  return cachedGet<{ kind?: unknown; target?: unknown; source?: unknown; count?: unknown; target_source?: unknown; target_node_id?: unknown; reviewed_at?: unknown }>(db, 'SELECT kind, target, source, count, target_source, target_node_id, reviewed_at FROM glossary WHERE term=? AND task_id=?', term, taskId);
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
  targetSource?: GlossaryTargetSource;
  targetNodeId?: string | null;
  reviewedAt?: number | null;
}): void {
  cachedPrepare(db, `INSERT INTO glossary (term, kind, target, task_id, retranslate, count, created_at, source, normalized_key, target_source, target_node_id, reviewed_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(term, task_id) DO UPDATE SET kind=excluded.kind, target=excluded.target, retranslate=excluded.retranslate, count=excluded.count, source=CASE WHEN excluded.source='manual' THEN 'manual' ELSE glossary.source END, normalized_key=excluded.normalized_key, target_source=excluded.target_source, target_node_id=excluded.target_node_id, reviewed_at=excluded.reviewed_at`)
    .run(g.term, g.kind, g.target, g.taskId, g.retranslate, g.count, g.createdAt, g.source, normalizeTermKey(g.term), g.targetSource ?? 'auto', g.targetNodeId ?? null, g.reviewedAt ?? null);
}

function targetProvenance(g?: GlossaryTargetProvenance): { source: GlossaryTargetSource; nodeId: string | null; reviewedAt: number | null; allowManual: number } {
  const source = g?.targetSource ?? 'auto';
  return {
    source,
    nodeId: g?.nodeId ?? null,
    reviewedAt: g?.reviewedAt ?? null,
    allowManual: g?.allowOverwriteManual === true || source === 'manual' ? 1 : 0,
  };
}

export function updateGlossaryTargetByTerm(db: DatabaseSync, term: string, target: string, provenance?: GlossaryTargetProvenance): number {
  const p = targetProvenance(provenance);
  const info = cachedPrepare(db, 'UPDATE glossary SET target=?, retranslate=0, target_source=?, target_node_id=?, reviewed_at=? WHERE term=? AND (target_source IS NULL OR target_source<>\'manual\' OR ?=1)').run(target, p.source, p.nodeId, p.reviewedAt, term, p.allowManual);
  return Number(info?.changes ?? 0);
}

/** 仅回填 fixed 行译文（keep 行不得写入译文，防止历史脏数据与门禁误用）。 */
export function updateFixedGlossaryTargetByTerm(db: DatabaseSync, term: string, target: string, provenance?: GlossaryTargetProvenance): number {
  const p = targetProvenance(provenance);
  const info = cachedPrepare(db, "UPDATE glossary SET target=?, retranslate=0, target_source=?, target_node_id=?, reviewed_at=? WHERE term=? AND kind='fixed' AND (target_source IS NULL OR target_source<>'manual' OR ?=1)").run(target, p.source, p.nodeId, p.reviewedAt, term, p.allowManual);
  return Number(info?.changes ?? 0);
}

/** 仅回填指定作用域的 fixed 行译文。 */
export function updateFixedGlossaryTargetByTermTask(db: DatabaseSync, term: string, taskId: string, target: string, provenance?: GlossaryTargetProvenance): number {
  const p = targetProvenance(provenance);
  if (taskId) {
    const info = cachedPrepare(db, "UPDATE glossary SET target=?, retranslate=0, target_source=?, target_node_id=?, reviewed_at=? WHERE term=? AND task_id=? AND kind='fixed' AND (target_source IS NULL OR target_source<>'manual' OR ?=1)").run(target, p.source, p.nodeId, p.reviewedAt, term, taskId, p.allowManual);
    return Number(info?.changes ?? 0);
  } else {
    // 全局行历史上 task_id 可能为 '' 或 NULL，统一按全局更新。
    const info = cachedPrepare(db, "UPDATE glossary SET target=?, retranslate=0, target_source=?, target_node_id=?, reviewed_at=? WHERE term=? AND (task_id IS NULL OR task_id='') AND kind='fixed' AND (target_source IS NULL OR target_source<>'manual' OR ?=1)").run(target, p.source, p.nodeId, p.reviewedAt, term, p.allowManual);
    return Number(info?.changes ?? 0);
  }
}

export function updateGlossaryTargetByTermTask(db: DatabaseSync, term: string, taskId: string, target: string, provenance?: GlossaryTargetProvenance): number {
  const p = targetProvenance(provenance);
  const info = cachedPrepare(db, 'UPDATE glossary SET target=?, retranslate=0, target_source=?, target_node_id=?, reviewed_at=? WHERE term=? AND task_id=? AND (target_source IS NULL OR target_source<>\'manual\' OR ?=1)').run(target, p.source, p.nodeId, p.reviewedAt, term, taskId, p.allowManual);
  return Number(info?.changes ?? 0);
}

export function glossaryTermExists(db: DatabaseSync, term: string): boolean {
  return !!cachedPrepare(db, 'SELECT 1 FROM glossary WHERE term=? LIMIT 1').get(term);
}

/** 某术语在全部范围的行（kind/target/task_id），供译文变更前快照比对。 */
export function listGlossaryRowsByTerm(db: DatabaseSync, term: string): Array<{ kind?: unknown; target?: unknown; task_id?: unknown }> {
  return cachedAll<{ kind?: unknown; target?: unknown; task_id?: unknown }>(db, 'SELECT kind, target, task_id FROM glossary WHERE term=?', term);
}

/** 导入术语时按同名查找可复用译文（全局优先，其次最新创建）。 */
export function getGlossaryReusableTarget(db: DatabaseSync, term: string): { target?: unknown; target_source?: unknown; target_node_id?: unknown; reviewed_at?: unknown } | undefined {
  return cachedGet<{ target?: unknown; target_source?: unknown; target_node_id?: unknown; reviewed_at?: unknown }>(
    db,
    "SELECT target, target_source, target_node_id, reviewed_at FROM glossary WHERE term=? AND target IS NOT NULL AND target <> '' ORDER BY (task_id IS NULL OR task_id='') DESC, created_at DESC LIMIT 1",
    term,
  );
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
  targetSource?: GlossaryTargetSource;
  targetNodeId?: string | null;
  reviewedAt?: number | null;
}): void {
  cachedPrepare(db, 'INSERT INTO glossary (term, kind, target, task_id, retranslate, count, created_at, source, normalized_key, target_source, target_node_id, reviewed_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)')
    .run(g.term, g.kind, g.target, g.taskId, g.retranslate, g.count, g.createdAt, g.source, normalizeTermKey(g.term), g.targetSource ?? 'auto', g.targetNodeId ?? null, g.reviewedAt ?? null);
}

/** 术语提取候选入册：已存在同 (term, task_id) 时保留旧行。 */
export function insertGlossaryIgnore(db: DatabaseSync, g: {
  term: string;
  kind: string;
  target: string | null;
  taskId: string;
  retranslate: number;
  count: number;
  createdAt: number;
  normalizedKey: string;
  targetSource: GlossaryTargetSource;
  targetNodeId: string | null;
  reviewedAt: number | null;
}): void {
  cachedPrepare(db, 'INSERT OR IGNORE INTO glossary (term, kind, target, task_id, retranslate, count, created_at, normalized_key, target_source, target_node_id, reviewed_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)')
    .run(g.term, g.kind, g.target, g.taskId, g.retranslate, g.count, g.createdAt, g.normalizedKey, g.targetSource, g.targetNodeId, g.reviewedAt);
}

export function listGlobalGlossaryRowsForDerive(db: DatabaseSync): Array<{ term?: unknown; kind?: unknown; target?: unknown; normalized_key?: unknown; source?: unknown; target_source?: unknown; target_node_id?: unknown; reviewed_at?: unknown }> {
  return cachedAll<{ term?: unknown; kind?: unknown; target?: unknown; normalized_key?: unknown; source?: unknown; target_source?: unknown; target_node_id?: unknown; reviewed_at?: unknown }>(
    db,
    "SELECT term, kind, target, normalized_key, source, target_source, target_node_id, reviewed_at FROM glossary WHERE task_id IS NULL OR task_id=''",
  );
}

/** 全局术语派生到任务：已存在同 (term, task_id) 时忽略，返回新增行数。 */
export function insertGlossaryDerivedIgnore(db: DatabaseSync, g: {
  term: string;
  kind: string;
  target: string | null;
  taskId: string;
  now: number;
  normalizedKey: string | null;
  source: string;
  targetSource: GlossaryTargetSource;
  targetNodeId: string | null;
  reviewedAt: number | null;
}): number {
  const info = cachedPrepare(db, `INSERT OR IGNORE INTO glossary (term, kind, target, task_id, retranslate, count, created_at, normalized_key, source, target_source, target_node_id, reviewed_at) VALUES (?,?,?,?,0,1,?,?,?,?,?,?)`)
    .run(g.term, g.kind, g.target, g.taskId, g.now, g.normalizedKey, g.source, g.targetSource, g.targetNodeId, g.reviewedAt);
  return Number(info?.changes ?? 0);
}

export function countGlossaryByTask(db: DatabaseSync, taskId: string): number {
  const row = cachedGet<{ c?: unknown }>(db, 'SELECT COUNT(*) c FROM glossary WHERE task_id=?', taskId);
  return Number(row?.c ?? 0) || 0;
}

/** 基于已有任务导入时继承其术语行（含全局派生行），返回新增行数。 */
export function inheritGlossaryFromTask(db: DatabaseSync, targetTaskId: string, baseTaskId: string, now: number): number {
  const info = cachedPrepare(db, `INSERT OR IGNORE INTO glossary (term, kind, target, task_id, retranslate, count, created_at, normalized_key, source, target_source, target_node_id, reviewed_at)
    SELECT term, kind, target, ?, retranslate, count, ?, normalized_key, COALESCE(source,'extracted'), COALESCE(target_source,'auto'), target_node_id, reviewed_at FROM glossary WHERE task_id=?`)
    .run(targetTaskId, now, baseTaskId);
  return Number(info?.changes ?? 0);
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

function listWhere(scope: string, kind: string, pendingOnly = false, keyword = '', targetSource = 'all'): { whereSql: string; params: SqlVal[] } {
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
  if (targetSource === 'manual') {
    where.push("target_source='manual'", "(target IS NOT NULL AND TRIM(target)<>'')");
  } else if (targetSource === 'auto') {
    where.push("COALESCE(target_source,'auto')<>'manual'", "(target IS NOT NULL AND TRIM(target)<>'')");
  }
  return { whereSql: where.length ? ` WHERE ${where.join(' AND ')}` : '', params };
}

export function countGlossaryFiltered(db: DatabaseSync, opts: { scope: string; kind: string; pendingOnly?: boolean; keyword?: string; targetSource?: string }): number {
  const { whereSql, params } = listWhere(opts.scope, opts.kind, !!opts.pendingOnly, opts.keyword ?? '', opts.targetSource ?? 'all');
  const row = cachedGet<{ c?: unknown }>(db, `SELECT COUNT(*) c FROM glossary${whereSql}`, ...params);
  const v = row?.c;
  return (typeof v === 'number' && Number.isFinite(v)) ? v : Number(v ?? 0) || 0;
}

export function listGlossaryPage(db: DatabaseSync, opts: { scope: string; kind: string; limit: number; offset: number; pendingOnly?: boolean; keyword?: string; targetSource?: string }): GlossaryRow[] {
  const { whereSql, params } = listWhere(opts.scope, opts.kind, !!opts.pendingOnly, opts.keyword ?? '', opts.targetSource ?? 'all');
  return cachedAll<GlossaryRow>(db, `SELECT ${GLOSSARY_COLUMNS} FROM glossary${whereSql} ORDER BY CASE WHEN source='manual' THEN 0 ELSE 1 END, COALESCE(count,1) DESC, term ASC, task_id ASC LIMIT ? OFFSET ?`, ...params, opts.limit, opts.offset);
}

/** 待补译术语：kind=fixed 且译文为空/纯空白；scope 语义同 listWhere（global/任务id/all 或空）。 */
export function listPendingFixedGlossary(db: DatabaseSync, scope: string): Array<{ term: string; task_id: string }> {
  const { whereSql, params } = listWhere(scope, 'all', true);
  return cachedAll<{ term: string; task_id: string }>(db, `SELECT term, task_id FROM glossary${whereSql} ORDER BY task_id ASC, term ASC`, ...params);
}

/** 一键翻译候选：指定作用域内全部 fixed 行；scope 语义同 listWhere（global/任务id/all 或空）。 */
export function listFixedGlossaryByScope(db: DatabaseSync, scope: string, opts?: { skipManual?: boolean }): Array<{ term: string; kind?: unknown; target_source?: unknown; target_node_id?: unknown }> {
  const { whereSql, params } = listWhere(scope, 'fixed');
  const manualCond = opts?.skipManual ? " AND (target_source IS NULL OR target_source<>'manual')" : '';
  return cachedAll<{ term: string; kind?: unknown; target_source?: unknown; target_node_id?: unknown }>(db, `SELECT term, kind, target_source, target_node_id FROM glossary${whereSql}${manualCond} ORDER BY term ASC`, ...params);
}

export function listGlossaryDedupCandidates(db: DatabaseSync, kind: string): GlossaryRow[] {
  const orphanCond = "(task_id IS NULL OR task_id='' OR EXISTS (SELECT 1 FROM tasks t WHERE t.id = glossary.task_id))";
  const where: string[] = [orphanCond];
  const params: SqlVal[] = [];
  if (kind !== 'all' && kind !== '') { where.push('kind=?'); params.push(kind); }
  return cachedAll<GlossaryRow>(db, `SELECT ${GLOSSARY_COLUMNS} FROM glossary WHERE ${where.join(' AND ')}`, ...params);
}
