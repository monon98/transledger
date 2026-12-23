import type { DatabaseSync } from 'node:sqlite';
import { cachedPrepare, cachedAll, cachedGet } from '../statement-cache.js';
import { ENTRY_STATES } from '../../../domain/translation/api-schemas.js';
import { listEntryBackupsByTaskIdxs } from './entry-backups.js';

export type EntryState = typeof ENTRY_STATES[number];

export interface LedgerRow {
  task_id: string;
  idx: number;
  source_hash?: unknown;
  target?: unknown;
  source?: unknown;
  origin?: unknown;
  node_id?: unknown;
  attempts?: unknown;
  error?: unknown;
  duration_ms?: unknown;
  state?: unknown;
  state_reason?: unknown;
  created_at?: unknown;
  [key: string]: unknown;
}

export const LEDGER_COLUMNS = 'task_id, idx, source_hash, target, source, origin, node_id, attempts, error, duration_ms, state, state_reason, created_at';

function countOf(db: DatabaseSync, sql: string, ...params: (string | number)[]): number {
  const row = cachedGet<{ c?: unknown }>(db, sql, ...params);
  const v = row?.c;
  return (typeof v === 'number' && Number.isFinite(v)) ? v : Number(v ?? 0) || 0;
}

export function countLedgerByTask(db: DatabaseSync, taskId: string): number {
  return countOf(db, 'SELECT COUNT(*) AS c FROM ledger WHERE task_id=?', taskId);
}

export function countLedgerDoneByTask(db: DatabaseSync, taskId: string): number {
  // 兼容旧调用：success states that have target
  return countOf(db, "SELECT COUNT(*) AS c FROM ledger WHERE task_id=? AND state IN ('translated','needs_retranslate') AND target IS NOT NULL AND target != ''", taskId);
}

export function countLedgerDoneAltByTask(db: DatabaseSync, taskId: string): number {
  // 已结算口径（与 countLedgerAggregatesByTasks 的 done 一致）：translated/no_translation/kept_original 且译文非空；
  // needs_retranslate（需重译）与 retranslated（待选择）不计完成。
  return countOf(db, "SELECT COUNT(*) c FROM ledger WHERE task_id=? AND state IN ('translated','no_translation','kept_original') AND target IS NOT NULL AND target <> ''", taskId);
}

export function countDistinctLedgerIdxByTask(db: DatabaseSync, taskId: string): number {
  return countOf(db, 'SELECT COUNT(DISTINCT idx) c FROM ledger WHERE task_id=?', taskId);
}

export function countLedgerByOrigin(db: DatabaseSync, taskId: string, origin: string): number {
  return countOf(db, 'SELECT COUNT(*) c FROM ledger WHERE task_id=? AND origin=?', taskId, origin);
}

const RETRANSLATE_HISTORY_EXISTS = "(SELECT COUNT(*) FROM entry_versions v WHERE v.task_id=l.task_id AND v.idx=l.idx) >= 2";

export interface TaskStateAggregate {
  total: number;
  done: number;
  noTranslation: number;
  needsRetranslate: number;
  pendingSelection: number;
  retranslateTotal: number;
  retranslateDone: number;
  stateCounts: Record<string, number>;
}

/**
 * 批量聚合多任务台账计数：单条 GROUP BY 查询替代逐任务多次 COUNT。
 * 口径：total=全部行；done=已结算终态（translated/no_translation/kept_original）且译文非空
 * （needs_retranslate 需重译、retranslated 待选择均不计完成）；
 * needsRetranslate=needs_retranslate 行数；pendingSelection=retranslated 行数；
 * retranslateTotal=有重译历史（版本数>=2 或需重译/待选择）；retranslateDone=历史词条中已 translated 数；stateCounts 仅含 ENTRY_STATES 键。
 */
