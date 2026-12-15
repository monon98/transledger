import type { DatabaseSync } from 'node:sqlite';
import { cachedPrepare, cachedAll, cachedGet } from '../statement-cache.js';
import { ENTRY_STATES } from '../../../domain/translation/api-schemas.js';

export type EntryState = typeof ENTRY_STATES[number];

export interface LedgerRow {
  task_id: string;
  idx: number;
  source_hash?: unknown;
  target?: unknown;
  source?: unknown;
  channel?: unknown;
  node_id?: unknown;
  attempts?: unknown;
  error?: unknown;
  duration_ms?: unknown;
  state?: unknown;
  state_reason?: unknown;
  created_at?: unknown;
  [key: string]: unknown;
}

export const LEDGER_COLUMNS = 'task_id, idx, source_hash, target, source, channel, node_id, attempts, error, duration_ms, state, state_reason, created_at';

function countOf(db: DatabaseSync, sql: string, ...params: (string | number)[]): number {
  const row = cachedGet<{ c?: unknown }>(db, sql, ...params);
  const v = row?.c;
  return (typeof v === 'number' && Number.isFinite(v)) ? v : Number(v ?? 0) || 0;
}

export function countLedgerByTask(db: DatabaseSync, taskId: string): number {
  return countOf(db, 'SELECT COUNT(*) AS c FROM ledger WHERE task_id=?', taskId);
}

export function countLedgerByState(db: DatabaseSync, taskId: string, state: EntryState): number {
  return countOf(db, 'SELECT COUNT(*) AS c FROM ledger WHERE task_id=? AND state=?', taskId, state);
}

export function countLedgerDoneByTask(db: DatabaseSync, taskId: string): number {
  // 兼容旧调用：success states that have target
  return countOf(db, "SELECT COUNT(*) AS c FROM ledger WHERE task_id=? AND state IN ('translated','needs_retranslate') AND target IS NOT NULL AND target != ''", taskId);
}

export function countLedgerDoneAltByTask(db: DatabaseSync, taskId: string): number {
  // "done" for progress includes: translated, needs_retranslate, no_translation (all have target; retranslated 为待选择不计完成)
  return countOf(db, "SELECT COUNT(*) c FROM ledger WHERE task_id=? AND state IN ('translated','needs_retranslate','no_translation') AND target IS NOT NULL AND target <> ''", taskId);
}

export function countDistinctLedgerIdxByTask(db: DatabaseSync, taskId: string): number {
  return countOf(db, 'SELECT COUNT(DISTINCT idx) c FROM ledger WHERE task_id=?', taskId);
}

export function countLedgerByChannel(db: DatabaseSync, taskId: string, channel: string): number {
  return countOf(db, 'SELECT COUNT(*) c FROM ledger WHERE task_id=? AND channel=?', taskId, channel);
}

const RETRANSLATE_HISTORY_EXISTS = "(SELECT COUNT(*) FROM entry_versions v WHERE v.task_id=l.task_id AND v.idx=l.idx) >= 2";

export function countLedgerRetranslateTotalByTask(db: DatabaseSync, taskId: string): number {
  // 重译率口径：有重译历史的词条 = 版本数>=2 或状态为需重译/待选择（retranslated 现为待选择语义）
  return countOf(db, `SELECT COUNT(*) AS c FROM ledger l WHERE l.task_id=? AND (l.state IN ('needs_retranslate','retranslated') OR ${RETRANSLATE_HISTORY_EXISTS})`, taskId);
}

export function countLedgerRetranslatedByTask(db: DatabaseSync, taskId: string): number {
  // 重译已采纳完成 = translated 且有重译历史（版本数>=2）
  return countOf(db, `SELECT COUNT(*) AS c FROM ledger l WHERE l.task_id=? AND l.state='translated' AND ${RETRANSLATE_HISTORY_EXISTS}`, taskId);
}

export interface TaskStateAggregate {
  total: number;
  done: number;
  noTranslation: number;
  retranslateTotal: number;
  retranslateDone: number;
  stateCounts: Record<string, number>;
}

/**
 * 批量聚合多任务台账计数：单条 GROUP BY 查询替代逐任务多次 COUNT。
 * 口径与逐项计数函数一致：total=全部行；done=translated/needs_retranslate 且译文非空；
 * retranslateTotal=有重译历史（版本数>=2 或需重译/待选择）；retranslateDone=其中已 translated；stateCounts 仅含 ENTRY_STATES 键。
 */
