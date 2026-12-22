/**
 * 术语域的公共变更辅助：作用域归一、审计、两态归一、重译联动与源文命中统计。
 * 由术语 CRUD 与术语翻译路由共享，行为与原 glossary-routes 内嵌实现保持一致。
 */

import type { Storage } from '../../../../infrastructure/storage/storage.js';
import { randomUUID } from 'node:crypto';
import { getGlossaryKindTarget, type GlossaryRow } from '../../../../infrastructure/storage/repositories/glossary.js';
import { markLedgerRetranslate, findLedgerEntriesBySourceContains, listLedgerSourcesForFrequency } from '../../../../infrastructure/storage/repositories/ledger.js';
import { containsTerm } from '../../../../domain/term/term-matcher.js';
import { isManualLedgerEntry } from '../../../../domain/translation/manual-entry.js';
import { getTaskTargetLang } from '../../../../infrastructure/storage/repositories/tasks.js';
import { DEFAULT_TARGET_LANG, normalizeTargetLang } from '../../../../domain/translation/languages.js';
import { childLogger, logSwallowed } from '../../../../infrastructure/logging/logger.js';
import { insertAudit } from '../../../../infrastructure/storage/repositories/audit.js';

const log = childLogger('daemon');

const RESETTABLE_LEDGER_STATES = new Set(['translated', 'retranslated', 'kept_original', 'failed']);

export function errMsg(e: unknown): string { return e instanceof Error ? e.message : String(e); }

export type GlossaryChangeHelpers = {
  normalizeTermScope: (raw: unknown) => string;
  normalizeJobScope: (raw: unknown) => string;
  targetLangForScope: (rawScope: unknown) => string;
  auditGlossary: (action: string, term: string, taskId: string, meta: Record<string, unknown>, actor?: string, result?: string) => void;
  normKind: (k: unknown) => 'keep' | 'fixed';
  resetEntriesForGlossaryChange: (term: string, matchKinds: Array<'keep' | 'fixed'>, taskScope: string, opts?: { skipTasksWithTaskLevel?: boolean; newKind?: 'keep' | 'fixed'; newTarget?: string | null }) => { reset: number; skippedManual: number };
  countSourceTermHits: (term: string, taskId: string) => number;
};

export function createGlossaryChangeHelpers(storage: Storage): GlossaryChangeHelpers {
  // 作用域归一：任务与术语接口统一把 null/空串/global/all 视为全局；后台补译任务仍用 all 表示全局。
  const normalizeTermScope = (raw: unknown): string => {
    const value = raw == null ? '' : String(raw).trim();
    return value === 'global' || value === 'all' ? '' : value;
  };
  const normalizeJobScope = (raw: unknown): string => normalizeTermScope(raw) || 'all';
  /** 术语翻译的目标语言跟随作用域任务；全局/无任务作用域使用默认语言。 */
  const targetLangForScope = (rawScope: unknown): string => {
    const scope = normalizeTermScope(rawScope);
    if (!scope) return DEFAULT_TARGET_LANG;
    return normalizeTargetLang(getTaskTargetLang(storage.db, scope)) ?? DEFAULT_TARGET_LANG;
  };
  const auditGlossary = (action: string, term: string, taskId: string, meta: Record<string, unknown>, actor = 'user', result = 'ok'): void => {
    try {
      insertAudit(storage.db, {
        id: randomUUID(),
        taskId: taskId || null,
        actor,
        action,
        target: term,
        result,
        ts: Date.now(),
        meta: JSON.stringify(meta),
      });
    } catch (e) { logSwallowed('glossary-change-helpers.ts', e); }
  };
  // 两态归一：fixed 原样，其余（含存量 candidate）按 keep
  const normKind = (k: unknown): 'keep' | 'fixed' => (k === 'fixed' ? 'fixed' : 'keep');
  /**
   * 术语变更联动重置：源文命中该术语的已结算词条（translated/retranslated/kept_original/
   * failed，由 markLedgerRetranslate 状态门禁把关）置 needs_retranslate(reason=glossary)
   * 并入队，译文保留在台账 target。人工条目（origin=manual / manual_keep）豁免；
   * 全局范围时仍保有同名任务级术语行的任务跳过（由任务级术语管辖）。
   * matchKinds：命中判定口径——keep 词边界、fixed 子串；类型切换时两口径都跑。
   */
  const resetEntriesForGlossaryChange = (term: string, matchKinds: Array<'keep' | 'fixed'>, taskScope: string, opts?: { skipTasksWithTaskLevel?: boolean; newKind?: 'keep' | 'fixed'; newTarget?: string | null }): { reset: number; skippedManual: number } => {
    let reset = 0;
    let skippedManual = 0;
    try {
      const rows = findLedgerEntriesBySourceContains(storage.db, term, taskScope);
      for (const r of rows) {
        const tid = String(r.task_id ?? '');
        const idx = Number(r.idx);
        if (!tid || !Number.isFinite(idx)) continue;
        if (!RESETTABLE_LEDGER_STATES.has(String(r.state ?? ''))) continue;
        if (isManualLedgerEntry(r as { origin?: unknown; state_reason?: unknown })) { skippedManual++; continue; }
        const src = String(r.source ?? '');
        // keep/fixed 与来源预筛统一走大小写敏感匹配器（ASCII 词边界，防 Roberts/Tiffany 之类子串误伤）
        const hit = matchKinds.some((k) => (k === 'keep' || k === 'fixed') && containsTerm(src, term));
        if (!hit) continue;
        // 已符合过滤：现行译文已包含新 fixed 译文（或已含 keep 词）则无需重设为需重译
        if (opts?.newKind === 'fixed' && opts.newTarget && containsTerm(String(r.target ?? ''), opts.newTarget)) continue;
        if (opts?.newKind === 'keep' && containsTerm(String(r.target ?? ''), term)) continue;
        if (!taskScope && opts?.skipTasksWithTaskLevel !== false && getGlossaryKindTarget(storage.db, term, tid)) continue;
        if (markLedgerRetranslate(storage.db, tid, idx, 'glossary') > 0) reset++;
      }
    } catch (e) { log.warn({ term, error: errMsg(e) }, 'glossary change reset failed'); }
    return { reset, skippedManual };
  };

  /** 源文包含该术语字面量的条目数（大小写不敏感，同一词条只计一次，与「源文子串频次」的界面口径一致）。 */
  const countSourceTermHits = (term: string, taskId: string): number => {
    const needle = term.trim().toLowerCase();
    if (!needle) return 0;
    try {
      const rows = listLedgerSourcesForFrequency(storage.db, taskId);
      return rows.filter((r) => String(r.source ?? '').toLowerCase().includes(needle)).length;
    } catch { return 0; }
  };

  return { normalizeTermScope, normalizeJobScope, targetLangForScope, auditGlossary, normKind, resetEntriesForGlossaryChange, countSourceTermHits };
}

export type { GlossaryRow };