export function countLedgerAggregatesByTasks(db: DatabaseSync, taskIds: string[]): Map<string, TaskStateAggregate> {
  const result = new Map<string, TaskStateAggregate>();
  const init = (): TaskStateAggregate => {
    const stateCounts: Record<string, number> = {};
    for (const s of ENTRY_STATES) stateCounts[s] = 0;
    return { total: 0, done: 0, noTranslation: 0, needsRetranslate: 0, pendingSelection: 0, retranslateTotal: 0, retranslateDone: 0, stateCounts };
  };
  for (const id of taskIds) if (!result.has(id)) result.set(id, init());
  if (taskIds.length === 0) return result;
  const ph = taskIds.map(() => '?').join(',');
  const rows = cachedAll<{ task_id?: unknown; state?: unknown; c?: unknown; ct?: unknown }>(db, `SELECT task_id, state, COUNT(*) AS c, SUM(CASE WHEN target IS NOT NULL AND target != '' THEN 1 ELSE 0 END) AS ct FROM ledger WHERE task_id IN (${ph}) GROUP BY task_id, state`, ...taskIds);
  const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v)) ? v : Number(v ?? 0) || 0;
  for (const row of rows) {
    const agg = result.get(String(row.task_id ?? ''));
    if (!agg) continue;
    const c = num(row.c);
    const ct = num(row.ct);
    const st = String(row.state ?? '');
    agg.total += c;
    if (Object.prototype.hasOwnProperty.call(agg.stateCounts, st)) agg.stateCounts[st] = (agg.stateCounts[st] ?? 0) + c;
    if (st === 'no_translation') agg.noTranslation += c;
    if (st === 'translated' || st === 'no_translation' || st === 'kept_original') agg.done += ct;
  }
  // 重译历史口径：版本数>=2 的词条一次性聚合：
  // retranslateTotal = 状态需重译/待选择数 + 历史词条数 - 两者交集；retranslateDone = 历史词条中已 translated 数
  const histRows = cachedAll<{ task_id?: unknown; total_h?: unknown; done_h?: unknown; overlap_h?: unknown }>(db, `SELECT hist.task_id AS task_id, COUNT(*) AS total_h, SUM(CASE WHEN l.state='translated' THEN 1 ELSE 0 END) AS done_h, SUM(CASE WHEN l.state IN ('needs_retranslate','retranslated') THEN 1 ELSE 0 END) AS overlap_h FROM (SELECT task_id, idx FROM entry_versions WHERE task_id IN (${ph}) GROUP BY task_id, idx HAVING COUNT(*) >= 2) hist JOIN ledger l ON l.task_id = hist.task_id AND l.idx = hist.idx GROUP BY hist.task_id`, ...taskIds);
  for (const row of histRows) {
    const agg = result.get(String(row.task_id ?? ''));
    if (!agg) continue;
    const pending = (agg.stateCounts['needs_retranslate'] ?? 0) + (agg.stateCounts['retranslated'] ?? 0);
    agg.retranslateTotal = pending + num(row.total_h) - num(row.overlap_h);
    agg.retranslateDone = num(row.done_h);
  }
  for (const agg of result.values()) {
    agg.needsRetranslate = agg.stateCounts['needs_retranslate'] ?? 0;
    agg.pendingSelection = agg.stateCounts['retranslated'] ?? 0;
    if (agg.retranslateTotal === 0 && agg.retranslateDone === 0) {
      agg.retranslateTotal = agg.needsRetranslate + agg.pendingSelection;
    }
  }
  return result;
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

export interface LedgerPageQuery {
  taskId: string;
  status?: string | undefined;
  sourceKeyword?: string | undefined;
  targetKeyword?: string | undefined;
  sourceRegex?: RegExp | undefined;
  targetRegex?: RegExp | undefined;
  offset: number;
  limit: number;
}

export interface LedgerPageResult {
  rows: LedgerRow[];
  total: number;
  counts: Record<string, number>;
}

function attachBackupTargets(db: DatabaseSync, taskId: string, rows: LedgerRow[]): LedgerRow[] {
  const backups = listEntryBackupsByTaskIdxs(db, taskId, rows.map((r) => Number(r.idx)));
  for (const row of rows) {
    const b = backups.get(Number(row.idx));
    row.backup_target = b?.target ?? null;
  }
  return rows;
}

/**
 * 台账服务端分页查询（状态/关键词下推 SQL；正则模式在 SQL 过滤结果上再做 JS 正则过滤后切片）。
 * counts 为该任务全量按状态分组计数（不带过滤条件），供审校页汇总展示。
 */
export function listLedgerPage(db: DatabaseSync, q: LedgerPageQuery): LedgerPageResult {
  const where: string[] = ['task_id=?'];
  const params: Array<string | number> = [q.taskId];
  if (q.status && (ENTRY_STATES as readonly string[]).includes(q.status)) {
    where.push('state=?');
    params.push(q.status);
  }
  const likeParam = (v: string): string => `%${v.replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_')}%`;
  if (!q.sourceRegex && q.sourceKeyword) {
    where.push(`source LIKE ? ESCAPE '\\'`);
    params.push(likeParam(q.sourceKeyword));
  }
  if (!q.targetRegex && q.targetKeyword) {
    where.push(`target LIKE ? ESCAPE '\\'`);
    params.push(likeParam(q.targetKeyword));
  }
  const whereSql = where.join(' AND ');
  const counts: Record<string, number> = {};
  for (const row of cachedAll<{ state?: unknown; c?: unknown }>(db, 'SELECT state, COUNT(*) AS c FROM ledger WHERE task_id=? GROUP BY state', q.taskId)) {
    counts[String(row.state ?? '')] = typeof row.c === 'number' ? row.c : Number(row.c ?? 0) || 0;
  }
  if (q.sourceRegex || q.targetRegex) {
    let rows = cachedAll<LedgerRow>(db, `SELECT ${LEDGER_COLUMNS} FROM ledger WHERE ${whereSql} ORDER BY idx`, ...params);
    if (q.sourceRegex) rows = rows.filter((r) => q.sourceRegex!.test(String(r.source ?? '')));
    if (q.targetRegex) rows = rows.filter((r) => q.targetRegex!.test(String(r.target ?? '')));
    return { rows: attachBackupTargets(db, q.taskId, rows.slice(q.offset, q.offset + q.limit)), total: rows.length, counts };
  }
  const total = countOf(db, `SELECT COUNT(*) AS c FROM ledger WHERE ${whereSql}`, ...params);
  const rows = cachedAll<LedgerRow>(db, `SELECT ${LEDGER_COLUMNS} FROM ledger WHERE ${whereSql} ORDER BY idx LIMIT ? OFFSET ?`, ...params, q.limit, q.offset);
  return { rows: attachBackupTargets(db, q.taskId, rows), total, counts };
}

