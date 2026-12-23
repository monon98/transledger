/**
 * 应用层：全量校验服务（validate-all）。
 *
 * 路由 POST /ledger/validate-all 与导入完成结算共用同一份判定逻辑（见 docs/implementation/35）：
 * 有译文行按序跑全部静态规则——R1 文本分流规则注册表（classifyEntryText，命中 → no_translation）、
 * R2 无可译形态判定（isUntranslatableShape，译文===原文时命中 → kept_original）、
 * R3 术语门禁（checkTermGate）、R4 结构检查（structureChecks）、R5 语义检查（semanticChecks）。
 * 失败时把失败检查项名写入 ledger.error 列（逗号拼接，术语门禁记为 term-gate），
 * 并在 summary.byCheck 中按检查项名计数（可重叠）；state_reason 维持 term/qa/term+qa 三维兼容口径。
 */
import { randomUUID, createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { Logger } from 'pino';
import { GlossaryRowSchema } from '../../domain/translation/api-schemas.js';
import { classifyEntryText } from '../../domain/text/rules.js';
import { isUntranslatableShape } from '../../domain/text/special.js';
import { buildTermGateIndex, checkTermGateWithIndex, containsKeepTerm, type TermEntry, type TermGateIndex } from '../term/term-service.js';
import { structureChecks, semanticChecks, allowedResidueWordsFromTerms, buildSemanticCheckIndex, type SemanticCheckIndex, type SemanticCheckOptions } from './qa-gate.js';
import { countLedgerByState, countLedgerByTask, listLedgerEntriesByTaskPage, markLedgerRetranslate, markLedgerNeedsRetranslate, updateLedgerNeedsRetranslateReason, restoreLedgerTranslated, resetLedgerToUntranslated, settleNoTranslationEntry, settleKeptOriginalEntry, resetLedgerTargetForRetry, setLedgerValidateSig } from '../../infrastructure/storage/repositories/ledger.js';
import { insertQueuePending } from '../../infrastructure/storage/repositories/queue.js';
import { hasEntryVersions } from '../../infrastructure/storage/repositories/versions.js';
import { insertAudit } from '../../infrastructure/storage/repositories/audit.js';
import { isCodeSnippetFilterEnabled } from '../../infrastructure/storage/repositories/settings.js';
import { listGlossaryTermTargetsByTaskAndGlobal } from '../../infrastructure/storage/repositories/glossary.js';
import { getLedgerState } from '../../infrastructure/storage/repositories/ledger.js';
import { beginImmediateTransaction, commitTransaction, rollbackTransaction } from '../../infrastructure/storage/transactions.js';
import { logSwallowed } from '../../infrastructure/logging/logger.js';

export interface ValidateAllSummary {
  ok: true;
  taskId: string;
  total: number;
  checked: number;
  passed: number;
  needsRetranslate: number;
  /** 已在 needs_retranslate、本次复检仍未过门禁的条数（与 needsRetranslate 的新置口径分开）。 */
  existingNeedsRetranslate: number;
  /** 无候选版本的 retranslated 待选择条目：本次降级/改判的条数。 */
  releasedZeroCandidate: number;
  /** 校验结束时台账当前状态计数（全任务口径，与 idxFilter 无关）。 */
  currentNeedsRetranslate: number;
  pendingSelection: number;
  untranslatedRemaining: number;
  byReason: { term: number; qa: number; term_qa: number };
  /** 按失败检查项名计数（同一行可计多项；术语门禁失败记 term-gate）。 */
  byCheck: Record<string, number>;
  /** 新增判定序结算数：R1 命中转 no_translation、R2 命中转 kept_original（仅有译文来态）。 */
  byDisposition: { toNoTranslation: number; toKeptOriginal: number };
  releasedKept: number;
  releasedNoTranslation: number;
  releasedToNoTranslation: number;
  restoredNeeds: number;
  resetUntranslated: number;
  skipped: number;
  durationMs: number;
}

export interface ValidateAllDeps {
  db: DatabaseSync;
  taskId: string;
  log?: Pick<Logger, 'info' | 'debug' | 'error'>;
  /** 每页开始前回调；导入路径传入 throwIfImportAborted（抛 IMPORT_ABORTED 中断信号由调用方处置）。 */
  shouldAbort?: () => void;
  /** 每页后让出事件循环（导入路径传入，避免长同步循环占满 HTTP/WS）。 */
  yieldToLoop?: () => Promise<void>;
  /** 每页后进度回调（done=已处理条数）。 */
  onProgress?: (done: number, total: number) => void;
  /** 只验给定 idx 集（基于旧任务导入时跳过复用条目；缺省全量）。过滤外条目不计入 checked/passed，summary.total 为过滤集大小。 */
  idxFilter?: ReadonlySet<number>;
}

/** 审计落库（旁路：失败吞掉，绝不阻断校验主流程）。 */
function auditValidate(db: DatabaseSync, taskId: string, result: string, meta: Record<string, unknown>): void {
  try { insertAudit(db, { id: randomUUID(), taskId: taskId || null, actor: '', action: 'ledger.validate-all', target: taskId, result, ts: Date.now(), meta: JSON.stringify(meta) }); } catch (e) { logSwallowed('validate-all.ts', e); }
}

export async function validateAllEntries(deps: ValidateAllDeps): Promise<ValidateAllSummary> {
  const { db, taskId, log, shouldAbort, yieldToLoop, onProgress, idxFilter } = deps;
  const validateStart = Date.now();
  // 按 100 行分块事务：块内写入合并提交（减少逐行 autocommit 的 fsync)，让步点提交并释放写锁；BEGIN 失败（外部写事务中）降级 autocommit
  let txnOpen = false;
  const beginTxn = (): void => { if (txnOpen) return; for (let attempt = 0; attempt < 10; attempt++) { try { beginImmediateTransaction(db); txnOpen = true; return; } catch { txnOpen = false; } } };
  const commitTxn = (): void => { if (!txnOpen) return; try { commitTransaction(db); } catch (e) { logSwallowed('validate-all.ts', e); } txnOpen = false; };
  const rollbackTxn = (): void => { if (!txnOpen) return; try { rollbackTransaction(db); } catch (e) { logSwallowed('validate-all.ts', e); } txnOpen = false; };
  try {
    const grows = GlossaryRowSchema.partial().array().parse(listGlossaryTermTargetsByTaskAndGlobal(db, taskId));
    const terms: TermEntry[] = grows.map((x) => ({ term: String(x.term ?? ''), translation: String(x.target ?? x.term ?? ''), kind: (x.kind === 'fixed' ? 'fixed' : 'keep') as TermEntry['kind'] }));
    const fixedTermsForQa: Record<string, string[]> = Object.fromEntries(terms.filter((x) => x.kind === 'fixed' && x.translation).map((x) => [x.term, [x.translation]]));
    const coverageTermsForQa: string[] = terms.filter((x) => x.kind === 'keep' || x.kind === 'fixed').map((x) => x.term);
    const allowedResidueWords = allowedResidueWordsFromTerms(terms);
    // 门禁索引：术语门禁与语义检查的预计算结构在本任务校验内只建一次，所有条目/分页复用（本次校验期间术语不变）
    const qaOptions: SemanticCheckOptions = { fixedTerms: fixedTermsForQa, coverageTerms: coverageTermsForQa, allowedResidueWords };
    const qaIndex: SemanticCheckIndex = buildSemanticCheckIndex(qaOptions);
    const termGateIndex: TermGateIndex | null = terms.length > 0 ? buildTermGateIndex(terms) : null;
    // 增量校验签名：via source+target+术语集摘要+规则版本；签名一致的翻译完成行跳过全部门禁（口径 checked/passed 不变）。
    // 规则/门禁逻辑变更时必须递增 RULES_VERSION，否则存量行会被旧签名误跳过。
    // rv6：新增代码片段过滤开关（filterCodeSnippets）——签名纳入该开关，切换开关后同一行会按新口径重判。
    const RULES_VERSION = 'rv6';
    const filterCode = isCodeSnippetFilterEnabled(db);
    const termsDigest = createHash('sha256').update(terms.map((x) => `${x.term.length}:${x.term}${x.kind}${x.translation.length}:${x.translation}`).sort().join('|')).digest('hex').slice(0, 16);
    const sigOf = (source: string, target: string): string => createHash('sha256').update(`${source.length}:${source}${target.length}:${target}${termsDigest}${RULES_VERSION}${filterCode ? '1' : '0'}`).digest('hex').slice(0, 32);
    // 流式分批扫描：总数先取计数，逐页读取逐条判定，避免一次性载入整个任务行集（15 万行级）压爆内存上限
    const total = countLedgerByTask(db, taskId);
    const progressTotal = idxFilter ? idxFilter.size : total;
    log?.info({ taskId, total, scope: idxFilter ? 'incremental' : 'full', terms: terms.length }, 'validate-all started');
    auditValidate(db, taskId, 'started', { total, scope: idxFilter ? 'incremental' : 'full', terms: terms.length });
    let checked = 0; let passed = 0; let skipped = 0;
    let releasedKept = 0; let releasedNoTranslation = 0;
    let releasedToNoTranslation = 0;
    let restoredNeeds = 0; let resetUntranslated = 0;
    let existingNeedsRetranslate = 0;
    let releasedZeroCandidate = 0;
    let processed = 0;
    const keepTerms = terms.filter((x) => x.kind === 'keep').map((x) => x.term);
    const byReason = { term: 0, qa: 0, term_qa: 0 };
    const byCheck: Record<string, number> = {};
    const byDisposition = { toNoTranslation: 0, toKeptOriginal: 0 };

    // 本次校验内缓存：游戏文本同原文/同译文行大量重复，classify 与门禁结果按文本确定性复用（上限防内存膨胀）
    const classifyCache = new Map<string, string | null>();
    const classifyCached = (source: string): { skipReason: string | null } => {
      let v = classifyCache.get(source);
      if (v === undefined) {
        v = classifyEntryText(source, { filterCode }).skipReason;
        if (classifyCache.size > 10000) classifyCache.clear();
        classifyCache.set(source, v);
      }
      return { skipReason: v };
    };
    type GateResult = { termOk: boolean; qaOk: boolean; failedCheckNames: string[] };
    const gateCache = new Map<string, GateResult>();
    const runGateChecks = (source: string, target: string): GateResult => {
      const cacheKey = source + '\u0000' + target;
      const hit = gateCache.get(cacheKey);
      if (hit) return hit;
      const termOk = termGateIndex === null ? true : checkTermGateWithIndex(termGateIndex, source, target).ok;
      const qaResults = [...structureChecks(source, target), ...semanticChecks(source, target, [], qaOptions, qaIndex)];
      const failedQa = qaResults.filter((c) => !c.passed).map((c) => c.name);
      const failedCheckNames = [...(termOk ? [] : ['term-gate']), ...failedQa];
      const result = { termOk, qaOk: failedQa.length === 0, failedCheckNames };
      if (gateCache.size > 10000) gateCache.clear();
      gateCache.set(cacheKey, result);
      return result;
    };
    const countFailedChecks = (names: string[]): void => { for (const n of names) byCheck[n] = (byCheck[n] ?? 0) + 1; };
    /** 有译文行的前置分流：R1 命中转 no_translation、R2 命中转 kept_original；返回 true 表示已结算、跳过后续门禁。 */
    const settleByTextRules = (idx: number, source: string, target: string): boolean => {
      if (source.trim()) {
        const cls = classifyCached(source);
        if (cls.skipReason !== null) {
          try { settleNoTranslationEntry(db, taskId, idx, cls.skipReason); byDisposition.toNoTranslation++; return true; } catch { skipped++; return true; }
        }
      }
      if (target === source && isUntranslatableShape(source)) {
        try { settleKeptOriginalEntry(db, taskId, idx); byDisposition.toKeptOriginal++; } catch { skipped++; }
        return true;
      }
      return false;
    };

    const VALIDATE_PAGE_SIZE = 1000;
    for (let pageOffset = 0; pageOffset < total; pageOffset += VALIDATE_PAGE_SIZE) {
      shouldAbort?.();
      const pageRows = listLedgerEntriesByTaskPage(db, taskId, pageOffset, VALIDATE_PAGE_SIZE);
      beginTxn();
      for (const row of pageRows) {
        const idx = Number(row.idx);
        if (!Number.isFinite(idx)) { skipped++; continue; }
        if (idxFilter && !idxFilter.has(idx)) continue;
        processed++;
        if (processed % 10000 === 0) log?.debug({ taskId, processed, total: progressTotal, checked, skipped, durationMs: Date.now() - validateStart }, 'validate-all progress');
        // 每 100 行让出事件循环：逐行门禁为同步 CPU 工作，大任务整页连跑会把 HTTP 卡 1s+（2026-12-15 实测全量校验期间界面无反应）
        if (processed % 100 === 0) { commitTxn(); await new Promise<void>((resolve) => setImmediate(resolve)); beginTxn(); }
        const state = String(row.state ?? '');
        const source = String(row.source ?? '');
        const target = String(row.target ?? '');
        // 人工调整到最终状态的词条不参与审校（人工录入译文 origin=manual / 人工保留原文 manual_keep）；
        // 非终态的 needs_retranslate 即使渠道为 manual 也不豁免，仍走下方各释放/复检段
        if ((state === 'translated' || state === 'no_translation' || state === 'kept_original') && (String(row.origin ?? '') === 'manual' || String(row.state_reason ?? '') === 'manual_keep')) { skipped++; continue; }
        // 审校释放一：自动判定的 kept_original 源文不再命中当前 keep 术语 → 设为需重译（reason=revalidate），
        // 纠正历史误保留与「基于已有任务导入」继承来的错误终态；手动 manual_keep 不自动释放（用户显式决定，可人工设为需重译）
        if (state === 'kept_original') {
          if (String(row.state_reason ?? '') === 'manual_keep' || keepTerms.some((t) => containsKeepTerm(source, t))) { skipped++; continue; }
          // R1 跳过形态现命中（命令序列等规则新增后存量）→ 转无需翻译，与 translated 来态同口径
          const clsK = source.trim() ? classifyCached(source) : { skipReason: null };
          if (clsK.skipReason) {
            try { settleNoTranslationEntry(db, taskId, idx, clsK.skipReason); releasedToNoTranslation++; } catch { skipped++; }
            continue;
          }
          // R2：译文与源文相同且无可译形态时保留原文判定仍成立（无 keep 术语命中亦然），不释放
          if (target === source && isUntranslatableShape(source)) { skipped++; continue; }
          if (markLedgerRetranslate(db, taskId, idx, 'revalidate') > 0) releasedKept++;
          else skipped++;
          continue;
        }
        // 审校释放二：no_translation 按当前跳过规则重判，不再命中 → 转未翻译并入队；仍命中则保持跳过
        if (state === 'no_translation') {
          if (!source.trim() || classifyCached(source).skipReason !== null) { skipped++; continue; }
          try {
            resetLedgerTargetForRetry(db, taskId, idx);
            insertQueuePending(db, { taskId, idx, sourceHash: String(row.source_hash ?? ''), preferredNode: null, priority: 0 });
            releasedNoTranslation++;
          } catch { skipped++; }
          continue;
        }
        // 审校释放四：manual 标记的 needs_retranslate 若源文现命中跳过规则（notetag/控制码/调用代码等新规则）→ 转 no_translation 结算并删队列行
        if (state === 'needs_retranslate' && String(row.state_reason ?? '') === 'manual') {
          const clsM = source.trim() ? classifyCached(source) : { skipReason: null };
          if (clsM.skipReason) {
            try { settleNoTranslationEntry(db, taskId, idx, clsM.skipReason); releasedToNoTranslation++; } catch { skipped++; }
          } else skipped++;
          continue;
        }
        // 审校释放五：untranslated 若源文现命中跳过规则（导入时规则不存在或旧代码导入的存量）→ 转 no_translation 结算并删队列行
        if (state === 'untranslated') {
          if (!source.trim()) { skipped++; continue; }
          checked++;
          const clsU = classifyCached(source);
          if (clsU.skipReason) {
            try { settleNoTranslationEntry(db, taskId, idx, clsU.skipReason); releasedToNoTranslation++; } catch { skipped++; }
          }
          continue;
        }
        // 审校释放六：needs_retranslate（非 manual）复检当前译文——先跑 R1/R2 分流，再跑术语/QA 门禁：
        // 通过则恢复为翻译完成并删队列行，不通过保持需重译并刷新原因与失败检查项；译文为空降为 untranslated
        if (state === 'needs_retranslate') {
          if (!target.trim()) {
            if (resetLedgerToUntranslated(db, taskId, idx) > 0) resetUntranslated++;
            else skipped++;
            continue;
          }
          checked++;
          if (settleByTextRules(idx, source, target)) continue;
          const gate = runGateChecks(source, target);
          if (gate.termOk && gate.qaOk) {
            const restoredState = 'translated';
            if (restoreLedgerTranslated(db, taskId, idx, restoredState) > 0) { restoredNeeds++; passed++; }
            else skipped++;
          } else {
            const reason = !gate.termOk && !gate.qaOk ? 'term+qa' : !gate.termOk ? 'term' : 'qa';
            countFailedChecks(gate.failedCheckNames);
            existingNeedsRetranslate++;
            try { updateLedgerNeedsRetranslateReason(db, taskId, idx, reason, gate.failedCheckNames.join(',')); } catch { skipped++; }
          }
          continue;
        }
        // retranslated 待选择：有候选版本时保留供人工选版，不做静态审校；
        // 无候选（占位符严格校验失败不入册等）无法“选择”，按需重译结算：命中 R1 转无需翻译，否则设为需重译并入队。
        // 这样历史遗留的无候选待选择在下一次全量校验中可恢复，不再永久卡死。
        if (state === 'retranslated') {
          if (hasEntryVersions(db, taskId, idx)) { skipped++; continue; }
          checked++;
          if (source.trim()) {
            const clsP = classifyCached(source);
            if (clsP.skipReason !== null) {
              try { settleNoTranslationEntry(db, taskId, idx, clsP.skipReason); releasedToNoTranslation++; } catch { skipped++; }
              continue;
            }
          }
          let priorError = '';
          try {
            const er = getLedgerState(db, taskId, idx);
            priorError = String(er?.error ?? '');
          } catch { /* 读取失败时按无先前错误处理 */ }
          let marked = 0;
          try { marked = markLedgerNeedsRetranslate(db, taskId, idx, 'revalidate', priorError || undefined); } catch { skipped++; }
          if (marked > 0) releasedZeroCandidate++; else skipped++;
          continue;
        }
        // 其他非 translated 状态不参与有译文审校
        if (state !== 'translated') { skipped++; continue; }
        if (!source.trim()) { skipped++; continue; }
        checked++;
        // 增量跳过：签名一致（source/target/术语集/规则版本未变）直接计通过，跳过 R1/R2 与全部门禁
        const sig = sigOf(source, target);
        if (String(row.validate_sig ?? '') === sig) { passed++; continue; }
        // 有译文行全规则判定：R1 跳过形态 → no_translation；R2 同文无可译形态 → kept_original；其余跑 R3+R4+R5 门禁
        if (settleByTextRules(idx, source, target)) continue;
        const gate = runGateChecks(source, target);
        if (gate.termOk && gate.qaOk) { passed++; try { setLedgerValidateSig(db, taskId, idx, sig); } catch (e) { logSwallowed('validate-all.ts', e); } continue; }
        const reason = !gate.termOk && !gate.qaOk ? 'term+qa' : !gate.termOk ? 'term' : 'qa';
        countFailedChecks(gate.failedCheckNames);
        let marked = 0;
        try { marked = markLedgerNeedsRetranslate(db, taskId, idx, reason, gate.failedCheckNames.join(',')); if (marked > 0) setLedgerValidateSig(db, taskId, idx, ''); } catch { skipped++; }
        if (marked > 0) {
          if (reason === 'term') byReason.term++;
          else if (reason === 'qa') byReason.qa++;
          else byReason.term_qa++;
        }
      }
      commitTxn();
      onProgress?.(processed, progressTotal);
      // 默认每页让步事件循环（setImmediate）：调用方未传 yieldToLoop 时全量校验也不整段占住循环（手动接口即此路径）
      await (yieldToLoop ? yieldToLoop() : new Promise<void>((r) => setImmediate(r)));
    }
    const durationMs = Date.now() - validateStart;
    const needsRetranslate = byReason.term + byReason.qa + byReason.term_qa;
    const countState = (st: string): number => countLedgerByState(db, taskId, st);
    const currentNeedsRetranslate = countState('needs_retranslate');
    const pendingSelection = countState('retranslated');
    const untranslatedRemaining = countState('untranslated');
    log?.info({ taskId, total: progressTotal, checked, passed, needsRetranslate, existingNeedsRetranslate, releasedZeroCandidate, currentNeedsRetranslate, pendingSelection, untranslatedRemaining, byReason, byCheck, byDisposition, releasedKept, releasedNoTranslation, releasedToNoTranslation, restoredNeeds, resetUntranslated, skipped, durationMs }, 'validate-all done');
    auditValidate(db, taskId, 'ok', { total: progressTotal, checked, passed, needsRetranslate, existingNeedsRetranslate, releasedZeroCandidate, currentNeedsRetranslate, pendingSelection, untranslatedRemaining, byReason, byCheck, byDisposition, releasedKept, releasedNoTranslation, releasedToNoTranslation, restoredNeeds, resetUntranslated, skipped, durationMs });
    return { ok: true, taskId, total: progressTotal, checked, passed, needsRetranslate, existingNeedsRetranslate, releasedZeroCandidate, currentNeedsRetranslate, pendingSelection, untranslatedRemaining, byReason, byCheck, byDisposition, releasedKept, releasedNoTranslation, releasedToNoTranslation, restoredNeeds, resetUntranslated, skipped, durationMs };
  } catch (e) {
    rollbackTxn();
    // 导入中止信号（IMPORT_ABORTED）不是校验失败：不写 failed 审计、原样上抛由导入协程处置
    if (deps.shouldAbort) throw e;
    const msg = e instanceof Error ? e.message : String(e);
    log?.error({ taskId, error: msg, err: e }, 'validate-all failed');
    auditValidate(db, taskId, 'failed', { error: msg });
    throw e;
  }
}
