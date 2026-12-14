/**
 * 基础设施层：翻译台账持久化。
 */

import type { DatabaseSync } from 'node:sqlite';
import { LedgerRowSchema, type LedgerRow, ENTRY_STATES } from '../../domain/translation/api-schemas.js';

export type EntryState = typeof ENTRY_STATES[number];

/** 台账条目。 */
export interface LedgerEntry {
  taskId: string;
  idx: number;
  sourceHash: string;
  source?: string | undefined;
  target?: string | undefined;
  channel?: string | undefined;
  nodeId?: string | undefined;
  attempts: number;
  error?: string | undefined;
  durationMs?: number | undefined;
  state: EntryState;
  stateReason?: string | undefined;
}

/**
 * 追加或更新台账条目（按 task+idx upsert）。
 * @param db SQLite 数据库。
 * @param e 台账条目。
 */
export function appendLedger(db: DatabaseSync, e: LedgerEntry): void {
  const stmt = db.prepare(`INSERT INTO ledger (task_id, idx, source_hash, source, target, channel, node_id, attempts, error, duration_ms, state, state_reason, created_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(task_id, idx) DO UPDATE SET
      target=excluded.target, channel=excluded.channel, node_id=excluded.node_id,
      attempts=excluded.attempts, error=excluded.error,
      duration_ms=excluded.duration_ms, state=excluded.state, state_reason=excluded.state_reason, created_at=excluded.created_at`);
  stmt.run(e.taskId, e.idx, e.sourceHash, e.source ?? null, e.target ?? null, e.channel ?? null,
    e.nodeId ?? null, e.attempts, e.error ?? null,
    e.durationMs ?? null, e.state, e.stateReason ?? null, Date.now());
}

/**
 * 根据结算结果计算新的 state/stateReason（纯函数，集中维护转移逻辑）。
 * @param prior 之前的 state（可为空，视为 untranslated）
 * @param outcome 结算信号
 * @returns { state, stateReason }
 */
/**
 * 延迟决策记录（t8c/g）：结构失败先在批内换节点重试（全部节点耗尽才
 * gate_failed/structure），不首败即终态——不同节点结构保真度差异大；
 * 混合批中单条结构失败（同节点其余条目通过）不为它重译整批，按 t8d 门禁
 * 失败直接 gate_failed/gate，靠手动重译（mark needs_retranslate 且避开
 * 上次节点）恢复。entry_versions 无 source_hash 列，按
 * (task,idx,source_hash) 的版本级去重需 v3 迁移，暂缓——现行采纳时只保留
 * 最新版本（run-translation 采纳逻辑）兜底，译文与最新版本相同则不重复入册。
 */
export function resolveEntryState(
  prior: EntryState | undefined,
  outcome: {
    ok: boolean;
    isRetranslation: boolean;
    hasHistoryVersions: boolean;
    termGateOk: boolean;
    qaStructureFailed: boolean;
    qaStructureExhausted: boolean;
    qaSemanticFailed: boolean;
    keepOriginalHit: boolean;
    failureType?: string | undefined;
    /** 整批/节点运输错误（t8b）：不结算，调用方回队列 pending 换节点重试。 */
    transportFailed?: boolean | undefined;
    /** 译文等于原文且源文为无可译形态（拟声/重复串/标识符短语）：结算保留原文，不走门禁失败重试。 */
    identicalUntranslatable?: boolean | undefined;
    /** 候选译文为空白：无译文可留存，门禁失败时落 untranslated 而非需重译/门禁未过。 */
    targetEmpty?: boolean | undefined;
  }
): { state: EntryState; stateReason?: string; requeue?: boolean } {
  const priorState = prior ?? 'untranslated';

  // 0. 批量运输/节点错误：不写 failed/gate_failed，整条回队列等待换节点/代理重试
  if (outcome.transportFailed) {
    return { state: priorState, requeue: true };
  }

  // 1. 保留原文自动判定命中（keep 术语版本核对保留，适用时才命中）
  if (outcome.keepOriginalHit) {
    return { state: 'kept_original', stateReason: 'keep_original' };
  }

  // 1.5 译文等于原文且无可译形态：译者原样返回是正确行为，结算保留原文（避免重试耗尽落 gate_failed）
  if (outcome.ok && outcome.identicalUntranslatable) {
    return { state: 'kept_original', stateReason: 'keep_original' };
  }

  // 1.6 无译文门禁失败：没有可保留的译文时回未翻译（由队列重新领取），不进需重译/门禁未过终态
  if (outcome.ok && outcome.targetEmpty && (outcome.qaStructureFailed || outcome.qaSemanticFailed || !outcome.termGateOk)) {
    return { state: 'untranslated' };
  }

  // 2. 结构检查未过且全部节点耗尽（批内已逐节点重试过）
  if (outcome.ok && outcome.qaStructureFailed && outcome.qaStructureExhausted) {
    return { state: 'gate_failed', stateReason: 'structure' };
  }

  // 3. 节点 ok 但术语/QA 门禁未过（含空译文必失败、混合批中单条结构失败）：
  //    结算 gate_failed（target=源文由调用方写入），支持手动重译恢复
  if (outcome.ok && (!outcome.termGateOk || outcome.qaSemanticFailed || outcome.qaStructureFailed)) {
    return { state: 'gate_failed', stateReason: 'gate' };
  }

  // 4. 成功且可采纳（重译采纳 -> retranslated 标记）
  if (outcome.ok) {
    if (outcome.isRetranslation || outcome.hasHistoryVersions) {
      return { state: 'retranslated' };
    }
    return { state: 'translated' };
  }

  // 5. 节点失败（兜底；正常运输失败路径已在第 0 步拦截回队列）
  if (outcome.failureType) {
    return { state: 'failed', stateReason: outcome.failureType };
  }

  // 6. 其余保持前置 state
  return { state: priorState };
}

/**
 * 获取单条台账记录。
 * @param db SQLite 数据库。
 * @param taskId 任务 id。
 * @param idx 条目索引。
 * @returns 台账条目或 undefined。
 */
export function getLedger(db: DatabaseSync, taskId: string, idx: number): LedgerEntry | undefined {
  const row = LedgerRowSchema.nullable().parse(db.prepare('SELECT * FROM ledger WHERE task_id=? AND idx=?').get(taskId, idx));
  if (!row) return undefined;
  return { taskId: row.task_id, idx: row.idx, sourceHash: row.source_hash, source: row.source ?? undefined,
    target: row.target ?? undefined, channel: row.channel ?? undefined, nodeId: row.node_id ?? undefined, attempts: row.attempts,
    error: row.error ?? undefined, durationMs: row.duration_ms ?? undefined, state: row.state, stateReason: row.state_reason ?? undefined };
}

/**
 * 列出任务全部台账记录。
 * @param db SQLite 数据库。
 * @param taskId 任务 id。
 * @returns 台账条目列表。
 */
export function listLedger(db: DatabaseSync, taskId: string): LedgerEntry[] {
  const rows = LedgerRowSchema.array().parse(db.prepare('SELECT * FROM ledger WHERE task_id=?').all(taskId));
  return rows.map(r => ({ taskId: r.task_id, idx: r.idx, sourceHash: r.source_hash, source: r.source ?? undefined,
    target: r.target ?? undefined, channel: r.channel ?? undefined, nodeId: r.node_id ?? undefined, attempts: r.attempts,
    error: r.error ?? undefined, durationMs: r.duration_ms ?? undefined, state: r.state, stateReason: r.state_reason ?? undefined }));
}