/**
 * 导出产物指纹（廉价聚合）：条目数 + 译文总长 + 版本表最大 id + 状态分布。
 * 导出端点据此命中已生成文件直接下载，避免重复全量渲染/打包（文本变更、状态流转、版本新增都会改变指纹）。
 */
export function getLedgerExportFingerprint(db: DatabaseSync, taskId: string): string {
  const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v)) ? v : Number(v ?? 0) || 0;
  const agg = cachedGet<{ c?: unknown; len?: unknown }>(db, "SELECT COUNT(*) AS c, COALESCE(SUM(LENGTH(COALESCE(target,''))),0) AS len FROM ledger WHERE task_id=?", taskId);
  const ver = cachedGet<{ m?: unknown }>(db, 'SELECT COALESCE(MAX(id),0) AS m FROM entry_versions WHERE task_id=?', taskId);
  const states = cachedAll<{ state?: unknown; c?: unknown }>(db, 'SELECT state, COUNT(*) AS c FROM ledger WHERE task_id=? GROUP BY state ORDER BY state', taskId);
  // v2：导出改流式写盘且键序为 source 字典序，令存量缓存产物失效并按新序重生成
  return `v2|${num(agg?.c)}|${num(agg?.len)}|${num(ver?.m)}|${states.map((s) => `${String(s.state ?? '')}:${num(s.c)}`).join(',')}`;
}

export function listLedgerRecent(db: DatabaseSync, limit: number): LedgerRow[] {
  return cachedAll<LedgerRow>(db, `SELECT ${LEDGER_COLUMNS} FROM ledger ORDER BY task_id, idx LIMIT ?`, limit);
}

export interface LedgerExportRow { idx?: unknown; source?: unknown; source_hash?: unknown; target?: unknown; state?: unknown; origin?: unknown }

export function listLedgerExportRows(db: DatabaseSync, taskId: string): LedgerExportRow[] {
  return cachedAll<LedgerExportRow>(db, 'SELECT idx, source, source_hash, target, state, origin FROM ledger WHERE task_id=? ORDER BY idx', taskId);
}

export function listLedgerExportRowsForDelete(db: DatabaseSync, taskId: string): LedgerExportRow[] {
  return cachedAll<LedgerExportRow>(db, 'SELECT idx, source, source_hash, target, state FROM ledger WHERE task_id=? ORDER BY idx', taskId);
}

/** 流式导出迭代：按 source 字典序（BINARY）、同组 idx 升序逐行产出，避免全量行数组物化（调用方须完整消费迭代器）。 */
export function iterateLedgerExportRowsSorted(db: DatabaseSync, taskId: string): Iterable<LedgerExportRow> {
  return db.prepare('SELECT idx, source, target, state FROM ledger WHERE task_id=? ORDER BY source COLLATE BINARY, idx ASC').iterate(taskId) as unknown as Iterable<LedgerExportRow>;
}

export interface LedgerVersionRow { idx: number; source?: unknown; target?: unknown; node_id?: unknown; state?: unknown; state_reason?: unknown; error?: unknown }

export function listLedgerVersionRows(db: DatabaseSync, taskId: string): LedgerVersionRow[] {
  return cachedAll<LedgerVersionRow>(db, 'SELECT idx, source, target, node_id, state, state_reason, error FROM ledger WHERE task_id=? ORDER BY idx', taskId);
}

/** 版本页按状态在库内过滤（重译管理只看待选择/需重译，避免全表载入后内存过滤）。 */
export function listLedgerVersionRowsByStates(db: DatabaseSync, taskId: string, states: string[]): LedgerVersionRow[] {
  if (states.length === 0) return [];
  const ph = states.map(() => '?').join(',');
  return cachedAll<LedgerVersionRow>(db, `SELECT idx, source, target, node_id, state, state_reason, error FROM ledger WHERE task_id=? AND state IN (${ph}) ORDER BY idx`, taskId, ...states);
}