export function countLedgerAggregatesByTasks(db: DatabaseSync, taskIds: string[]): Map<string, TaskStateAggregate> {
  const result = new Map<string, TaskStateAggregate>();
  const init = (): TaskStateAggregate => {
    const stateCounts: Record<string, number> = {};
    for (const s of ENTRY_STATES) stateCounts[s] = 0;
    return { total: 0, done: 0, noTranslation: 0, retranslateTotal: 0, retranslateDone: 0, stateCounts };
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
    if (st === 'translated' || st === 'needs_retranslate') agg.done += ct;
  }
  // 重译历史口径：版本数>=2 的词条一次性聚合（替代逐任务两次 EXISTS 子查询 COUNT），与逐项函数口径一致：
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
    if (agg.retranslateTotal === 0 && agg.retranslateDone === 0) {
      agg.retranslateTotal = (agg.stateCounts['needs_retranslate'] ?? 0) + (agg.stateCounts['retranslated'] ?? 0);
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

/**
 * 台账服务端分页查询（状态/关键词下推 SQL；正则模式在 SQL 过滤结果上再做 JS 正则过滤后切片）。
 * counts 为该任务全量按状态分组计数（不带过滤条件），供复核页汇总展示。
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
    return { rows: rows.slice(q.offset, q.offset + q.limit), total: rows.length, counts };
  }
  const total = countOf(db, `SELECT COUNT(*) AS c FROM ledger WHERE ${whereSql}`, ...params);
  const rows = cachedAll<LedgerRow>(db, `SELECT ${LEDGER_COLUMNS} FROM ledger WHERE ${whereSql} ORDER BY idx LIMIT ? OFFSET ?`, ...params, q.limit, q.offset);
  return { rows, total, counts };
}

export function listLedgerRecent(db: DatabaseSync, limit: number): LedgerRow[] {
  return cachedAll<LedgerRow>(db, `SELECT ${LEDGER_COLUMNS} FROM ledger ORDER BY task_id, idx LIMIT ?`, limit);
}

export interface LedgerExportRow { idx?: unknown; source?: unknown; source_hash?: unknown; target?: unknown; state?: unknown; channel?: unknown }

export function listLedgerExportRows(db: DatabaseSync, taskId: string): LedgerExportRow[] {
  return cachedAll<LedgerExportRow>(db, 'SELECT idx, source, source_hash, target, state, channel FROM ledger WHERE task_id=? ORDER BY idx', taskId);
}

export function listLedgerExportRowsForDelete(db: DatabaseSync, taskId: string): LedgerExportRow[] {
  return cachedAll<LedgerExportRow>(db, 'SELECT idx, source, source_hash, target, state FROM ledger WHERE task_id=? ORDER BY idx', taskId);
}

export interface LedgerVersionRow { idx: number; source?: unknown; target?: unknown; node_id?: unknown; state?: unknown }

export function listLedgerVersionRows(db: DatabaseSync, taskId: string): LedgerVersionRow[] {
  return cachedAll<LedgerVersionRow>(db, 'SELECT idx, source, target, node_id, state FROM ledger WHERE task_id=? ORDER BY idx', taskId);
}

/** 版本页按状态在库内过滤（重译管理只看待选择/需重译，避免全表载入后内存过滤）。 */
export function listLedgerVersionRowsByStates(db: DatabaseSync, taskId: string, states: string[]): LedgerVersionRow[] {
  if (states.length === 0) return [];
  const ph = states.map(() => '?').join(',');
  return cachedAll<LedgerVersionRow>(db, `SELECT idx, source, target, node_id, state FROM ledger WHERE task_id=? AND state IN (${ph}) ORDER BY idx`, taskId, ...states);
}

/** 版本页分页直查（含总数）：states 为 null 时不限状态。 */
export function listLedgerVersionRowsPaged(db: DatabaseSync, taskId: string, states: string[] | null, offset: number, limit: number): { rows: LedgerVersionRow[]; total: number } {
  const where = states && states.length > 0 ? ` WHERE task_id=? AND state IN (${states.map(() => '?').join(',')})` : ' WHERE task_id=?';
  const params: unknown[] = states && states.length > 0 ? [taskId, ...states] : [taskId];
  const totalRow = db.prepare(`SELECT COUNT(*) AS c FROM ledger${where}`).get(...(params as never[])) as { c?: unknown } | undefined;
  const total = typeof totalRow?.c === 'number' && Number.isFinite(totalRow.c) ? totalRow.c : Number(totalRow?.c ?? 0) || 0;
  const rows = db.prepare(`SELECT idx, source, target, node_id, state FROM ledger${where} ORDER BY idx LIMIT ? OFFSET ?`)
    .all(...(params as never[]), limit, offset) as unknown as LedgerVersionRow[];
  return { rows, total };
}

/** 增量校验签名回写（通过时写入、失效时清空）。 */
export function setLedgerValidateSig(db: DatabaseSync, taskId: string, idx: number, sig: string): void {
  cachedPrepare(db, 'UPDATE ledger SET validate_sig=? WHERE task_id=? AND idx=?').run(sig, taskId, idx);
}

export interface RetranslateMarkedRow { idx: number; source_hash?: unknown; target?: unknown; node_id?: unknown }

export function listRetranslateMarked(db: DatabaseSync, taskId: string): RetranslateMarkedRow[] {
  return cachedAll<RetranslateMarkedRow>(db, "SELECT idx, source_hash, target, node_id FROM ledger WHERE task_id=? AND state='needs_retranslate'", taskId);
}

export interface LedgerEntryScanRow { idx: unknown; source?: unknown; target?: unknown; state?: unknown; state_reason?: unknown; source_hash?: unknown; channel?: unknown; validate_sig?: unknown }

export function listLedgerEntriesByTask(db: DatabaseSync, taskId: string): LedgerEntryScanRow[] {
  return cachedAll<LedgerEntryScanRow>(db, 'SELECT idx, source, target, state, state_reason, source_hash, channel FROM ledger WHERE task_id=?', taskId);
}

/**
 * 流式扫描分页：按 idx 稳定排序分批读取（直查不走整表缓存），
 * 供全量校验等长扫描场景边读边处理，避免一次性载入整个任务行集压爆内存。
 * 总数用已有的 countLedgerByTask。
 */
export function listLedgerEntriesByTaskPage(db: DatabaseSync, taskId: string, offset: number, limit: number): LedgerEntryScanRow[] {
  return db.prepare('SELECT idx, source, target, state, state_reason, source_hash, channel, validate_sig FROM ledger WHERE task_id=? ORDER BY idx LIMIT ? OFFSET ?')
    .all(taskId, limit, offset) as unknown as LedgerEntryScanRow[];
}

export function listLedgerSourcesByTask(db: DatabaseSync, taskId: string): { source?: unknown }[] {
  return cachedAll<{ source?: unknown }>(db, "SELECT source FROM ledger WHERE task_id=? AND source IS NOT NULL AND TRIM(source) <> ''", taskId);
}

export interface RetranslateAffectedRow { task_id: unknown; idx: unknown; source?: unknown; target?: unknown; channel?: unknown; state?: unknown }

export function listLedgerForRetranslateAffected(db: DatabaseSync, taskId: string): RetranslateAffectedRow[] {
  if (taskId) {
    return cachedAll<RetranslateAffectedRow>(db, 'SELECT task_id, idx, source, target, channel, state FROM ledger WHERE task_id=?', taskId);
  }
  return cachedAll<RetranslateAffectedRow>(db, 'SELECT task_id, idx, source, target, channel, state FROM ledger');
}

export function findLedgerBySourceLike(db: DatabaseSync, like: string, taskId: string): { task_id: unknown; idx: unknown }[] {
  if (taskId) {
    return cachedAll<{ task_id: unknown; idx: unknown }>(db, "SELECT task_id, idx FROM ledger WHERE task_id=? AND source LIKE ? ESCAPE '\\'", taskId, like);
  }
  return cachedAll<{ task_id: unknown; idx: unknown }>(db, "SELECT task_id, idx FROM ledger WHERE source LIKE ? ESCAPE '\\'", like);
}

/** 术语变更联动重置用：按源文 LIKE 预筛并带状态/渠道/原因全字段（JS 侧再按语义匹配器过滤）。 */
export function findLedgerEntriesBySourceLike(db: DatabaseSync, like: string, taskId: string): Array<{ task_id: unknown; idx: unknown; source?: unknown; state?: unknown; channel?: unknown; state_reason?: unknown }> {
  if (taskId) {
    return cachedAll(db, "SELECT task_id, idx, source, state, channel, state_reason FROM ledger WHERE task_id=? AND source LIKE ? ESCAPE '\\'", taskId, like);
  }
  return cachedAll(db, "SELECT task_id, idx, source, state, channel, state_reason FROM ledger WHERE source LIKE ? ESCAPE '\\'", like);
}

/** 删除条目全部译文版本行（进入需重译/未翻译时只保留台账原文与译文）。 */
export function deleteEntryVersions(db: DatabaseSync, taskId: string, idx: number): void {
  cachedPrepare(db, 'DELETE FROM entry_versions WHERE task_id=? AND idx=?').run(taskId, idx);
}

/** 标记后确保队列中有 pending 行（幂等）：从台账行自带 source_hash 入队。 */
function ensureQueuePendingFromLedger(db: DatabaseSync, taskId: string, idx: number): void {
  cachedPrepare(db, "INSERT OR IGNORE INTO queue (task_id, idx, source_hash, status, preferred_node, priority, avoid_node) SELECT task_id, idx, source_hash, 'pending', NULL, 1, NULL FROM ledger WHERE task_id=? AND idx=?").run(taskId, idx);
}

export function markLedgerRetranslate(db: DatabaseSync, taskId: string, idx: number, stateReason = 'manual'): number {
  // 设计§3：仅 translated/retranslated/failed/kept_original/gate_failed 可置重译；
  // no_translation 确定性拒绝、untranslated 已待译不变、needs_retranslate 已标记不变（均 changes=0）。
  // 译文为空者转 untranslated（无译文可留存）；进入需重译/未翻译后清版本行，只保留台账原文与译文，并确保入队。
  const info = cachedPrepare(db, "UPDATE ledger SET state=CASE WHEN target IS NULL OR TRIM(target)='' THEN 'untranslated' ELSE 'needs_retranslate' END, state_reason=CASE WHEN target IS NULL OR TRIM(target)='' THEN NULL ELSE ? END WHERE task_id=? AND idx=? AND state IN ('translated','retranslated','failed','kept_original','gate_failed')").run(stateReason, taskId, idx);
  const n = Number(info?.changes ?? 0);
  if (n > 0) {
    deleteEntryVersions(db, taskId, idx);
    ensureQueuePendingFromLedger(db, taskId, idx);
  }
  return n;
}

export function markLedgerNeedsRetranslate(db: DatabaseSync, taskId: string, idx: number, stateReason: string, error?: string): number {
  // 全量校验专用：translated/retranslated 未过门禁(术语/质量)时置 needs_retranslate 并记录原因；
  // 译文为空转 untranslated；进入需重译后清版本行并确保入队（译文仍在台账 target 列）。
  // error 可选：传入失败检查项名（逗号拼接）时一并写入 error 列，与翻译运行 gate_failed 写 gateFailNames 同口径；
  // 不传则保持现行行为（error 列不动）。
  const info = error !== undefined
    ? cachedPrepare(db, "UPDATE ledger SET state=CASE WHEN target IS NULL OR TRIM(target)='' THEN 'untranslated' ELSE 'needs_retranslate' END, state_reason=CASE WHEN target IS NULL OR TRIM(target)='' THEN NULL ELSE ? END, error=? WHERE task_id=? AND idx=? AND state IN ('translated','retranslated')").run(stateReason, error, taskId, idx)
    : cachedPrepare(db, "UPDATE ledger SET state=CASE WHEN target IS NULL OR TRIM(target)='' THEN 'untranslated' ELSE 'needs_retranslate' END, state_reason=CASE WHEN target IS NULL OR TRIM(target)='' THEN NULL ELSE ? END WHERE task_id=? AND idx=? AND state IN ('translated','retranslated')").run(stateReason, taskId, idx);
  const n = Number(info?.changes ?? 0);
  if (n > 0) {
    deleteEntryVersions(db, taskId, idx);
    ensureQueuePendingFromLedger(db, taskId, idx);
  }
  return n;
}

/** 全量校验复核通过后把需重译条目恢复为已译/已重译（译文不变），并删除其队列行。 */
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
  }
  return n;
}

