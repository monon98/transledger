/**
 * 守护进程路由（术语表域）：术语的批量删除、增删改查、翻译、重译影响标记等。
 * 由 routes.ts 的 registerRoutes 调用，行为与原内嵌实现保持一致。
 */

import type { FastifyInstance } from 'fastify';
import type { FastifyRequest } from 'fastify';
import type { Storage } from '../../../infrastructure/storage/storage.js';
import { childLogger } from '../../../infrastructure/logging/logger.js';
import { createHash, randomUUID } from 'node:crypto';
import { getGlossaryKindTarget, upsertGlossary, updateFixedGlossaryTargetByTermTask, insertGlossaryRow, deleteGlossaryByTermTask, deleteGlossaryByTermGlobal, batchDeleteCandidateGlossary, listGlossaryTerms, listGlossaryRowsByTerm, countGlossaryFiltered, listGlossaryPage, listGlossaryDedupCandidates, listPendingFixedGlossary, listFixedGlossaryByScope, type GlossaryRow } from '../../../infrastructure/storage/repositories/glossary.js';
import { upsertGlossaryTranslateJob, getGlossaryTranslateJob, markGlossaryTranslateJobCancelRequested, failInterruptedGlossaryTranslateJobs, pruneGlossaryTranslateJobs, type GlossaryTranslateJobRow } from '../../../infrastructure/storage/repositories/glossary-jobs.js';
import { markLedgerRetranslate, getLedgerState, listLedgerEntriesByTask, listLedgerForRetranslateAffected, findLedgerBySourceContains, findLedgerEntriesBySourceContains, listLedgerSourcesForFrequency } from '../../../infrastructure/storage/repositories/ledger.js';
import { containsTerm } from '../../../domain/term/term-matcher.js';
import { detectGlossaryConflicts } from '../../../domain/term/term-conflicts.js';
import { isManualLedgerEntry } from '../../../domain/translation/manual-entry.js';
import { selectTermConsensus, type TermTranslationVote } from '../../../application/term/term-consensus.js';
import { insertQueuePending, updateQueuePendingPreferred } from '../../../infrastructure/storage/repositories/queue.js';
import { listAllTaskIds, setTaskStatusFrom, getTaskTargetLang } from '../../../infrastructure/storage/repositories/tasks.js';
import { DEFAULT_TARGET_LANG, normalizeTargetLang } from '../../../domain/translation/languages.js';
import { listEnabledNodeIds, listNodes } from '../../../infrastructure/storage/repositories/nodes.js';
import { buildNodeAdapterMap } from '../../../infrastructure/nodes/factory.js';
import type { TranslationNode } from '../../../domain/translation/node-port.js';
import { logSwallowed } from '../../../infrastructure/logging/logger.js';
import { insertAudit } from '../../../infrastructure/storage/repositories/audit.js';

type SqlVal = string | number | bigint | null | Uint8Array;
type DbNodeRow = { id: unknown; enabled?: unknown; priority?: unknown; max_chars?: unknown; batch?: unknown; adult?: unknown; failure_count?: unknown; max_concurrent?: unknown };
type GlossaryUpsertBody = { kind?: unknown; target?: unknown; taskId?: unknown; task_id?: unknown; source?: unknown; retranslate?: unknown; count?: unknown; confirmLowFrequency?: unknown; createOnly?: unknown };
type RetranslateAffectedRow = { task_id: unknown; idx: unknown; source?: unknown; target?: unknown; origin?: unknown };

const log = childLogger('daemon');

function errMsg(e: unknown): string { return e instanceof Error ? e.message : String(e); }
function rowCount(v: unknown): number { return (typeof v === 'number' && Number.isFinite(v)) ? v : Number(v ?? 0) || 0; }

export interface GlossaryRouteDeps {
  app: FastifyInstance;
  storage: Storage;
  broadcast: (msg: unknown) => void;
  runInTransaction: <T>(fn: () => T) => T;
  yieldToLoop: () => Promise<void>;
  /** 测试可注入的翻译节点适配器集合；缺省按基础设施工厂构建。 */
  buildAdapters?: () => Map<string, TranslationNode>;
  /** 单个翻译节点术语翻译超时（毫秒），默认 15000；测试可注入短超时。 */
  termTranslateTimeoutMs?: number;
  /** 单个翻译节点术语翻译最大尝试次数（含首次），默认 5，上限 5，仅对失败/超时重试。 */
  termTranslateMaxAttempts?: number;
}

export function validTermTranslation(txt: string, term: string): boolean {
  const t = txt.trim();
  if (!t || t === term.trim()) return false;
  if (t.includes('⟦')) return false;
  if (t.length > Math.max(120, term.length * 5 + 40)) return false;
  return true;
}

type TranslateJobSnapshot = {
  id: string;
  scope: string;
  total: number;
  processed: number;
  okCount: number;
  failCount: number;
  reset: number;
  skippedManual: number;
  status: 'running' | 'done' | 'failed' | 'cancelled';
  startedAt: number;
  finishedAt?: number;
  currentTerm?: string;
  error?: string;
  failures: Array<{ term: string; scope: string; error: string }>;
};

/** 术语翻译一致性优选时同时采样的翻译节点数上限。 */
const TERM_CONSENSUS_SAMPLE = 3;
const RESETTABLE_LEDGER_STATES = new Set(['translated', 'retranslated', 'kept_original', 'failed']);