/** 版本页分页直查（含总数）：states 为 null 时不限状态；managedOrder 将待选择排前、需重译随后，保证跨页仍与页面分组一致。 */
export function listLedgerVersionRowsPaged(db: DatabaseSync, taskId: string, states: string[] | null, offset: number, limit: number, managedOrder = false): { rows: LedgerVersionRow[]; total: number } {
  const where = states && states.length > 0 ? ` WHERE task_id=? AND state IN (${states.map(() => '?').join(',')})` : ' WHERE task_id=?';
  const params: unknown[] = states && states.length > 0 ? [taskId, ...states] : [taskId];
  const totalRow = db.prepare(`SELECT COUNT(*) AS c FROM ledger${where}`).get(...(params as never[])) as { c?: unknown } | undefined;
  const total = typeof totalRow?.c === 'number' && Number.isFinite(totalRow.c) ? totalRow.c : Number(totalRow?.c ?? 0) || 0;
  const order = managedOrder ? " ORDER BY CASE state WHEN 'retranslated' THEN 0 ELSE 1 END, idx" : ' ORDER BY idx';
  const rows = db.prepare(`SELECT idx, source, target, node_id, state, state_reason, error FROM ledger${where}${order} LIMIT ? OFFSET ?`)
    .all(...(params as never[]), limit, offset) as unknown as LedgerVersionRow[];
  return { rows, total };
}

/** 版本页各状态总数（不随分页变化）；未出现的状态返回 0。 */
export function countLedgerVersionStates(db: DatabaseSync, taskId: string, states: string[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const state of states) counts[state] = 0;
  if (states.length === 0) return counts;
  const rows = db.prepare(`SELECT state, COUNT(*) AS c FROM ledger WHERE task_id=? AND state IN (${states.map(() => '?').join(',')}) GROUP BY state`)
    .all(taskId, ...states) as Array<{ state?: unknown; c?: unknown }>;
  for (const row of rows) {
    if (row.state != null) counts[String(row.state)] = Number(row.c ?? 0) || 0;
  }
  return counts;
}

/** 增量校验签名回写（通过时写入、失效时清空）。 */
export function setLedgerValidateSig(db: DatabaseSync, taskId: string, idx: number, sig: string): void {
  cachedPrepare(db, 'UPDATE ledger SET validate_sig=? WHERE task_id=? AND idx=?').run(sig, taskId, idx);
}

export interface RetranslateMarkedRow { idx: number; source_hash?: unknown; target?: unknown; node_id?: unknown }

export function listRetranslateMarked(db: DatabaseSync, taskId: string): RetranslateMarkedRow[] {
  return cachedAll<RetranslateMarkedRow>(db, "SELECT idx, source_hash, target, node_id FROM ledger WHERE task_id=? AND state='needs_retranslate'", taskId);
}

export interface LedgerEntryScanRow { idx: unknown; source?: unknown; target?: unknown; state?: unknown; state_reason?: unknown; source_hash?: unknown; origin?: unknown; validate_sig?: unknown }

export function listLedgerEntriesByTask(db: DatabaseSync, taskId: string): LedgerEntryScanRow[] {
  return cachedAll<LedgerEntryScanRow>(db, 'SELECT idx, source, target, state, state_reason, source_hash, origin FROM ledger WHERE task_id=?', taskId);
}

/**
 * 流式扫描分页：按 idx 稳定排序分批读取（直查不走整表缓存），
 * 供全量校验等长扫描场景边读边处理，避免一次性载入整个任务行集压爆内存。
 * 总数用已有的 countLedgerByTask。
 */
export function listLedgerEntriesByTaskPage(db: DatabaseSync, taskId: string, offset: number, limit: number): LedgerEntryScanRow[] {
  return db.prepare('SELECT idx, source, target, state, state_reason, source_hash, origin, validate_sig FROM ledger WHERE task_id=? ORDER BY idx LIMIT ? OFFSET ?')
    .all(taskId, limit, offset) as unknown as LedgerEntryScanRow[];
}

export function listLedgerSourcesByTask(db: DatabaseSync, taskId: string): { source?: unknown }[] {
  return cachedAll<{ source?: unknown }>(db, "SELECT source FROM ledger WHERE task_id=? AND source IS NOT NULL AND TRIM(source) <> ''", taskId);
}

/** 术语频次预览：返回指定任务（或全部任务）的非空原文，由调用方做大小写不敏感的 Unicode 字面量子串计数。 */
export function listLedgerSourcesForFrequency(db: DatabaseSync, taskId: string): { source?: unknown }[] {
  if (taskId) return listLedgerSourcesByTask(db, taskId);
  return cachedAll<{ source?: unknown }>(db, "SELECT source FROM ledger WHERE source IS NOT NULL AND TRIM(source) <> ''");
}

export interface RetranslateAffectedRow { task_id: unknown; idx: unknown; source?: unknown; target?: unknown; origin?: unknown; state?: unknown; state_reason?: unknown }

export function listLedgerForRetranslateAffected(db: DatabaseSync, taskId: string): RetranslateAffectedRow[] {
  if (taskId) {
    return cachedAll<RetranslateAffectedRow>(db, 'SELECT task_id, idx, source, target, origin, state, state_reason FROM ledger WHERE task_id=?', taskId);
  }
  return cachedAll<RetranslateAffectedRow>(db, 'SELECT task_id, idx, source, target, origin, state, state_reason FROM ledger');
}