export function getLedgerState(db: DatabaseSync, taskId: string, idx: number): { state?: unknown; target?: unknown; channel?: unknown } | undefined {
  return cachedGet<{ state?: unknown; target?: unknown; channel?: unknown }>(db, 'SELECT state, target, channel FROM ledger WHERE task_id=? AND idx=?', taskId, idx);
}

export interface FailedLedgerRow { idx: number; source_hash?: unknown; target?: unknown }

export function listFailedLedgerRows(db: DatabaseSync, taskId: string): FailedLedgerRow[] {
  return cachedAll<FailedLedgerRow>(db, "SELECT idx, source_hash, target FROM ledger WHERE task_id=? AND state='failed'", taskId);
}

export function clearLedgerRetranslate(db: DatabaseSync, taskId: string, idx: number): void {
  cachedPrepare(db, "UPDATE ledger SET state=CASE WHEN target IS NOT NULL AND target != '' THEN 'translated' ELSE 'untranslated' END, state_reason=NULL WHERE task_id=? AND idx=? AND state='needs_retranslate'").run(taskId, idx);
}

/** 批量置为翻译完成专用：与逐行取消重译标记同语义（仅 needs_retranslate 生效，空译文降 untranslated），并清失败原因与队列行。 */
export function markLedgerTranslated(db: DatabaseSync, taskId: string, idx: number): number {
  const info = cachedPrepare(db, "UPDATE ledger SET state=CASE WHEN target IS NOT NULL AND target != '' THEN 'translated' ELSE 'untranslated' END, state_reason=NULL, error=NULL WHERE task_id=? AND idx=? AND state='needs_retranslate'").run(taskId, idx);
  const n = Number(info?.changes ?? 0);
  if (n > 0) cachedPrepare(db, 'DELETE FROM queue WHERE task_id=? AND idx=?').run(taskId, idx);
  return n;
}