export function registerGlossaryRoutes({ app, storage, broadcast, runInTransaction, yieldToLoop, buildAdapters: buildAdaptersOverride, termTranslateTimeoutMs, termTranslateMaxAttempts }: GlossaryRouteDeps): void {
  const getAdapterMap = (): Map<string, TranslationNode> => (buildAdaptersOverride ? buildAdaptersOverride() : buildNodeAdapterMap());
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
  const TERM_TRANSLATE_TIMEOUT_MS = Math.max(1, Math.floor(termTranslateTimeoutMs ?? 15000));
  const attemptsInput = Number(termTranslateMaxAttempts ?? 5);
  const TERM_TRANSLATE_MAX_ATTEMPTS = Number.isFinite(attemptsInput)
    ? Math.max(1, Math.min(5, Math.floor(attemptsInput)))
    : 5;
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
    } catch (e) { logSwallowed('glossary-routes.ts', e); }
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

  /**
   * 解析可用翻译节点顺序：优先 enabled 且未熔断/冷却的翻译节点；全部处于冷却时不拿 OPEN 翻译节点硬试，
   * 返回空让上层快速失败；数据库无匹配行时回退适配器全集顺序（测试/自定义翻译节点）。
   */
  const resolveEnabledNodeIds = (adapterMap: Map<string, TranslationNode>): string[] => {
    let matched: Array<{ id: unknown; enabled?: unknown; circuit?: unknown; cooldown_until?: unknown }> = [];
    try {
      matched = listNodes(storage.db).filter((r) => Number(r.enabled) === 1 && adapterMap.has(String(r.id)));
    } catch (e) { logSwallowed('glossary-routes.ts', e); }
    if (matched.length) {
      const now = Date.now();
      const available = matched.filter((r) => {
        if (String(r.circuit ?? 'CLOSED').toUpperCase() === 'OPEN') return false;
        return Number(r.cooldown_until ?? 0) <= now;
      });
      return available.map((r) => String(r.id));
    }
    let enabledIds: string[] = [];
    try { enabledIds = listEnabledNodeIds(storage.db).filter((id) => adapterMap.has(id)); } catch (e) { logSwallowed('glossary-routes.ts', e); }
    return enabledIds.length ? enabledIds : [...adapterMap.keys()];
  };

  /** 鉴权/请求错误等不可重试错误：立即失败，避免 5 次无效重试挂起单术语翻译。 */
  const isNonRetryableTermError = (message: string): boolean => /\b(?:400|401|403|404|405|422)\b|bad request|invalid (?:input|request|param|argument|api)|unsupported|not supported|unauthorized|forbidden|not found|api[-_ ]?key|credential|authentication|鉴权|密钥|不支持/i.test(message);

  /**
   * 单个翻译节点术语翻译：统一加超时与有限重试，避免某个慢翻译节点无限挂起整个补译任务。
   * 仅对抛错、超时或适配器返回 !ok 重试；返回空译文交给上层做有效性校验。
   */
  const translateOnNode = async (adapter: TranslationNode, term: string, targetLang: string = DEFAULT_TARGET_LANG): Promise<{ ok: true; text: string } | { ok: false; error: string }> => {
    let lastErr = 'translate failed';
    for (let attempt = 1; attempt <= TERM_TRANSLATE_MAX_ATTEMPTS; attempt++) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const timeoutPromise = new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error(`timeout after ${TERM_TRANSLATE_TIMEOUT_MS}ms`)), TERM_TRANSLATE_TIMEOUT_MS);
        });
        const r = await Promise.race([adapter.translate({ text: term, targetLang }), timeoutPromise]);
        if (r.ok) return { ok: true, text: r.text ?? '' };
        lastErr = r.error ?? 'translate failed';
        if (isNonRetryableTermError(lastErr)) break;
      } catch (e) {
        lastErr = errMsg(e);
        if (isNonRetryableTermError(lastErr)) break;
      } finally {
        if (timer) clearTimeout(timer);
      }
    }
    return { ok: false, error: lastErr };
  };

  /**
   * 多个翻译节点并行翻译并按票数优选：最多采样 3 个已启用翻译节点，全部返回后按译文完全一致投票，
   * 最高票获胜；平票按翻译节点顺序取最先出现者。仅保留通过 validTermTranslation 的结果。
   */
  const translateTermConsensus = async (term: string, adapterMap?: Map<string, TranslationNode>, nodeIds?: string[], targetLang: string = DEFAULT_TARGET_LANG): Promise<
    | { ok: true; translated: string; nodeId: string; votes: number; sampled: number; unanimous: boolean; candidates: TermTranslationVote[]; attempted: string[]; errors: string[] }
    | { ok: false; error: string }
  > => {
    const map = adapterMap ?? getAdapterMap();
    const ids = (nodeIds ?? resolveEnabledNodeIds(map)).slice(0, TERM_CONSENSUS_SAMPLE);
    if (!ids.length) return { ok: false, error: 'no enabled node' };
    const errors: string[] = [];
    const results = await Promise.all(ids.map(async (nid) => {
      const ad = map.get(nid);
      if (!ad) return null;
      const tr = await translateOnNode(ad, term, targetLang);
      if (!tr.ok) { errors.push(`${nid}: ${tr.error}`); return null; }
      const translated = tr.text.trim();
      if (!validTermTranslation(translated, term)) { errors.push(`${nid}: invalid translation`); return null; }
      return { nodeId: nid, translated };
    }));
    const consensus = selectTermConsensus(results.filter((r): r is { nodeId: string; translated: string } => !!r));
    if (!consensus) return { ok: false, error: errors[0] ?? 'translate failed' };
    if (consensus.sampled > 1 && !consensus.unanimous) {
      log.info({ term, candidates: consensus.candidates, sampled: consensus.sampled }, 'term translation disagreement; picked highest votes by node order');
    }
    if (errors.length) log.warn({ term, attempted: ids, sampled: consensus.sampled, errors }, 'term translation partial failure');
    return { ok: true, ...consensus, attempted: ids, errors };
  };

  /** 服务端术语自动补译：并行采样最多 3 个已启用翻译节点并取最高票译文。 */
  const autoTranslateTerm = async (term: string, targetLang: string = DEFAULT_TARGET_LANG): Promise<
    | { ok: true; translated: string; nodeId: string; votes: number; sampled: number; unanimous: boolean; candidates: TermTranslationVote[] }
    | { ok: false; error: string }
  > => {
    const r = await translateTermConsensus(term, undefined, undefined, targetLang);
    if (!r.ok) return { ok: false, error: r.error };
    return { ok: true, translated: r.translated, nodeId: r.nodeId, votes: r.votes, sampled: r.sampled, unanimous: r.unanimous, candidates: r.candidates };
  };

  // 批量删除低频候选术语：仅 kind=candidate 且 count<=maxCount，按 scope（global/任务id/all）限定。
  // 注册在 /glossary/:term 之前，避免参数路由捕获 batch-delete。
  app.post('/glossary/batch-delete', { schema: { body: { type: 'object', properties: { maxCount: { type: 'number' }, max_count: { type: 'number' }, scope: { type: 'string' }, taskId: { type: 'string' }, task_id: { type: 'string' } }, additionalProperties: false } } }, async (req) => {
    const body = req.body as { maxCount?: unknown; max_count?: unknown; scope?: unknown; taskId?: unknown; task_id?: unknown } | null;
    const maxCount = Number(body?.maxCount ?? body?.max_count);
    if (!Number.isFinite(maxCount) || maxCount < 0) return { ok: false, error: 'maxCount 无效' };
    const scope = body?.scope ?? body?.taskId ?? body?.task_id;
    const deleted = batchDeleteCandidateGlossary(storage.db, { maxCount, scope });
    if (deleted) log.info({ deleted, maxCount, scope: scope ?? 'all' }, 'glossary batch delete by count');
    const batchTaskId = scope && scope !== 'global' && scope !== 'all' ? String(scope) : '';
    if (deleted) auditGlossary('glossary.batch-delete', 'batch-delete', batchTaskId, { deleted, maxCount, scope: scope ?? 'all' });
    return { ok: true, deleted, maxCount };
  });

  // 人工添加术语前的频次预览：返回当前作用域源文子串命中数与低频标记（<5）
  app.get('/glossary/:term/frequency', { schema: { params: { type: 'object', required: ['term'], properties: { term: { type: 'string' } } }, querystring: { type: 'object', properties: { taskId: { type: 'string' }, task_id: { type: 'string' } } } } }, async (req: FastifyRequest<{ Params: { term: string }; Querystring: { taskId?: string; task_id?: string } }>) => {
    const { term } = req.params;
    const taskId = normalizeTermScope(req.query?.taskId ?? req.query?.task_id);
    try {
      const count = countSourceTermHits(term, taskId);
      // 同范围已存在同名术语时一并返回，供「加入术语」前置拦截重复添加
      const existing = getGlossaryKindTarget(storage.db, term, taskId);
      return {
        ok: true, term, taskId, count, lowFrequency: count < 5,
        exists: !!existing,
        existing: existing ? {
          kind: normKind(existing.kind),
          target: existing.target != null ? String(existing.target) : null,
          source: existing.source === 'manual' ? 'manual' : 'extracted',
          count: Number(existing.count ?? 1),
        } : null,
      };
    } catch (e) { return { ok: false, term, taskId, count: 0, lowFrequency: true, error: errMsg(e) }; }
  });

  app.post('/glossary/:term', { schema: { body: { type: 'object', properties: { kind: { type: 'string' }, target: { type: ['string', 'null'] }, taskId: { type: 'string' }, task_id: { type: 'string' }, source: { type: 'string' }, retranslate: { type: 'boolean' }, count: { type: 'number' }, confirmLowFrequency: { type: 'boolean' }, createOnly: { type: 'boolean' } }, additionalProperties: false } } }, async (req: FastifyRequest<{ Params: { term: string } }>) => {
    const { term } = req.params;
    const body = req.body as GlossaryUpsertBody | null;
    const taskIdNorm = normalizeTermScope(body?.taskId ?? body?.task_id);
    const g = getGlossaryKindTarget(storage.db, term, taskIdNorm);
    // 新增专用入口（前端「加入术语」）：当前范围已有同名行时拒绝重复添加，不覆盖既有 kind/target/source。
    // 内联编辑不传 createOnly，仍按 upsert 更新既有行。
    if (body?.createOnly === true && g) {
      return {
        ok: false, error: 'exists',
        message: '术语在当前范围已存在，请直接编辑列表中已有行',
        existing: {
          kind: normKind(g.kind),
          target: g.target != null ? String(g.target) : null,
          source: g.source === 'manual' ? 'manual' : 'extracted',
          count: Number(g.count ?? 1),
        },
      };
    }
    const kind = normKind(body?.kind ?? g?.kind ?? 'keep');
    // 显式提交的译文视为人工决定（manual），即使既有行是自动补译；仅修改类型/频次/来源时不擅自改写来源。
    const targetProvided = body?.target !== undefined;
    const target = body?.target !== undefined ? body.target : (g?.target ?? null);
    // 保留原文类型不保存译文（选择保留原文时删除对应译文）
    const finalTarget = kind === 'keep' ? null : target;
    const finalTargetStr = finalTarget != null ? String(finalTarget) : null;
    const prevKind = g ? normKind(g.kind) : null;
    const prevTarget = g ? (g.target != null ? String(g.target) : null) : null;
    const prevTargetSource: 'auto' | 'manual' = g?.target_source === 'manual' ? 'manual' : 'auto';
    const prevTargetNodeId = g?.target_node_id != null ? String(g.target_node_id) : null;
    const prevReviewedAt = g?.reviewed_at != null && Number.isFinite(Number(g.reviewed_at)) ? Number(g.reviewed_at) : null;
    // 变更检测：新增、类型切换、fixed 译文修改才触发联动重置；完全未变不动
    const changed = !g || prevKind !== kind || prevTarget !== finalTargetStr;
    // 未显式指定来源时保留既有来源（内联编辑只传 kind/target/taskId，不能把人工术语改回自动抽取）
    const sourceIn = body?.source === 'manual' || body?.source === 'extracted'
      ? body.source
      : (g?.source === 'manual' ? 'manual' : 'extracted');
    // 频次：显式传入优先；否则人工术语（新增或编辑）按统一匹配器重算源文命中数，
    // 自动抽取术语编辑时保留原有频次，避免任何编辑路径把人工/自动行的 count 覆写成 1。
    const prevCountNum = Number(g?.count ?? 1);
    const prevCount = Number.isFinite(prevCountNum) && prevCountNum >= 1 ? prevCountNum : 1;
    let countIn: number;
    if (body?.count != null) {
      countIn = Number(body.count);
    } else if (sourceIn === 'manual') {
      try {
        countIn = Math.max(1, countSourceTermHits(term, taskIdNorm));
      } catch { countIn = prevCount; }
    } else {
      countIn = prevCount;
    }
    // 人工新增术语低频确认：少于 5 次时，未显式确认则不入库，返回需确认标记
    if (sourceIn === 'manual' && !g && countIn < 5 && body?.confirmLowFrequency !== true) {
      return { ok: false, lowFrequency: true, count: countIn, needsConfirm: true };
    }
    // 译文 provenance：显式提交 target 且为 fixed 非空译文 → manual；否则保留既有来源（keep/空 fixed 为 auto）。
    let targetSource: 'auto' | 'manual' = 'auto';
    let targetNodeId: string | null = null;
    let reviewedAt: number | null = null;
    if (kind === 'fixed' && finalTargetStr != null && finalTargetStr.trim() !== '') {
      if (targetProvided) {
        targetSource = 'manual';
        reviewedAt = Date.now();
      } else {
        targetSource = prevTargetSource;
        targetNodeId = prevTargetNodeId;
        reviewedAt = prevReviewedAt;
      }
    }
    upsertGlossary(storage.db, { term, kind: String(kind), target: finalTarget != null ? String(finalTarget) : null, taskId: taskIdNorm, retranslate: body?.retranslate ? 1 : 0, count: countIn, createdAt: Date.now(), source: sourceIn, targetSource, targetNodeId, reviewedAt });
    let reset = 0;
    let skippedManual = 0;
    const applyReset = (result: { reset: number; skippedManual: number }): void => {
      reset += result.reset;
      skippedManual += result.skippedManual;
    };
    const matchKinds = prevKind && prevKind !== kind ? [prevKind, kind] : [kind];
    // 空 fixed：允许保存但不触发译后重置，由服务端自动补译；补译成功后回填 fixed 行并联动重置。
    if (kind === 'fixed' && !finalTargetStr) {
      // 类型由 keep 切到 fixed 时 keep 规则已移除，先重置受 keep 约束的条目（即使补译失败也不沿用旧 keep）
      if (changed && prevKind && prevKind !== kind) {
        applyReset(resetEntriesForGlossaryChange(term, matchKinds, taskIdNorm, { newKind: kind, newTarget: null }));
      }
      const auto = await autoTranslateTerm(term, targetLangForScope(taskIdNorm));
      if (!auto.ok) {
        log.warn({ term, kind, taskId: taskIdNorm || 'all', error: auto.error }, 'empty fixed term auto translation pending');
        auditGlossary('glossary.upsert', term, taskIdNorm, { scope: taskIdNorm || 'global', kind, target: null, prevKind, prevTarget: prevTarget ? prevTarget.slice(0, 120) : null, source: sourceIn, targetSource, changed, reset, skippedManual, pendingTranslation: true, translationError: auto.error.slice(0, 200) });
        return { ok: true, reset, skippedManual, pendingTranslation: true, translationError: auto.error };
      }
      // 仅回填当前作用域的 fixed 行；keep 行不写译文
      updateFixedGlossaryTargetByTermTask(storage.db, term, taskIdNorm, auto.translated, { targetSource: 'auto', nodeId: auto.nodeId });
      applyReset(resetEntriesForGlossaryChange(term, matchKinds, taskIdNorm, { newKind: 'fixed', newTarget: auto.translated }));
      if (reset > 0) log.info({ term, kind, taskId: taskIdNorm || 'all', reset }, 'glossary changed (auto translated): reset affected entries to needs_retranslate');
      auditGlossary('glossary.upsert', term, taskIdNorm, { scope: taskIdNorm || 'global', kind, target: auto.translated.slice(0, 120), prevKind, prevTarget: prevTarget ? prevTarget.slice(0, 120) : null, source: sourceIn, targetSource: 'auto', changed, reset, skippedManual, autoTranslated: true, nodeId: auto.nodeId });
      return { ok: true, reset, skippedManual, translated: auto.translated, nodeId: auto.nodeId, votes: auto.votes, sampled: auto.sampled, autoTranslated: true };
    }
    if (changed) {
      applyReset(resetEntriesForGlossaryChange(term, matchKinds, taskIdNorm, { newKind: kind, newTarget: finalTargetStr }));
      if (reset > 0) log.info({ term, kind, taskId: taskIdNorm || 'all', reset }, 'glossary changed: reset affected entries to needs_retranslate');
    }
    auditGlossary('glossary.upsert', term, taskIdNorm, { scope: taskIdNorm || 'global', kind, target: finalTargetStr ? finalTargetStr.slice(0, 120) : null, prevKind, prevTarget: prevTarget ? prevTarget.slice(0, 120) : null, source: sourceIn, targetSource, targetNodeId, changed, reset, skippedManual });
    return { ok: true, reset, skippedManual };
  });
  app.post('/glossary/:term/translate', { schema: { body: { type: 'object', properties: { taskId: { type: 'string' }, task_id: { type: 'string' }, nodeId: { type: 'string' }, node_id: { type: 'string' }, includeManual: { type: 'boolean' } }, additionalProperties: false } } }, async (req: FastifyRequest<{ Params: { term: string } }>) => {
    const { term } = req.params;
    const body = req.body as { taskId?: unknown; task_id?: unknown; nodeId?: unknown; node_id?: unknown; includeManual?: unknown } | null;
    const taskId = body?.taskId ?? body?.task_id ?? null;
    const includeManual = body?.includeManual === true;
    const nodeIdRaw = body?.nodeId ?? body?.node_id ?? null;
    const nodeId = nodeIdRaw != null ? String(nodeIdRaw) : null;
    const taskIdNormTr = taskId ? String(taskId) : '';
    const g = getGlossaryKindTarget(storage.db, term, taskIdNormTr);
    const kind = normKind(g?.kind ?? 'keep');
    const target = g?.target ?? term;
    // 找出包含该术语的词条
    const tasks: string[] = taskId ? [String(taskId)] : listAllTaskIds(storage.db);
    let count = 0;
    let skippedManual = 0;
    for (const tid of tasks) {
      const rows = listLedgerEntriesByTask(storage.db, tid);
      for (const r of rows) {
        if (r.source == null || !containsTerm(String(r.source), term)) continue;
        // 跳过 no_translation 状态的词条（确定性无需翻译，拒绝设为需重译）
        if (r.state === 'no_translation') continue;
        // 默认豁免人工条目（origin=manual / manual_keep），避免自动批量标记覆盖人工决定。
        if (!includeManual && isManualLedgerEntry(r)) { skippedManual++; continue; }
        // 设为需重译
        markLedgerRetranslate(storage.db, tid, Number(r.idx));
        // 重新入队（若未在队列）
        try { insertQueuePending(storage.db, { taskId: tid, idx: Number(r.idx), sourceHash: createHash('sha256').update(String(r.source)).digest('hex'), preferredNode: nodeId, priority: 1 }); } catch (e) { logSwallowed('glossary-routes.ts', e); }
        // 若已存在队列行，重置为 pending 并提升优先级、更新翻译节点
        try { updateQueuePendingPreferred(storage.db, { taskId: tid, idx: Number(r.idx), preferredNode: nodeId }); } catch (e) { logSwallowed('glossary-routes.ts', e); }
        count++;
      }
      // 将任务状态置为 pending，便于重新运行
      try { setTaskStatusFrom(storage.db, tid, 'pending', Date.now(), ['done', 'running', 'pending_delete']); } catch (e) { logSwallowed('glossary-routes.ts', e); }
    }
    broadcast({ type: 'glossary-translated', term, kind, target, count });
    auditGlossary('glossary.translate', term, taskIdNormTr, { kind, target: String(target).slice(0, 120), affected: count, skippedManual, includeManual, nodeId });
    return { ok: true, term, kind, target, affected: count, skippedManual };
  });

  // 同一作用域+术语的翻译请求单飞，防止连续点击/多标签页并发重复调用翻译节点。
  const singleTranslateInflight = new Set<string>();
  // 候选译文是第一次多节点采样的快照。用户确认时凭短时效、一次性 selectionToken 直接应用，
  // 不重新请求翻译节点，避免结果漂移、重复计费以及两次请求之间术语被改写的竞态。
  type PendingSingleSelection = { term: string; scope: string; expiresAt: number; candidates: TermTranslationVote[] };
  const pendingSingleSelections = new Map<string, PendingSingleSelection>();
  const SINGLE_SELECTION_TTL_MS = 2 * 60 * 1000;
  const runningBatchForScope = (scope: string): string => {
    for (const job of translateJobs.values()) {
      if (job.status !== 'running') continue;
      if (job.scope === scope || job.scope === 'all') return job.id;
    }
    return '';
  };
  app.post('/glossary/:term/translate-single', { schema: { body: { type: 'object', properties: { nodeId: { type: 'string' }, node_id: { type: 'string' }, selectionToken: { type: 'string' }, taskId: { type: 'string' }, task_id: { type: 'string' }, scope: { type: 'string' } }, additionalProperties: false } } }, async (req: FastifyRequest<{ Params: { term: string } }>) => {
    const { term } = req.params;
    const body = req.body as { nodeId?: unknown; node_id?: unknown; selectionToken?: unknown; taskId?: unknown; task_id?: unknown; scope?: unknown } | null;
    const nodeId = body?.nodeId ?? body?.node_id ?? null;
    const selectionToken = body?.selectionToken != null ? String(body.selectionToken) : '';
    const scope = normalizeTermScope(body?.taskId ?? body?.task_id ?? body?.scope);
    const targetLang = targetLangForScope(scope);
    const inflightKey = `${scope || 'global'}:${term}`;
    if (singleTranslateInflight.has(inflightKey)) return { ok: false, busy: true, error: '该术语正在翻译中，请稍后再试' };
    const runningBatchId = runningBatchForScope(scope);
    if (runningBatchId) return { ok: false, busy: true, error: '当前范围正在批量翻译，请等待任务结束后再单独翻译该术语', jobId: runningBatchId };
    singleTranslateInflight.add(inflightKey);
    try {
      const adapterMap = getAdapterMap();
      const wanted = nodeId ? String(nodeId) : '';
      const allRows = listGlossaryRowsByTerm(storage.db, term);
      const rowsInScope = allRows.filter((row) => (scope ? String(row.task_id ?? '') === scope : !row.task_id));
      const fixedRows = rowsInScope.filter((row) => normKind(row.kind) === 'fixed');
      // 待选令牌只保存第一次采样的候选，不提前写库；过期或已被使用的令牌必须让用户重新翻译。
      const now = Date.now();
      const pending = selectionToken ? pendingSingleSelections.get(selectionToken) : undefined;
      if (selectionToken) pendingSingleSelections.delete(selectionToken);
      if (!wanted) {
        if (selectionToken) return { ok: false, error: '请选择要应用的候选译文' };
        if (rowsInScope.length > 0 && fixedRows.length === 0) return { ok: false, error: '保留原文术语不能翻译，请先切换为固定译文' };
        if (rowsInScope.length === 0 && (scope || allRows.length > 0)) return { ok: false, error: '当前范围未找到该术语' };
        // 未指定翻译节点：并行采样最多 3 个已启用翻译节点，返回带票数的候选与推荐译文（不落库）
        const res = await translateTermConsensus(term, undefined, undefined, targetLang);
        if (!res.ok) return { ok: false, error: res.error };
        const issuedAt = Date.now();
        for (const [token, item] of pendingSingleSelections) {
          if (item.expiresAt <= issuedAt) pendingSingleSelections.delete(token);
        }
        while (pendingSingleSelections.size >= 30) {
          const oldest = pendingSingleSelections.keys().next().value;
          if (oldest == null) break;
          pendingSingleSelections.delete(oldest);
        }
        const nextToken = randomUUID();
        pendingSingleSelections.set(nextToken, { term, scope, expiresAt: issuedAt + SINGLE_SELECTION_TTL_MS, candidates: res.candidates });
        return { ok: true, needsSelection: true, candidates: res.candidates, recommended: res.translated, votes: res.votes, sampled: res.sampled, unanimous: res.unanimous, tie: res.sampled > 1 && !res.unanimous, attempted: res.attempted, errors: res.errors, selectionToken: nextToken, selectionExpiresAt: issuedAt + SINGLE_SELECTION_TTL_MS };
      }
      if (rowsInScope.length > 0 && fixedRows.length === 0) {
        return { ok: false, error: 'keep term cannot be translated; switch to fixed first' };
      }
      if (rowsInScope.length === 0 && (scope || allRows.length > 0)) {
        return { ok: false, error: 'term not found in scope' };
      }
      let resolvedNodeId: string;
      let translated: string;
      if (selectionToken) {
        if (!pending) return { ok: false, error: '候选译文已失效，请重新获取候选后再试' };
        if (pending.expiresAt <= now) return { ok: false, error: '候选译文已过期，请重新翻译后再选择' };
        if (pending.term !== term || pending.scope !== scope) return { ok: false, error: '术语或范围已变化，请重新翻译后再选择' };
        const picked = pending.candidates.find((candidate) => candidate.nodeId === wanted);
        if (!picked || !validTermTranslation(picked.translated, term)) return { ok: false, error: '所选候选译文无效，请重新获取候选' };
        resolvedNodeId = picked.nodeId;
        translated = picked.translated;
      } else {
        const adapter = adapterMap.get(wanted) ?? adapterMap.get('google-free');
        if (!adapter) return { ok: false, error: 'no adapter' };
        resolvedNodeId = String((adapter as { id?: unknown }).id ?? wanted);
        const tr = await translateOnNode(adapter, term, targetLang);
        if (!tr.ok) return { ok: false, error: tr.error };
        // 单个翻译节点直译复用与 consensus 相同的译文有效性校验，拒绝空译文/原文回填/异常噪声结果。
        translated = tr.text.trim();
        if (!validTermTranslation(translated, term)) {
          return { ok: false, error: 'invalid translation', nodeId: wanted, resolvedNodeId };
        }
      }
      // 变更检测（快照须在回填前取）：新建 fixed 行或既有 fixed 行译文变化才联动重置
      const fixedChanged = fixedRows.length === 0 || fixedRows.some((r) => (r.target != null ? String(r.target) : null) !== translated);
      let reset = 0;
      let skippedManual = 0;
      const applyReset = (result: { reset: number; skippedManual: number }): void => {
        reset += result.reset;
        skippedManual += result.skippedManual;
      };
      if (allRows.length === 0) {
        // 全库不存在任何行时，才允许在全局范围新建 fixed 行。
        insertGlossaryRow(storage.db, { term, kind: 'fixed', target: translated, taskId: '', retranslate: 0, count: 1, createdAt: Date.now(), source: 'extracted', targetSource: 'manual', targetNodeId: resolvedNodeId, reviewedAt: Date.now() });
        applyReset(resetEntriesForGlossaryChange(term, ['fixed'], '', { newKind: 'fixed', newTarget: translated }));
      } else {
        // 只回填当前作用域的 fixed 行，keep 行不写译文、不改类型。
        // 人工选择翻译节点属于显式覆盖，允许更新既有 manual 译文并记录真实翻译节点。
        const updated = updateFixedGlossaryTargetByTermTask(storage.db, term, scope, translated, { targetSource: 'manual', nodeId: resolvedNodeId, reviewedAt: Date.now(), allowOverwriteManual: true });
        if (updated === 0) return { ok: false, error: '术语已被其他操作修改或删除，请刷新后重试' };
        if (fixedChanged) {
          applyReset(resetEntriesForGlossaryChange(term, ['fixed'], scope, { newKind: 'fixed', newTarget: translated }));
        }
      }
      if (reset > 0) log.info({ term, scope: scope || 'global', reset }, 'glossary translate-single: reset affected entries to needs_retranslate');
      const fallbackFinal = resolvedNodeId !== wanted;
      auditGlossary('glossary.translate-single', term, scope, { scope: scope || 'global', nodeId: wanted, resolvedNodeId, fallback: fallbackFinal, translated: translated.slice(0, 120), targetSource: 'manual', fixedChanged, reset, skippedManual });
      return { ok: true, translated, nodeId: wanted, resolvedNodeId, fallback: fallbackFinal, targetSource: 'manual', targetNodeId: resolvedNodeId, reset, skippedManual };
    } catch (e) {
      return { ok: false, error: errMsg(e) };
    } finally {
      singleTranslateInflight.delete(inflightKey);
    }
  });

  app.post('/glossary/translate-all', { schema: { body: { type: 'object', properties: { scope: { type: 'string' }, nodeId: { type: 'string' }, node_id: { type: 'string' }, taskId: { type: 'string' }, task_id: { type: 'string' }, overwriteManual: { type: 'boolean' } }, additionalProperties: false } } }, async (req) => {
    const body = req.body as { scope?: unknown; nodeId?: unknown; node_id?: unknown; taskId?: unknown; task_id?: unknown; overwriteManual?: unknown } | null;
    const scopeNorm = normalizeTermScope(body?.scope ?? body?.taskId ?? body?.task_id);
    const targetLang = targetLangForScope(scopeNorm);
    const overwriteManual = body?.overwriteManual === true;
    // 一键翻译只处理当前作用域的 fixed 行；keep 行不翻译、不写 target
    try {
      const allRows = listFixedGlossaryByScope(storage.db, scopeNorm || 'global');
      // 默认跳过人工译文（target_source='manual'），仅显式 overwriteManual=true 才覆盖。
      const rows = overwriteManual ? allRows : allRows.filter((r) => String(r.target_source ?? 'auto') !== 'manual');
      const skippedManual = allRows.length - rows.length;
      const activeId = activeTranslateAllJobByScope.get(scopeNorm);
      const active = activeId ? translateJobs.get(activeId) : undefined;
      if (active && active.status === 'running') {
        return { ok: true, jobId: active.id, total: active.total, reused: true, skippedManual, job: { ...active, failures: active.failures.slice(0, 20) } };
      }
      if (!rows.length) {
        return { ok: true, jobId: null, total: 0, okCount: 0, failCount: 0, reset: 0, results: [], skippedManual, message: skippedManual > 0 ? '人工译文术语已跳过（需 overwriteManual=true 才覆盖）' : '没有可一键翻译的 fixed 术语' };
      }
      const job = startTranslateJob({
        idPrefix: 'term-all',
        scope: scopeNorm,
        total: rows.length,
        activeMap: activeTranslateAllJobByScope,
        auditAction: 'glossary.translate-all',
        auditTerm: scopeNorm || 'all',
        auditTaskId: scopeNorm,
        auditActor: 'user',
        auditExtra: { scope: scopeNorm || 'global', overwriteManual, skippedManualTerms: skippedManual },
        jobLabel: 'translate-all',
        run: async (job) => {
          const adapterMap = getAdapterMap();
          const enabledIds = resolveEnabledNodeIds(adapterMap);
          for (const r of rows) {
            if (cancelRequestedJobs.has(job.id)) { job.status = 'cancelled'; break; }
            job.currentTerm = r.term;
            persistJob(job);
            broadcastJob(job);
            try {
              // 一键翻译同样采用多个翻译节点并行一致优选（最多 3 个启用翻译节点）
              const tr = await translateTermConsensus(r.term, adapterMap, enabledIds, targetLang);
              if (cancelRequestedJobs.has(job.id)) { job.status = 'cancelled'; break; }
              if (tr.ok) {
                const translated = tr.translated;
                const prevTargetAll = getGlossaryKindTarget(storage.db, r.term, scopeNorm)?.target;
                const prevTargetStr = prevTargetAll != null ? String(prevTargetAll) : null;
                const updated = updateFixedGlossaryTargetByTermTask(storage.db, r.term, scopeNorm, translated, { targetSource: 'auto', nodeId: tr.nodeId, allowOverwriteManual: overwriteManual });
                if (updated === 0) {
                  job.failCount++;
                  if (job.failures.length < 200) job.failures.push({ term: r.term, scope: scopeNorm || 'global', error: '术语已被修改、删除或人工译文受保护，本次未写入' });
                } else {
                  if (prevTargetStr !== translated) {
                    const resetResult = resetEntriesForGlossaryChange(r.term, ['fixed'], scopeNorm, { newKind: 'fixed', newTarget: translated });
                    job.reset += resetResult.reset;
                    job.skippedManual += resetResult.skippedManual;
                  }
                  job.okCount++;
                }
              } else {
                job.failCount++;
                if (job.failures.length < 200) job.failures.push({ term: r.term, scope: scopeNorm || 'global', error: tr.error ?? 'unknown' });
              }
            } catch (e) {
              job.failCount++;
              if (job.failures.length < 200) job.failures.push({ term: r.term, scope: scopeNorm || 'global', error: errMsg(e) });
            }
            job.processed++;
            persistJob(job);
            broadcastJob(job);
          }
        },
      });
      return { ok: true, jobId: job.id, total: job.total, skippedManual, job: { ...job, failures: [] } };
    } catch (e) {
      return { ok: false, error: errMsg(e) };
    }
  });

  // 空 fixed 术语批量补译队列：异步逐条多个翻译节点聚合 + 回填 + 联动重置，同一 scope 复用运行中任务。
  const translateJobs = new Map<string, TranslateJobSnapshot>();
  const activeTranslateJobByScope = new Map<string, string>();
  const activeTranslateAllJobByScope = new Map<string, string>();
  const cancelRequestedJobs = new Set<string>();
  // 服务重启/路由重建后，遗留的 running 任务不应永远停在运行中。
  try {
    const interrupted = failInterruptedGlossaryTranslateJobs(storage.db, Date.now());
    if (interrupted > 0) log.warn({ interrupted }, 'marked interrupted glossary translate jobs as failed');
  } catch (e) { logSwallowed('glossary-routes.ts', e); }
  const parseFailures = (raw: unknown): Array<{ term: string; scope: string; error: string }> => {
    try {
      const parsed: unknown = JSON.parse(String(raw ?? '[]'));
      if (!Array.isArray(parsed)) return [];
      return parsed.filter((x): x is { term: unknown; scope: unknown; error: unknown } => !!x && typeof x === 'object').map((x) => ({ term: String(x.term ?? ''), scope: String(x.scope ?? 'global'), error: String(x.error ?? '') }));
    } catch { return []; }
  };
  const jobFromRow = (row: GlossaryTranslateJobRow): TranslateJobSnapshot => {
    const status: TranslateJobSnapshot['status'] = row.status === 'cancelled' ? 'cancelled' : row.status === 'failed' ? 'failed' : row.status === 'done' ? 'done' : 'failed';
    const job: TranslateJobSnapshot = {
      id: String(row.id), scope: String(row.scope), total: Number(row.total ?? 0), processed: Number(row.processed ?? 0),
      okCount: Number(row.ok_count ?? 0), failCount: Number(row.fail_count ?? 0), reset: Number(row.reset_count ?? 0),
      skippedManual: Number(row.skipped_manual ?? 0),
      status, startedAt: Number(row.started_at ?? 0),
      failures: parseFailures(row.failures),
    };
    if (row.finished_at != null) job.finishedAt = Number(row.finished_at);
    if (row.current_term != null) job.currentTerm = String(row.current_term);
    if (row.error != null) job.error = String(row.error);
    else if (row.status === 'running') job.error = '服务重启中断';
    return job;
  };
  const persistJob = (job: TranslateJobSnapshot): void => {
    try {
      upsertGlossaryTranslateJob(storage.db, {
        id: job.id, scope: job.scope, status: job.status, total: job.total, processed: job.processed,
        ok_count: job.okCount, fail_count: job.failCount, reset_count: job.reset,
        skipped_manual: job.skippedManual,
        started_at: job.startedAt, finished_at: job.finishedAt ?? null, current_term: job.currentTerm ?? null,
        error: job.error ?? null, failures: JSON.stringify(job.failures), cancel_requested: (job.status === 'cancelled' || cancelRequestedJobs.has(job.id)) ? 1 : 0, updated_at: Date.now(),
      });
    } catch (e) { logSwallowed('glossary-routes.ts', e); }
  };
  const broadcastJob = (job: TranslateJobSnapshot): void => {
    try { broadcast({ type: 'glossary-translate-job', job: { ...job, failures: job.failures.slice(0, 20) } }); } catch (e) { logSwallowed('glossary-routes.ts', e); }
  };
  const pruneTranslateJobs = (): void => {
    if (translateJobs.size > 30) {
      for (const [id, j] of translateJobs) {
        if (translateJobs.size <= 30) break;
        if (j.status !== 'running') { translateJobs.delete(id); cancelRequestedJobs.delete(id); }
      }
    }
    try { pruneGlossaryTranslateJobs(storage.db, 30); } catch (e) { logSwallowed('glossary-routes.ts', e); }
  };

  /** 创建术语异步翻译任务：立即返回快照，后台执行 run 并持续落库/广播进度，结束统一收口与审计。 */
  const startTranslateJob = (opts: {
    idPrefix: string;
    scope: string;
    total: number;
    activeMap: Map<string, string>;
    auditAction: string;
    auditTerm: string;
    auditTaskId: string;
    auditActor: 'user' | 'system';
    auditExtra?: Record<string, unknown>;
    jobLabel: string;
    run: (job: TranslateJobSnapshot) => Promise<void>;
  }): TranslateJobSnapshot => {
    const job: TranslateJobSnapshot = {
      id: `${opts.idPrefix}-${Date.now()}-${randomUUID().slice(0, 8)}`,
      scope: opts.scope,
      total: opts.total,
      processed: 0,
      okCount: 0,
      failCount: 0,
      reset: 0,
      skippedManual: 0,
      status: 'running',
      startedAt: Date.now(),
      failures: [],
    };
    translateJobs.set(job.id, job);
    opts.activeMap.set(opts.scope, job.id);
    persistJob(job);
    pruneTranslateJobs();
    broadcastJob(job);
    void (async () => {
      try {
        await opts.run(job);
        if (job.status === 'running') job.status = 'done';
      } catch (e) {
        job.status = 'failed';
        job.error = errMsg(e);
      } finally {
        job.finishedAt = Date.now();
        delete job.currentTerm;
        opts.activeMap.delete(opts.scope);
        cancelRequestedJobs.delete(job.id);
        persistJob(job);
        pruneTranslateJobs();
        broadcastJob(job);
        log.info({ jobId: job.id, scope: opts.scope, total: job.total, ok: job.okCount, fail: job.failCount, reset: job.reset, skippedManual: job.skippedManual, status: job.status }, `glossary ${opts.jobLabel} finished`);
        auditGlossary(opts.auditAction, opts.auditTerm, opts.auditTaskId, {
          jobId: job.id, total: job.total, okCount: job.okCount, failCount: job.failCount, reset: job.reset, skippedManual: job.skippedManual, status: job.status,
          ...(opts.auditExtra ?? {}),
        }, opts.auditActor, job.status === 'done' ? 'ok' : job.status === 'cancelled' ? 'cancelled' : 'failed');
      }
    })();
    return job;
  };

  app.post('/glossary/translate-pending', { schema: { body: { type: 'object', properties: { scope: { type: 'string' }, taskId: { type: 'string' }, task_id: { type: 'string' } }, additionalProperties: false } } }, async (req) => {
    const body = req.body as { scope?: unknown; taskId?: unknown; task_id?: unknown } | null;
    // global 与 all 都是全部任务；显式空串沿用「全部待补译」历史约定，禁止把 global 当成某个任务 ID。
    const raw = body?.scope ?? body?.taskId ?? body?.task_id;
    const scope = normalizeJobScope(raw);
    try {
      const activeId = activeTranslateJobByScope.get(scope);
      const active = activeId ? translateJobs.get(activeId) : undefined;
      if (active && active.status === 'running') {
        return { ok: true, jobId: active.id, total: active.total, reused: true, skippedManual: active.skippedManual, job: { ...active, failures: active.failures.slice(0, 20) } };
      }
      const rows = listPendingFixedGlossary(storage.db, scope);
      if (!rows.length) return { ok: true, jobId: null, total: 0, skippedManual: 0, message: '没有待补译术语' };
      const job = startTranslateJob({
        idPrefix: 'term',
        scope,
        total: rows.length,
        activeMap: activeTranslateJobByScope,
        auditAction: 'glossary.translate-pending',
        auditTerm: scope,
        auditTaskId: scope !== 'all' && scope !== 'global' ? scope : '',
        auditActor: 'system',
        jobLabel: 'translate-pending',
        run: async (job) => {
          const adapterMap = getAdapterMap();
          const enabledIds = resolveEnabledNodeIds(adapterMap);
          for (const row of rows) {
            if (cancelRequestedJobs.has(job.id)) { job.status = 'cancelled'; break; }
              const taskIdRow = String(row.task_id ?? '');
              const targetLang = targetLangForScope(taskIdRow);
            try {
              job.currentTerm = row.term;
              persistJob(job);
              broadcastJob(job);
              const tr = await translateTermConsensus(row.term, adapterMap, enabledIds, targetLang);
              if (cancelRequestedJobs.has(job.id)) { job.status = 'cancelled'; break; }
              if (tr.ok) {
                // 仅当该作用域 fixed 行仍为空时才回填，避免覆盖期间的人工修改
                const current = getGlossaryKindTarget(storage.db, row.term, taskIdRow);
                if (normKind(current?.kind) === 'fixed' && !String(current?.target ?? '').trim()) {
                  const updated = updateFixedGlossaryTargetByTermTask(storage.db, row.term, taskIdRow, tr.translated, { targetSource: 'auto', nodeId: tr.nodeId });
                  if (updated > 0) {
                    const resetResult = resetEntriesForGlossaryChange(row.term, ['fixed'], taskIdRow, { newKind: 'fixed', newTarget: tr.translated });
                    job.reset += resetResult.reset;
                    job.skippedManual += resetResult.skippedManual;
                    job.okCount++;
                  }
                }
              } else {
                job.failCount++;
                if (job.failures.length < 200) job.failures.push({ term: row.term, scope: taskIdRow || 'global', error: tr.error });
              }
            } catch (e) {
              job.failCount++;
              if (job.failures.length < 200) job.failures.push({ term: row.term, scope: taskIdRow || 'global', error: errMsg(e) });
            }
            job.processed++;
            persistJob(job);
            broadcastJob(job);
          }
        },
      });
      return { ok: true, jobId: job.id, total: job.total, skippedManual: job.skippedManual, job: { ...job, failures: [] } };
    } catch (e) {
      return { ok: false, error: errMsg(e) };
    }
  });

  app.get('/glossary/translate-jobs/:jobId', { schema: { params: { type: 'object', required: ['jobId'], properties: { jobId: { type: 'string' } } } } }, async (req: FastifyRequest<{ Params: { jobId: string } }>) => {
    const jobId = String(req.params.jobId);
    let job = translateJobs.get(jobId);
    if (!job) {
      try {
        const row = getGlossaryTranslateJob(storage.db, jobId);
        if (row) { job = jobFromRow(row); translateJobs.set(job.id, job); }
      } catch (e) { logSwallowed('glossary-routes.ts', e); }
    }
    if (!job) return { ok: false, error: 'job not found' };
    return { ok: true, job: { ...job, failures: job.failures.slice(0, 200) } };
  });

  app.post('/glossary/translate-jobs/:jobId/cancel', { schema: { params: { type: 'object', required: ['jobId'], properties: { jobId: { type: 'string' } } } } }, async (req: FastifyRequest<{ Params: { jobId: string } }>) => {
    const jobId = String(req.params.jobId);
    const job = translateJobs.get(jobId);
    if (!job) {
      try {
        const row = getGlossaryTranslateJob(storage.db, jobId);
        if (!row) return { ok: false, error: 'job not found' };
        if (row.status === 'running') {
          // 内存中不存在但库中仍为 running：说明是上次进程遗留的僵尸任务，直接收口为已取消。
          const now = Date.now();
          upsertGlossaryTranslateJob(storage.db, { ...row, status: 'cancelled', error: '服务重启中断', finished_at: now, current_term: null, cancel_requested: 1, updated_at: now });
          return { ok: true, job: { ...jobFromRow({ ...row, status: 'cancelled', error: '服务重启中断', finished_at: now, current_term: null, cancel_requested: 1, updated_at: now }), failures: parseFailures(row.failures).slice(0, 20) }, alreadyFinished: true };
        }
        return { ok: true, job: { ...jobFromRow(row), failures: parseFailures(row.failures).slice(0, 20) }, alreadyFinished: true };
      } catch (e) { return { ok: false, error: errMsg(e) }; }
    }
    if (job.status !== 'running') {
      return { ok: true, job: { ...job, failures: job.failures.slice(0, 20) }, alreadyFinished: true };
    }
    cancelRequestedJobs.add(jobId);
    try { markGlossaryTranslateJobCancelRequested(storage.db, jobId, Date.now()); } catch (e) { logSwallowed('glossary-routes.ts', e); }
    return { ok: true, job: { ...job, failures: job.failures.slice(0, 20) } };
  });

  // 术语冲突检测（只读）：跨作用域 kind 不一致、fixed 译文不一致、仅大小写不同的拼写。
  app.get('/glossary/conflicts', { schema: { querystring: { type: 'object', properties: { scope: { type: 'string' } } } } }, async (req: FastifyRequest<{ Querystring: { scope?: string } }>) => {
    try {
      const scopeRaw = req.query?.scope == null ? 'all' : String(req.query.scope);
      let rows = listGlossaryDedupCandidates(storage.db, 'all');
      if (scopeRaw && scopeRaw !== 'all') {
        if (scopeRaw === 'global') rows = rows.filter((r) => !r.task_id);
        else rows = rows.filter((r) => !r.task_id || String(r.task_id) === scopeRaw);
      }
      const conflicts = detectGlossaryConflicts(rows);
      return { ok: true, total: conflicts.length, conflicts };
    } catch (e) {
      return { ok: false, error: errMsg(e), total: 0, conflicts: [] };
    }
  });

  // 不声明 body schema：前端 DELETE 默认不带 body，声明对象型 body 会被 Fastify 400 拒绝（body must be object）。
  // taskId / retranslateAffected 仍兼容 query 与可选 JSON body 两种传法。
  app.delete('/glossary/:term', { schema: { params: { type: 'object', required: ['term'], properties: { term: { type: 'string' } } }, querystring: { type: 'object', properties: { taskId: { type: 'string' }, task_id: { type: 'string' }, retranslateAffected: { type: 'string' }, includeManual: { type: 'string' } } } } }, async (req: FastifyRequest<{ Params: { term: string }; Querystring: { taskId?: string; task_id?: string; retranslateAffected?: string; includeManual?: string }; Body: { taskId?: unknown; task_id?: unknown; retranslateAffected?: unknown; includeManual?: unknown } | null }>) => {
    const { term } = req.params;
    const body = (req.body ?? null) as { taskId?: unknown; task_id?: unknown; retranslateAffected?: unknown; includeManual?: unknown } | null;
    const taskId = String(req.query?.taskId ?? req.query?.task_id ?? body?.taskId ?? body?.task_id ?? '');
    const retranslateAffected = req.query?.retranslateAffected === '1' || body?.retranslateAffected === true;
    const includeManual = req.query?.includeManual === '1' || req.query?.includeManual === 'true' || body?.includeManual === true || body?.includeManual === '1';
    try {
      const existingKind = getGlossaryKindTarget(storage.db, term, taskId)?.kind;
      if (taskId) deleteGlossaryByTermTask(storage.db, term, taskId);
      else deleteGlossaryByTermGlobal(storage.db, term);
      if (existingKind) {
        // 两态术语删除都联动重置：命中词条（已结算各态，人工条目豁免）置 needs_retranslate 并入队，
        // 译文保留在台账 target；全局删除时仍保有同名任务级术语行的任务不重置
        const resetResult = resetEntriesForGlossaryChange(term, [normKind(existingKind)], taskId);
        const reset = resetResult.reset;
        const skippedManual = resetResult.skippedManual;
        if (reset > 0) log.info({ term, kind: normKind(existingKind), reset, taskId: taskId || 'all' }, 'glossary deleted: reset affected entries to needs_retranslate');
        auditGlossary('glossary.delete', term, taskId, { scope: taskId || 'global', kind: normKind(existingKind), reset, resetKept: reset, skippedManual, retranslateAffected });
        return { ok: true, reset, resetKept: reset, skippedManual };
      }
      if (retranslateAffected) {
        // 异步标记受影响词条：SQL 侧 LIKE 过滤 + 分片让出事件循环，避免大 ledger 全表同步扫描阻塞删除响应（此前删除卡顿主因）
        void (async () => {
          try {
            const targets = findLedgerBySourceContains(storage.db, term, taskId)
              .filter((r) => containsTerm(String(r.source ?? ''), term));
            let marked = 0;
            let skippedManual = 0;

            for (let i = 0; i < targets.length; i += 500) {
              const batch = targets.slice(i, i + 500);
              runInTransaction(() => { for (const r of batch) { 
                // 跳过 no_translation 状态的词条
                const row = getLedgerState(storage.db, String(r.task_id), Number(r.idx));
                if (row?.state === 'no_translation') continue;
                if (!includeManual && isManualLedgerEntry(row)) { skippedManual++; continue; }
                if (markLedgerRetranslate(storage.db, String(r.task_id), Number(r.idx)) > 0) marked++;
              } });
              await yieldToLoop();
            }
            log.info({ term, marked, skippedManual, includeManual }, 'async glossary retranslate marking done');
            broadcast({ type: 'glossary-retranslate-done', term, count: marked, skippedManual });
          } catch (e) {
            log.warn({ term, error: errMsg(e) }, 'async glossary retranslate marking failed');
          }
        })();
        auditGlossary('glossary.delete', term, taskId, { scope: taskId || 'global', kind: null, retranslateAffected: true, includeManual, async: true });
        return { ok: true, async: true };
      }
      return { ok: true };
    } catch (e) { return { ok: false, error: errMsg(e) }; }
  });
  // 不声明 body schema：前端以无 body 的 POST 调用，且有调用方把 taskId 放在 query/body 两种位置。
  app.post('/glossary/:term/retranslate-affected', { schema: { params: { type: 'object', required: ['term'], properties: { term: { type: 'string' } } }, querystring: { type: 'object', properties: { taskId: { type: 'string' }, task_id: { type: 'string' }, includeNoTranslation: { type: 'string' }, includeManual: { type: 'string' } } } } }, async (req: FastifyRequest<{ Params: { term: string }; Querystring: { taskId?: string; task_id?: string; includeNoTranslation?: string; includeManual?: string }; Body: { taskId?: unknown; task_id?: unknown; includeNoTranslation?: unknown; includeManual?: unknown } | null }>) => {
    const { term } = req.params;
    const taskId = String(req.query?.taskId ?? req.query?.task_id ?? req.body?.taskId ?? req.body?.task_id ?? '');
    const includeNoTranslation = req.query?.includeNoTranslation === '1' || req.query?.includeNoTranslation === 'true' || req.body?.includeNoTranslation === true || req.body?.includeNoTranslation === '1';
    const includeManual = req.query?.includeManual === '1' || req.query?.includeManual === 'true' || req.body?.includeManual === true || req.body?.includeManual === '1';
    try {
      const rows = listLedgerForRetranslateAffected(storage.db, taskId);
      let n = 0;
      let skippedManual = 0;
      for (const r of rows) {
        // 默认豁免人工条目；显式 includeManual 才纳入强制重译。
        if (!includeManual && isManualLedgerEntry(r as { origin?: unknown; state_reason?: unknown })) { skippedManual++; continue; }
        // 默认跳过 no_translation 状态（确定性无需翻译）；强制重译入口显式 includeNoTranslation 时一并处理
        const state = String(r.state ?? '');
        if (state === 'no_translation' && !includeNoTranslation) continue;
        // retranslated（待选择）与 no_translation 的 target 是回退/原文，不是已采纳译文，不能据此判定已命中术语
        if (state !== 'retranslated' && state !== 'no_translation' && r.target && containsTerm(String(r.target), term)) continue;
        if (r.source && containsTerm(String(r.source), term)) {
          if (markLedgerRetranslate(storage.db, String(r.task_id), Number(r.idx), 'manual', { includeNoTranslation }) > 0) n++;
        }
      }
      auditGlossary('glossary.retranslate-affected', term, taskId, { scope: taskId || 'global', affected: n, skippedManual, includeNoTranslation, includeManual });
      return { ok: true, affected: n, skippedManual };
    } catch (e) { return { ok: false, error: errMsg(e) }; }
  });

  app.get('/glossary', { schema: { querystring: { type: 'object', properties: { scope: { type: 'string' }, kind: { type: 'string' }, pending: { type: 'string' }, q: { type: 'string' }, targetSource: { type: 'string' }, target_source: { type: 'string' }, pageSize: { type: 'string' }, page: { type: 'string' } } } } }, async (req: FastifyRequest<{ Querystring: Record<string, unknown> }>) => {
    try {
      const q = (req?.query ?? {}) as Record<string, unknown>;
      const scope = q.scope === undefined ? 'all' : String(q.scope);
      const kind = q.kind === undefined ? 'all' : String(q.kind);
      const pendingOnly = q.pending === '1' || q.pending === 'true';
      const keyword = (q.q == null ? '' : String(q.q)).trim();
      const targetSourceRaw = q.targetSource ?? q.target_source;
      const targetSource = targetSourceRaw === 'manual' || targetSourceRaw === 'auto' ? targetSourceRaw : 'all';
      const pageSize = Math.min(200, Math.max(1, Number.parseInt(String(q.pageSize ?? '10'), 10) || 10));
      const page = Math.max(1, Number.parseInt(String(q.page), 10) || 1);

      // 全部范围按术语去重：同一术语在多个任务各有一行时只展示一行（全局行优先，其次频次最高任务行，count 求和）；
      // 同时过滤已删除任务残留的孤儿术语行（task_id 指向不存在任务）
      if (scope === 'all' || scope === '') {
        let allRows = listGlossaryDedupCandidates(storage.db, kind);
        if (pendingOnly) allRows = allRows.filter((r) => normKind(r.kind) === 'fixed' && !String(r.target ?? '').trim());
        if (targetSource !== 'all') {
          allRows = allRows.filter((r) => {
            if (!String(r.target ?? '').trim()) return false;
            return targetSource === 'manual' ? r.target_source === 'manual' : String(r.target_source ?? 'auto') !== 'manual';
          });
        }
        const byTerm = new Map<string, GlossaryRow>();
        for (const r of allRows) {
          const cur = byTerm.get(r.term);
          if (!cur) { byTerm.set(r.term, { ...r }); continue; }
          const sumCount = (cur.count ?? 1) + (r.count ?? 1);
          const curGlobal = !cur.task_id;
          const rGlobal = !r.task_id;
          if (rGlobal && !curGlobal) Object.assign(cur, r);
          else if (!curGlobal && !rGlobal && (r.count ?? 1) > (cur.count ?? 1)) cur.task_id = r.task_id;
          if (!cur.target && r.target) cur.target = r.target;
          cur.count = sumCount;
        }
        const deduped = [...byTerm.values()].sort((a, b) => ((b.count ?? 1) - (a.count ?? 1)) || String(a.term).localeCompare(String(b.term)));
        const needle = keyword.toLowerCase();
        const matched = keyword
          ? deduped.filter((r) => String(r.term ?? '').toLowerCase().includes(needle) || String(r.target ?? '').toLowerCase().includes(needle))
          : deduped;
        const total = matched.length;
        return { rows: matched.slice((page - 1) * pageSize, page * pageSize), total, page, pageSize, totalPages: Math.max(1, Math.ceil(total / pageSize)) };
      }
      const total = countGlossaryFiltered(storage.db, { scope, kind, pendingOnly, keyword, targetSource });
      const rows = listGlossaryPage(storage.db, { scope, kind, limit: pageSize, offset: (page - 1) * pageSize, pendingOnly, keyword, targetSource });
      return { rows, total, page, pageSize, totalPages: Math.max(1, Math.ceil(total / pageSize)) };
    } catch { return { rows: [], total: 0, page: 1, pageSize: 10, totalPages: 1 }; }
  });
}