export function findLedgerBySourceLike(db: DatabaseSync, like: string, taskId: string): { task_id: unknown; idx: unknown }[] {
  if (taskId) {
    return cachedAll<{ task_id: unknown; idx: unknown }>(db, "SELECT task_id, idx FROM ledger WHERE task_id=? AND source LIKE ? ESCAPE '\\'", taskId, like);
  }
  return cachedAll<{ task_id: unknown; idx: unknown }>(db, "SELECT task_id, idx FROM ledger WHERE source LIKE ? ESCAPE '\\'", like);
}

/** 术语变更联动重置用：按源文 LIKE 预筛并带状态/渠道/原因全字段（JS 侧再按语义匹配器过滤）。 */
export function findLedgerEntriesBySourceLike(db: DatabaseSync, like: string, taskId: string): Array<{ task_id: unknown; idx: unknown; source?: unknown; target?: unknown; state?: unknown; origin?: unknown; state_reason?: unknown }> {
  if (taskId) {
    return cachedAll(db, "SELECT task_id, idx, source, target, state, origin, state_reason FROM ledger WHERE task_id=? AND source LIKE ? ESCAPE '\\'", taskId, like);
  }
  return cachedAll(db, "SELECT task_id, idx, source, target, state, origin, state_reason FROM ledger WHERE source LIKE ? ESCAPE '\\'", like);
}

/**
 * 术语相关预筛（大小写敏感）：SQLite `instr` 区分大小写，避免默认 `LIKE` 的大小写不敏感把
 * `mars`/`MARS` 等异大小写词条带入；JS 侧仍用统一术语匹配器（含词边界）做最终判定。
 */
export function findLedgerEntriesBySourceContains(db: DatabaseSync, term: string, taskId: string): Array<{ task_id: unknown; idx: unknown; source?: unknown; target?: unknown; state?: unknown; origin?: unknown; state_reason?: unknown }> {
  if (taskId) {
    return cachedAll(db, "SELECT task_id, idx, source, target, state, origin, state_reason FROM ledger WHERE task_id=? AND instr(source, ?) > 0", taskId, term);
  }
  return cachedAll(db, "SELECT task_id, idx, source, target, state, origin, state_reason FROM ledger WHERE instr(source, ?) > 0", term);
}

/** 删术语异步重译标记用：大小写敏感预筛（instr）并带源文供统一匹配器过滤。 */
export function findLedgerBySourceContains(db: DatabaseSync, term: string, taskId: string): { task_id: unknown; idx: unknown; source?: unknown }[] {
  if (taskId) {
    return cachedAll<{ task_id: unknown; idx: unknown; source?: unknown }>(db, "SELECT task_id, idx, source FROM ledger WHERE task_id=? AND instr(source, ?) > 0", taskId, term);
  }
  return cachedAll<{ task_id: unknown; idx: unknown; source?: unknown }>(db, "SELECT task_id, idx, source FROM ledger WHERE instr(source, ?) > 0", term);
}

/** 删除条目全部译文版本行（进入需重译/未翻译时只保留台账原文与译文）。 */
export function deleteEntryVersions(db: DatabaseSync, taskId: string, idx: number): void {
  cachedPrepare(db, 'DELETE FROM entry_versions WHERE task_id=? AND idx=?').run(taskId, idx);
}

/**
 * 标记产生待办后把已完成任务回置为待处理（done→pending），避免「进度未满却显示已完成」。
 * 仅 done 状态回置（运行中/导入中等状态不动）；台账标记本身是主语义，
 * tasks 表缺失（如最小测试库）时静默跳过，不因此中断标记。
 */
function resetDoneTaskToPending(db: DatabaseSync, taskId: string): void {
  try {
    cachedPrepare(db, "UPDATE tasks SET status='pending', updated_at=? WHERE id=? AND status='done'").run(Date.now(), taskId);
  } catch { /* 无 tasks 表时跳过状态回置 */ }
}

/** 标记后确保队列中有 pending 行（幂等）：从台账行自带 source_hash 入队。 */
function ensureQueuePendingFromLedger(db: DatabaseSync, taskId: string, idx: number): void {
  cachedPrepare(db, "INSERT OR IGNORE INTO queue (task_id, idx, source_hash, status, preferred_node, priority, avoid_node) SELECT task_id, idx, source_hash, 'pending', NULL, 1, NULL FROM ledger WHERE task_id=? AND idx=?").run(taskId, idx);
}