/** 列出自动保留原文（kept_original/keep_original）的词条，供保留术语删除后定向重置。 */
export function listKeptOriginalEntries(db: DatabaseSync, taskId?: string): Array<{ task_id: unknown; idx: unknown; source?: unknown }> {
  if (taskId) return cachedAll<{ task_id: unknown; idx: unknown; source?: unknown }>(db, "SELECT task_id, idx, source FROM ledger WHERE state='kept_original' AND state_reason='keep_original' AND task_id=?", taskId);
  return cachedAll<{ task_id: unknown; idx: unknown; source?: unknown }>(db, "SELECT task_id, idx, source FROM ledger WHERE state='kept_original' AND state_reason='keep_original'");
}

/** 复核释放：把条目结算为 no_translation（target=源文 trim），并删除其队列行（幂等）。 */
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

export function keepOriginalLedgerEntry(db: DatabaseSync, taskId: string, idx: number): void {
  // no_translation 除外（幂等不变更）；channel 为纯溯源、不在此改写
  // 手动保留原文（reason=manual_keep，与自动判定 keep_original 分源；channel 纯溯源保持不变）
  cachedPrepare(db, "UPDATE ledger SET target=source, state='kept_original', state_reason='manual_keep', error=NULL WHERE task_id=? AND idx=? AND state<>'no_translation'").run(taskId, idx);
}