export function markLedgerRetranslate(db: DatabaseSync, taskId: string, idx: number, stateReason = 'manual', options?: { includeNoTranslation?: boolean }): number {
  // 设计§3：translated/retranslated/failed/kept_original 可设为需重译；
  // no_translation 默认拒绝设为需重译（避免自动联动绕过 no_translation 边界），
  // 仅显式强制入口传 includeNoTranslation 时允许改为需重译并入队。
  // untranslated 已未翻译不变、needs_retranslate 已标记不变（均 changes=0）。
  const stateFilter = options?.includeNoTranslation
    ? "('translated','retranslated','failed','kept_original','no_translation')"
    : "('translated','retranslated','failed','kept_original')";
  const info = cachedPrepare(db, `UPDATE ledger SET state=CASE WHEN target IS NULL OR TRIM(target)='' THEN 'untranslated' ELSE 'needs_retranslate' END, state_reason=CASE WHEN target IS NULL OR TRIM(target)='' THEN NULL ELSE ? END WHERE task_id=? AND idx=? AND state IN ${stateFilter}`).run(stateReason, taskId, idx);
  const n = Number(info?.changes ?? 0);
  if (n > 0) {
    deleteEntryVersions(db, taskId, idx);
    ensureQueuePendingFromLedger(db, taskId, idx);
    resetDoneTaskToPending(db, taskId);
  }
  return n;
}

export function markLedgerNeedsRetranslate(db: DatabaseSync, taskId: string, idx: number, stateReason: string, error?: string): number {
  // 全量校验专用：translated/retranslated 未过门禁(术语/质量)时置 needs_retranslate 并记录原因；
  // 译文为空转 untranslated；进入需重译后清版本行并确保入队（译文仍在台账 target 列）。
  // error 可选：传入失败检查项名（逗号拼接）时一并写入 error 列，与翻译运行待选择结算写 gateFailNames 同口径；
  // 不传则保持现行行为（error 列不动）。
  const info = error !== undefined
    ? cachedPrepare(db, "UPDATE ledger SET state=CASE WHEN target IS NULL OR TRIM(target)='' THEN 'untranslated' ELSE 'needs_retranslate' END, state_reason=CASE WHEN target IS NULL OR TRIM(target)='' THEN NULL ELSE ? END, error=? WHERE task_id=? AND idx=? AND state IN ('translated','retranslated')").run(stateReason, error, taskId, idx)
    : cachedPrepare(db, "UPDATE ledger SET state=CASE WHEN target IS NULL OR TRIM(target)='' THEN 'untranslated' ELSE 'needs_retranslate' END, state_reason=CASE WHEN target IS NULL OR TRIM(target)='' THEN NULL ELSE ? END WHERE task_id=? AND idx=? AND state IN ('translated','retranslated')").run(stateReason, taskId, idx);
  const n = Number(info?.changes ?? 0);
  if (n > 0) {
    deleteEntryVersions(db, taskId, idx);
    ensureQueuePendingFromLedger(db, taskId, idx);
    resetDoneTaskToPending(db, taskId);
  }
  return n;
}

/** 全量校验审校通过后把需重译条目恢复为翻译完成（translated）或待选择（retranslated，译文不变），并删除其队列行。 */
export function restoreLedgerTranslated(db: DatabaseSync, taskId: string, idx: number, state: 'translated' | 'retranslated'): number {
  const info = cachedPrepare(db, "UPDATE ledger SET state=?, state_reason=NULL, error=NULL WHERE task_id=? AND idx=? AND state='needs_retranslate'").run(state, taskId, idx);
  const n = Number(info?.changes ?? 0);
  if (n > 0) cachedPrepare(db, 'DELETE FROM queue WHERE task_id=? AND idx=?').run(taskId, idx);
  return n;
}

/** 需重译条目无译文时降级为未翻译：清版本行并确保入队（原因清空）。 */
export function resetLedgerToUntranslated(db: DatabaseSync, taskId: string, idx: number): number {
  const info = cachedPrepare(db, "UPDATE ledger SET state='untranslated', state_reason=NULL WHERE task_id=? AND idx=? AND state='needs_retranslate' AND (target IS NULL OR TRIM(target)='')").run(taskId, idx);
  const n = Number(info?.changes ?? 0);
  if (n > 0) {
    deleteEntryVersions(db, taskId, idx);
    ensureQueuePendingFromLedger(db, taskId, idx);
    resetDoneTaskToPending(db, taskId);
  }
  return n;
}

export function getLedgerState(db: DatabaseSync, taskId: string, idx: number): { state?: unknown; target?: unknown; origin?: unknown; node_id?: unknown; state_reason?: unknown; error?: unknown } | undefined {
  return cachedGet<{ state?: unknown; target?: unknown; origin?: unknown; node_id?: unknown; state_reason?: unknown; error?: unknown }>(db, 'SELECT state, target, origin, node_id, state_reason, error FROM ledger WHERE task_id=? AND idx=?', taskId, idx);
}

export interface FailedLedgerRow { idx: number; source_hash?: unknown; target?: unknown }

export function listFailedLedgerRows(db: DatabaseSync, taskId: string): FailedLedgerRow[] {
  return cachedAll<FailedLedgerRow>(db, "SELECT idx, source_hash, target FROM ledger WHERE task_id=? AND state='failed'", taskId);
}

export function clearLedgerRetranslate(db: DatabaseSync, taskId: string, idx: number): number {
  const info = cachedPrepare(db, "UPDATE ledger SET state=CASE WHEN target IS NOT NULL AND target != '' THEN 'translated' ELSE 'untranslated' END, state_reason=NULL WHERE task_id=? AND idx=? AND state='needs_retranslate'").run(taskId, idx);
  return Number(info?.changes ?? 0);
}

/** 批量置为翻译完成专用：与逐行设为翻译完成的语义相同（仅 needs_retranslate 生效，空译文降 untranslated），并清失败原因与队列行。 */
export function markLedgerTranslated(db: DatabaseSync, taskId: string, idx: number): number {
  const info = cachedPrepare(db, "UPDATE ledger SET state=CASE WHEN target IS NOT NULL AND target != '' THEN 'translated' ELSE 'untranslated' END, state_reason=NULL, error=NULL WHERE task_id=? AND idx=? AND state='needs_retranslate'").run(taskId, idx);
  const n = Number(info?.changes ?? 0);
  if (n > 0) cachedPrepare(db, 'DELETE FROM queue WHERE task_id=? AND idx=?').run(taskId, idx);
  return n;
}

/** 审校释放：把条目结算为 no_translation（target=源文 trim），并删除其队列行（幂等）。 */
export function settleNoTranslationEntry(db: DatabaseSync, taskId: string, idx: number, reason: string): void {
  cachedPrepare(db, 'UPDATE ledger SET state=?, state_reason=?, target=TRIM(source) WHERE task_id=? AND idx=?').run('no_translation', reason, taskId, idx);
  cachedPrepare(db, 'DELETE FROM queue WHERE task_id=? AND idx=?').run(taskId, idx);
}

/** 全量校验结算：译文与源文相同且源文无可译形态（isUntranslatableShape）→ 保留原文（reason=keep_original），并删除其队列行。 */
export function settleKeptOriginalEntry(db: DatabaseSync, taskId: string, idx: number): void {
  cachedPrepare(db, 'UPDATE ledger SET state=?, state_reason=?, target=source, error=NULL WHERE task_id=? AND idx=?').run('kept_original', 'keep_original', taskId, idx);
  cachedPrepare(db, 'DELETE FROM queue WHERE task_id=? AND idx=?').run(taskId, idx);
}

/** 全量校验复检未过：刷新已在 needs_retranslate 的条目的原因与失败检查项名（状态、队列、版本行不动）。 */
export function updateLedgerNeedsRetranslateReason(db: DatabaseSync, taskId: string, idx: number, stateReason: string, error: string): number {
  const info = cachedPrepare(db, "UPDATE ledger SET state_reason=?, error=? WHERE task_id=? AND idx=? AND state='needs_retranslate'").run(stateReason, error, taskId, idx);
  return Number(info?.changes ?? 0);
}

export function keepOriginalLedgerEntry(db: DatabaseSync, taskId: string, idx: number): number {
  // no_translation 除外（幂等不变更）；origin 仅做人工标记，人工保留统一落 manual + manual_keep。
  const info = cachedPrepare(db, "UPDATE ledger SET target=source, origin='manual', state='kept_original', state_reason='manual_keep', error=NULL WHERE task_id=? AND idx=? AND state<>'no_translation'").run(taskId, idx);
  return Number(info?.changes ?? 0);
}

export function applyLedgerTranslation(db: DatabaseSync, taskId: string, idx: number, target: string, origin: string, state: EntryState, stateReason?: string | null, nodeId?: string | null): void {
  cachedPrepare(db, 'UPDATE ledger SET target=?, origin=?, node_id=?, state=?, state_reason=?, error=NULL WHERE task_id=? AND idx=?').run(
    target, origin, nodeId ?? 'manual', state, stateReason ?? null, taskId, idx
  );
}

export function resetLedgerTargetForRetry(db: DatabaseSync, taskId: string, idx: number): void {
  cachedPrepare(db, "UPDATE ledger SET target=NULL, state='untranslated', state_reason=NULL WHERE task_id=? AND idx=?").run(taskId, idx);
}

export function applySelectedVersionToLedger(db: DatabaseSync, taskId: string, idx: number, target: string | null, state: EntryState, nodeId?: string | null): void {
  // 人工选择版本采纳：origin 记 manual（人工标记），node_id 保留所选版本翻译节点（真实来源）。
  cachedPrepare(db, "UPDATE ledger SET target=?, origin='manual', node_id=?, state=?, state_reason=NULL, error=NULL WHERE task_id=? AND idx=?").run(target, nodeId ?? 'manual', state, taskId, idx);
}

/** 任务是否已有非空译文（用于目标语言锁定判断）。 */
export function hasLedgerTranslatedTarget(db: DatabaseSync, taskId: string): boolean {
  return cachedGet<{ x?: unknown }>(db, "SELECT 1 AS x FROM ledger WHERE task_id=? AND target IS NOT NULL AND target <> '' LIMIT 1", taskId) !== undefined;
}