export function applyLedgerTranslation(db: DatabaseSync, taskId: string, idx: number, target: string, channel: string, state: EntryState, stateReason?: string | null): void {
  cachedPrepare(db, 'UPDATE ledger SET target=?, channel=?, state=?, state_reason=?, error=NULL WHERE task_id=? AND idx=?').run(
    target, channel, state, stateReason ?? null, taskId, idx
  );
}

export function resetLedgerTargetForRetry(db: DatabaseSync, taskId: string, idx: number): void {
  cachedPrepare(db, "UPDATE ledger SET target=NULL, state='untranslated', state_reason=NULL WHERE task_id=? AND idx=?").run(taskId, idx);
}

export function applySelectedVersionToLedger(db: DatabaseSync, taskId: string, idx: number, target: string | null, state: EntryState): void {
  cachedPrepare(db, 'UPDATE ledger SET target=?, state=?, state_reason=NULL, error=NULL WHERE task_id=? AND idx=?').run(target, state, taskId, idx);
}

export function deleteLedgerByTask(db: DatabaseSync, taskId: string): void {
  cachedPrepare(db, 'DELETE FROM ledger WHERE task_id=?').run(taskId);
}

export function deleteLedgerEntry(db: DatabaseSync, taskId: string, idx: number): void {
  cachedPrepare(db, 'DELETE FROM ledger WHERE task_id=? AND idx=?').run(taskId, idx);
}