/** 运行期读取条目 idx 与源文（按 idx 升序；不含译文大字段）。 */
export function listLedgerIdxSourceByTask(db: DatabaseSync, taskId: string): { idx: number; source?: unknown }[] {
  return cachedAll<{ idx: number; source?: unknown }>(db, 'SELECT idx, source FROM ledger WHERE task_id=?', taskId);
}

/** 查询可供同 hash 兄弟条目复用的最近完成译文与翻译节点。 */
export function getLedgerSiblingReuse(db: DatabaseSync, taskId: string, sourceHash: string, selfIdx: number): { target?: unknown; node_id?: unknown } | undefined {
  return cachedGet<{ target?: unknown; node_id?: unknown }>(
    db,
    "SELECT target, node_id FROM ledger WHERE task_id=? AND source_hash=? AND idx<>? AND state IN ('translated','retranslated') AND target IS NOT NULL AND TRIM(target)<>'' ORDER BY idx DESC LIMIT 1",
    taskId, sourceHash, selfIdx,
  );
}

/** 读取台账行的 target 与 source（版本留痕入册用）。 */
export function getLedgerTargetSource(db: DatabaseSync, taskId: string, idx: number): { target?: unknown; source?: unknown } | undefined {
  return cachedGet<{ target?: unknown; source?: unknown }>(db, 'SELECT target, source FROM ledger WHERE task_id=? AND idx=?', taskId, idx);
}

/** 更新台账行的失败检查项名。 */
export function updateLedgerError(db: DatabaseSync, taskId: string, idx: number, error: string): void {
  cachedPrepare(db, 'UPDATE ledger SET error=? WHERE task_id=? AND idx=?').run(error, taskId, idx);
}

/** 待选择条目无候选版本时降级为需重译；有旧译文时恢复前保存的译文。 */
export function demoteLedgerPendingSelectionToNeedsRetranslate(db: DatabaseSync, taskId: string, idx: number, priorTarget: string): number {
  const info = priorTarget
    ? cachedPrepare(db, "UPDATE ledger SET state='needs_retranslate', target=? WHERE task_id=? AND idx=? AND state='retranslated'").run(priorTarget, taskId, idx)
    : cachedPrepare(db, "UPDATE ledger SET state='needs_retranslate' WHERE task_id=? AND idx=? AND state='retranslated'").run(taskId, idx);
  return Number(info?.changes ?? 0);
}

/** 按状态统计任务台账行数（全量校验汇总用）。 */
export function countLedgerByState(db: DatabaseSync, taskId: string, state: string): number {
  return countOf(db, 'SELECT COUNT(*) AS c FROM ledger WHERE task_id=? AND state=?', taskId, state);
}

export interface ImportLedgerOldRow {
  idx?: unknown;
  source_hash?: unknown;
  target?: unknown;
  state?: unknown;
  state_reason?: unknown;
  node_id?: unknown;
  attempts?: unknown;
  duration_ms?: unknown;
}

/** 增量匹配读取基任务台账（仅导入复用所需字段）。 */
export function listImportLedgerOldRows(db: DatabaseSync, taskId: string): ImportLedgerOldRow[] {
  return cachedAll<ImportLedgerOldRow>(db, 'SELECT idx, source_hash, target, state, state_reason, node_id, attempts, duration_ms FROM ledger WHERE task_id=?', taskId);
}

/** 导入批次整行替换台账行（与旧导入 SQL 参数一致）。 */
export function replaceLedgerRowForImport(db: DatabaseSync, r: {
  taskId: string;
  idx: number;
  sourceHash: string;
  source: string | null;
  target: string | null;
  origin: string | null;
  nodeId: string | null;
  attempts: number;
  state: string;
  stateReason: string | null;
  durationMs: number;
  createdAt: number;
}): void {
  cachedPrepare(db, 'INSERT OR REPLACE INTO ledger (task_id, idx, source_hash, source, target, origin, node_id, attempts, state, state_reason, duration_ms, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)')
    .run(r.taskId, r.idx, r.sourceHash, r.source, r.target, r.origin, r.nodeId, r.attempts, r.state, r.stateReason, r.durationMs, r.createdAt);
}

/** 导入完成后按但任务状态计数（导入自动校验后重算 pending / noTranslation）。 */
export function countLedgerPostImportByTask(db: DatabaseSync, taskId: string): { pending?: unknown; no_translation?: unknown } | undefined {
  return cachedGet<{ pending?: unknown; no_translation?: unknown }>(
    db,
    "SELECT COALESCE(SUM(state IN ('untranslated','needs_retranslate')),0) AS pending, COALESCE(SUM(state='no_translation'),0) AS no_translation FROM ledger WHERE task_id=?",
    taskId,
  );
}

export function deleteLedgerByTask(db: DatabaseSync, taskId: string): void {
  cachedPrepare(db, 'DELETE FROM ledger WHERE task_id=?').run(taskId);
}
