import { randomUUID } from 'node:crypto';
import { mkdir as mkdirAsync, readFile as readFileAsync, writeFile as writeFileAsync } from 'node:fs/promises';
import type { ClassifiedText, EntryTextContext } from '../../domain/text/rules.js';
import type { CandidateTerm } from '../term/candidate-extractor.js';
import type { IncrementalEntry } from '../incremental/matcher.js';
import type { NormalizedCandidate } from '../term/term-normalizer.js';
import { GlossaryRowSchema, EntryVersionRowSchema } from '../../domain/translation/api-schemas.js';
import type { Storage } from '../../infrastructure/storage/storage.js';
import type { Logger } from 'pino';
import { isTxtTemplate } from '../format/txt.js';
import { ENTRY_STATES } from '../../domain/translation/api-schemas.js';
import { insertAudit } from '../../infrastructure/storage/repositories/audit.js';
import { isCodeSnippetFilterEnabled } from '../../infrastructure/storage/repositories/settings.js';
import { validateAllEntries, type ValidateAllSummary } from '../quality/validate-all.js';
import { logSwallowed } from '../../infrastructure/logging/logger.js';
import { containsTerm } from '../../domain/term/term-matcher.js';

type Row = Record<string, unknown>;
type GlobalTermRow = { term?: unknown; kind?: unknown; target?: unknown; normalized_key?: unknown; source?: unknown; target_source?: unknown; target_node_id?: unknown; reviewed_at?: unknown };
type IncrementalOldRow = { source_hash?: unknown; target?: unknown; state?: unknown; state_reason?: unknown; node_id?: unknown; attempts?: unknown; duration_ms?: unknown; idx?: unknown };
type VersionCopyRow = { target?: unknown; node_id?: unknown; selected?: unknown; created_at?: unknown };
type RawEntry = { idx?: unknown; source?: unknown; sourceHash?: unknown; target?: unknown };
type ImportBody = { entries?: unknown; baseTaskId?: unknown; base_task_id?: unknown; skipTermAnalysis?: unknown; forceReanalyzeTerms?: unknown; fileName?: unknown; sourceFileName?: unknown; filename?: unknown; source_file_name?: unknown; name?: unknown; taskName?: unknown; id?: unknown; profile?: unknown; format?: unknown; rvpackerTemplate?: unknown; jsonSkeleton?: unknown; jsonKind?: unknown };

export interface TaskImportServiceDeps {
  storage: Storage;
  importDb: Storage['db'];
  runInTransaction: <T>(fn: () => T) => T;
  yieldToLoop: () => Promise<void>;
  broadcast: (msg: unknown) => void;
  log: Logger;
  cancelledImports: Set<string>;
  IMPORT_BATCH: number;
  setImportCheckpoint: (id: string, stage: string, data: unknown) => void;
  broadcastImportProgress: (id: string, stage: string, done: number, total: number) => void;
  hashOfEntry: (e: RawEntry) => string;
  taskExists: (id: string) => boolean;
  IMPORT_ABORTED: symbol;
  throwIfImportAborted: (id: string) => void;
  classifyEntryText: (s: string, ctx: EntryTextContext) => ClassifiedText;
  errMsg: (e: unknown) => string;
  rowCount: (v: unknown) => number;
  settleImport: (id: string) => void;
}

export const createTaskImportService = (deps: TaskImportServiceDeps) => {
  const { storage, importDb, runInTransaction, yieldToLoop, broadcast, log, cancelledImports, IMPORT_BATCH, setImportCheckpoint, broadcastImportProgress, hashOfEntry, taskExists, IMPORT_ABORTED, throwIfImportAborted, classifyEntryText, errMsg, rowCount, settleImport } = deps;
  const runTermExtraction = async (
    id: string,
    sources: string[],
    onProgress?: (done: number, total: number) => void,
    shouldAbort?: () => boolean,
  ): Promise<{ termCount: number; derivedCount: number }> => {
    log.info({ taskId: id, sources: sources.length }, 'term extraction started');
    const { collectCandidateFrequencies, processTermsFromFrequencies, collectCaseCounts, mergeTermCaseCounts, emptyTermCaseCounts } = await import('../../application/term/term-normalizer.js');
    // 先分片收集未过滤频次并跨片归并，最后按全量文本数统一阈值收尾：
    // 旧实现逐片 processTerms 会丢掉跨片频次（每片 3 次、全量 120 次的术语在每片都被阈值过滤掉）。
    const freqMerged = new Map<string, CandidateTerm>();
    // 大小写一致性统计：跨片累加词级大小写出现次数，收尾按「全小写次数 ≥ 大写次数」过滤；
    // 零星小写出现（错拼/对白/JSON 噪声）不会再把 Katelyn/Valorn/Camilla 类高频专名整条误杀。
    const caseCounts = emptyTermCaseCounts();
    const TERM_CHUNK = 200;
    for (let k = 0; k < sources.length; k += TERM_CHUNK) {
      if (shouldAbort?.()) throw IMPORT_ABORTED;
      const slice = sources.slice(k, k + TERM_CHUNK);
      mergeTermCaseCounts(caseCounts, collectCaseCounts(slice));
      for (const f of collectCandidateFrequencies(slice)) {
        const key = f.term;
        const existing = freqMerged.get(key);
        if (existing) existing.count += f.count;
        else freqMerged.set(key, { term: f.term, count: f.count, kind: f.kind });
      }
      onProgress?.(Math.min(k + TERM_CHUNK, sources.length), sources.length);
      await yieldToLoop();
    }
    const normalizedTerms = processTermsFromFrequencies([...freqMerged.values()], sources.length, 0, undefined, caseCounts);
    // 候选上限规模化（替代旧实现固定 candidates.slice(0, 50)）：50 下限、按文本数 5% 线性增长、上限 500，
    // 避免大文件下绝大多数候选被截断、同时保证入库行数与（可选）自动翻译抓取量有界。
    const TERM_CANDIDATE_CAP_MAX = 500;
    const candidateCap = Math.min(TERM_CANDIDATE_CAP_MAX, Math.max(50, Math.ceil(sources.length / 20)));
    const candidates = [...normalizedTerms].sort((a, b) => b.count - a.count).slice(0, candidateCap);
    // 导入期不再自动联网翻译术语：仅复用已有译文，缺失留空（手动分析/一键翻译时经代理与多节点补译）
    // 大小写全匹配：仅复用完全同名术语的既有译文。
    const lookupStmt = importDb.prepare("SELECT target, target_source, target_node_id, reviewed_at FROM glossary WHERE term=? AND target IS NOT NULL AND target <> '' ORDER BY (task_id IS NULL OR task_id='') DESC, created_at DESC LIMIT 1");
    const targets = new Map<string, { target: string; targetSource: string; targetNodeId: string | null; reviewedAt: number | null } | null>();
    for (const c of candidates) {
      let existing: { target: string; targetSource: string; targetNodeId: string | null; reviewedAt: number | null } | null = null;
      try {
        const row = GlossaryRowSchema.partial().nullable().parse(lookupStmt.get(c.term) ?? null);
        if (row?.target) {
          existing = {
            target: String(row.target),
            targetSource: row.target_source === 'manual' ? 'manual' : 'auto',
            targetNodeId: row.target_node_id ?? null,
            reviewedAt: typeof row.reviewed_at === 'number' ? row.reviewed_at : null,
          };
        }
      } catch (e) { logSwallowed('task-import-service.ts', e); }
      targets.set(c.term, existing);
    }
// 术语批量入库：单条 prepared 语句 + 单事务（旧代码逐条 prepare/INSERT）
    const glossaryStmt = importDb.prepare(`INSERT OR IGNORE INTO glossary (term, kind, target, task_id, retranslate, count, created_at, normalized_key, target_source, target_node_id, reviewed_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)`);
    runInTransaction(() => {
      for (const c of candidates) {
        const reused = targets.get(c.term) ?? null;
        glossaryStmt.run(c.term, c.kind, reused?.target ?? null, id, 0, c.count, Date.now(), c.normalizedKey, reused?.targetSource ?? 'auto', reused?.targetNodeId ?? null, reused?.reviewedAt ?? null);
      }
    });
    // 全局术语派生：仅派生在本任务文本中实际出现的全局术语（旧 INSERT...SELECT 无条件全量派生，
    // 与本任务无关的全局术语也会被塞进每个任务）。单 token 用词元集合精确匹配，多词/非 ASCII 短语退回全文子串匹配。
    let derivedCount = 0;
    try {
      const globalRows = importDb.prepare(
        "SELECT term, kind, target, normalized_key, source, target_source, target_node_id, reviewed_at FROM glossary WHERE task_id IS NULL OR task_id=''",
      ).all();
      if (globalRows.length) {
        // 大小写精确：token 集合与全文均不做小写化，按统一匹配器判定全局术语是否在本文本出现。
        const tokenSet = new Set<string>();
        for (let si = 0; si < sources.length; si++) {
          const m = (sources[si] ?? '').match(/[A-Za-z0-9_]+/g);
          if (m) for (const w of m) tokenSet.add(w);
          if (si % 5000 === 4999) { if (shouldAbort?.()) throw IMPORT_ABORTED; await yieldToLoop(); }
        }
        const haystack = sources.join('\n');
        const matched: GlobalTermRow[] = [];
        for (let gi = 0; gi < globalRows.length; gi++) {
          if (gi > 0 && gi % 200 === 0) { if (shouldAbort?.()) throw IMPORT_ABORTED; await yieldToLoop(); }
          const g = globalRows[gi];
          if (!g) continue;
          const termStr = String(g.term ?? '').trim();
          if (!termStr) continue;
          const appears = /^[A-Za-z0-9_]+$/.test(termStr)
            ? tokenSet.has(termStr)
            : containsTerm(haystack, termStr);
          if (appears) matched.push(g);
        }
        if (matched.length) {
          const deriveStmt = importDb.prepare(`INSERT OR IGNORE INTO glossary (term, kind, target, task_id, retranslate, count, created_at, normalized_key, source, target_source, target_node_id, reviewed_at) VALUES (?,?,?,?,0,1,?,?,?,?,?,?)`);
          runInTransaction(() => {
            for (const g of matched) {
              const r = deriveStmt.run(String(g.term ?? ''), String(g.kind ?? ''), g.target != null ? String(g.target) : null, id, Date.now(), g.normalized_key != null ? String(g.normalized_key) : null, String(g.source ?? 'extracted'), g.target_source === 'manual' ? 'manual' : 'auto', g.target_node_id != null ? String(g.target_node_id) : null, g.reviewed_at != null ? Number(g.reviewed_at) : null);
              derivedCount += Number((r as { changes?: unknown }).changes ?? 0);
            }
          });
        }
      }
    } catch (e) { if (e === IMPORT_ABORTED) throw e; }
    log.info({ taskId: id, candidateCount: candidates.length, derived: derivedCount, terms: candidates.map((c) => c.term) }, 'term extraction done');
    return { termCount: candidates.length, derivedCount };
  };
  /**
   * 后台导入一个已建任务：术语提取（分片让出事件循环、fetch 并发上限）→
   * 增量复用 → ledger/queue 分批事务写入 → 异步写 pending 文件。
   * 任意失败都会把任务置 failed 并 broadcast task-import-error，不再静默吞错
   * （术语提取本身的局部失败沿用旧行为：仅记日志，不阻断导入；翻译仍可进行）。
   * 导入中止信号（删除任务）必须向上穿透，不能被吞。
   */
  const runTaskImport = async (id: string, name: string, body: ImportBody): Promise<void> => {
    let total = 0;
    try {
      throwIfImportAborted(id);
      const rawEntries: RawEntry[] = Array.isArray(body?.entries) ? (body.entries as RawEntry[]) : [];
      // 过滤空/空白词条，避免空词条进入翻译流程（移入后台，不占响应路径）
      const entries = rawEntries.filter((e): e is RawEntry & { source: string } => typeof e?.source === 'string' && e.source.trim().length > 0);
      total = entries.length;
      // 归一化工作列表 + 一次性算好 hash（旧代码在增量/翻译完成/未翻译三处重复算 hash）
      const work: Array<{ idx: number; source: string; sourceHash: string; target?: string; kind?: string }> = [];
      for (let i = 0; i < entries.length; i += IMPORT_BATCH) {
        throwIfImportAborted(id);
        for (let j = i; j < Math.min(i + IMPORT_BATCH, entries.length); j++) {
          const e = entries[j];
          if (!e) continue;
          const rawKind = (e as { kind?: unknown }).kind;
          const tplSep = (body?.rvpackerTemplate as { separator?: unknown } | undefined)?.separator;
          const entryKind = typeof rawKind === 'string' ? rawKind
            : body?.format === 'zip' ? undefined
            : body?.format === 'txt' || body?.format === 'rvpacker-txt' ? (tplSep === '|||' ? 'txt-pipe' : tplSep === '\t' ? 'txt-tab' : 'txt-sep')
            : 'json-array';
          work.push({ idx: (e.idx ?? j) as number, source: e.source, sourceHash: hashOfEntry(e), ...(entryKind !== undefined ? { kind: entryKind } : {}), ...(typeof e.target === 'string' && e.target ? { target: e.target } : {}) });
        }
        await yieldToLoop();
      }

      // ---------- 术语提取（后台、分页让出事件循环） ----------
      // 跳过语义（保留既有约定，前端 web/src/main.ts 以相同规则镜像计算 skipTerm）：
      //  ① 客户端显式 skipTermAnalysis=true（API 调用方）；② 无词条。跳过时不做提取、也不做全局术语派生；termSkipped 写入 checkpoint 并随 task-imported 广播。
      // 基于基任务创建且未强制重分析时：先继承基任务术语行，再对本次文本补跑一轮提取
      //（新文本可能带来基任务没有的术语）；显式跳过时只继承不提取。
      // 术语阶段独立 try/catch：提取/入库失败只记录并广播 task-term-error，不拖垮整个导入（翻译仍可进行）；
      // 导入中止信号（删除任务）必须向上穿透，不能被吞。
      const baseTaskIdEarly = body?.baseTaskId ?? body?.base_task_id;
      const hasBaseTask = !!baseTaskIdEarly && String(baseTaskIdEarly) !== id && taskExists(String(baseTaskIdEarly));
      // 基于基任务但显式要求重新分析术语（如带新模板转换格式）时，不继承基任务术语行、只重新分析
      const forceReanalyzeTerms = body?.forceReanalyzeTerms === true || body?.forceReanalyzeTerms === 'true';
      const explicitSkipTerm = body?.skipTermAnalysis === true;
      const inheritTerms = hasBaseTask && !forceReanalyzeTerms;
      const supplementTerms = inheritTerms && !explicitSkipTerm && work.length > 0;
      const runExtraction = work.length > 0 && !explicitSkipTerm;
      const termSkipped = !runExtraction;
      if (termSkipped) {
        const reason = explicitSkipTerm ? 'explicit' : 'empty';
        log.info({ taskId: id, reason, baseTaskId: hasBaseTask ? String(baseTaskIdEarly) : undefined }, 'term extraction skipped');
      } else if (supplementTerms) {
        log.info({ taskId: id, baseTaskId: String(baseTaskIdEarly) }, 'base-task glossary inheritance with term supplement extraction');
      }
      let termCount = 0;
      let termError: string | null = null;
      const countGlossaryForTask = (): number => rowCount((importDb.prepare('SELECT COUNT(*) c FROM glossary WHERE task_id=?').get(id) as { c?: unknown } | undefined)?.c);
      if (inheritTerms) {
        // 基于已有翻译任务创建：先继承基任务的术语行（含其全局派生行），再按下方决定是否补跑提取
        try {
          importDb.prepare(
            `INSERT OR IGNORE INTO glossary (term, kind, target, task_id, retranslate, count, created_at, normalized_key, source, target_source, target_node_id, reviewed_at)
             SELECT term, kind, target, ?, retranslate, count, ?, normalized_key, COALESCE(source,'extracted'), COALESCE(target_source,'auto'), target_node_id, reviewed_at FROM glossary WHERE task_id=?`,
          ).run(id, Date.now(), String(baseTaskIdEarly));
          termCount = countGlossaryForTask();
        } catch (e) {
          log.warn({ taskId: id, error: errMsg(e) }, 'failed to inherit glossary from base task');
        }
      }
      if (runExtraction) {
        broadcastImportProgress(id, 'terms', 0, total);
        try {
          const { termCount: extractedCount, derivedCount } = await runTermExtraction(
            id,
            work.map((e) => e.source),
            (doneCount, tot) => broadcastImportProgress(id, 'terms', doneCount, tot),
            () => { throwIfImportAborted(id); return false; },
          );
          // 继承+补充时按任务实际术语行总数汇报（与已继承行重复的候选不会重复入行）
          termCount = inheritTerms ? countGlossaryForTask() : extractedCount;
          broadcast({ type: 'task-term-done', id, terms: termCount, derived: derivedCount });
        } catch (e) {
          if (e === IMPORT_ABORTED) throw e;
          termError = errMsg(e);
          log.error({ taskId: id, error: termError }, 'term extraction failed; continuing import without generated terms');
          broadcast({ type: 'task-term-error', id, error: termError });
        }
      }

      // ---------- 增量复用（基于已有任务） ----------
      let reusedRows: Array<{ idx: number; sourceHash: string; target?: string; state?: string; stateReason?: string; nodeId?: string | null; attempts?: number; durationMs?: number; baseIdx?: number }> = [];
      const reuseOldByHash = new Map<string, IncrementalOldRow>();
      // 匹配分类统计（供 done 日志/audit 定量定位"没复用上"的原因；未走基任务匹配时为 null）
      let importMatchStats: { toTranslate: number; changed: number; removed: number; kindFilteredOut: number; hashCollisions: number } | null = null;
      let pendingWork = work;
      const baseTaskId = body?.baseTaskId ?? body?.base_task_id;
      const entryKindByIdx = new Map(work.map((e) => [e.idx, e.kind]));
      const baseKinds = new Set<string>();
      // baseTaskId 来自请求体，直接拼路径有穿越风险：仅允许安全字符集（任务 id 形态）且不含 ".." 时才读基任务清单
      const baseIdStr = baseTaskId !== undefined && baseTaskId !== null ? String(baseTaskId) : '';
      if (baseIdStr && /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(baseIdStr) && !baseIdStr.includes('..')) {
        try {
          const man: { files?: Array<{ kind?: unknown }> } = JSON.parse(await readFileAsync(`data/tasks/${baseIdStr}/manifest.json`, 'utf-8'));
          for (const f of man.files ?? []) if (typeof f.kind === 'string') baseKinds.add(f.kind);
        } catch (e) { logSwallowed('task-import-service.ts', e); }
        if (baseKinds.size === 0) {
          try {
            const tpl: { separator?: unknown; format?: unknown } = JSON.parse(await readFileAsync(`data/tasks/${baseIdStr}.rvpacker.json`, 'utf-8'));
            if (tpl.format === 'txt' || tpl.format === 'rvpacker-txt') baseKinds.add(tpl.separator === '|||' ? 'txt-pipe' : tpl.separator === '\t' ? 'txt-tab' : 'txt-sep');
          } catch (e) { logSwallowed('task-import-service.ts', e); }
        }
      }
      // 相同格式才继承：json-array/json-map 互认；其余须精确同 kind。不同格式统一不保留继承译文（走未翻译）。
      // 基任务格式未知（存量任务无 manifest 也无 rvpacker sidecar）时通配放行：增量匹配已按
      // source_hash 精确命中，哈希相等即同一原文；旧行为「未知默认仅 json」会让 txt 基任务复用全灭。
      const kindsMatch = (k?: string): boolean => baseKinds.size === 0 || (!!k && (baseKinds.has(k) || (k.startsWith('json-') && (baseKinds.has('json-array') || baseKinds.has('json-map')))));
      if (baseTaskId && work.length) {
        try {
          const oldRows = importDb.prepare('SELECT idx, source_hash, target, state, state_reason, node_id, attempts, duration_ms FROM ledger WHERE task_id=?').all(String(baseTaskId)) as IncrementalOldRow[];
          const oldEntries: IncrementalEntry[] = oldRows.map((r) => ({ idx: Number(r.idx ?? 0), source: '', sourceHash: String(r.source_hash ?? ''), ...(r.state && r.target != null ? { target: String(r.target) } : {}), ...(r.state != null ? { state: String(r.state) } : {}) }));
          const { matchIncremental } = await import('../../application/incremental/matcher.js');
          const res = matchIncremental(oldEntries, work.map((e) => ({ idx: e.idx, source: e.source, sourceHash: e.sourceHash })));
          const oldByHash = reuseOldByHash;
          for (const r of oldRows) { const h = String(r.source_hash ?? ''); if (!oldByHash.has(h)) oldByHash.set(h, r); }
          reusedRows = res.reused.map((r) => { const o = oldByHash.get(r.sourceHash); const rawPrior = o?.state != null ? String(o.state) : 'translated'; const priorState = (rawPrior === 'failed' || rawPrior === 'untranslated') ? 'untranslated' : rawPrior; const priorReason = priorState === 'untranslated' ? null : (o?.state_reason != null ? String(o.state_reason) : null); return { idx: r.idx, sourceHash: r.sourceHash, ...(priorState === 'untranslated' ? {} : (r.target ? { target: String(r.target) } : {})), state: priorState, ...(priorReason != null ? { stateReason: priorReason } : {}), nodeId: o?.node_id != null ? String(o.node_id) : null, attempts: Number(o?.attempts ?? 0), durationMs: Number(o?.duration_ms ?? 0), ...(o?.idx != null ? { baseIdx: Number(o.idx) } : {}) }; });
          const reusedBeforeKindFilter = reusedRows.length;
          reusedRows = reusedRows.filter((r) => kindsMatch(entryKindByIdx.get(r.idx)));
          importMatchStats = { toTranslate: res.toTranslate.length, changed: res.changed.length, removed: res.removed.length, kindFilteredOut: reusedBeforeKindFilter - reusedRows.length, hashCollisions: oldRows.length - oldByHash.size };
          log.debug({ taskId: id, baseTaskId: String(baseTaskId), ...importMatchStats, reusedKept: reusedRows.length }, 'import match planned');
          if (baseKinds.size === 0 && reusedRows.length > 0) log.info({ taskId: id, baseTaskId: String(baseTaskId), reused: reusedRows.length }, 'base task format unknown, allowing hash-exact reuse');
          const reusedIdx = new Set(reusedRows.map((r) => r.idx));
          pendingWork = work.filter((e) => !reusedIdx.has(e.idx));
        } catch (e) {
          // 增量匹配失败不再静默：记日志，全部词条按未翻译处理（旧行为是静默跳过复用）
          log.warn({ taskId: id, error: errMsg(e) }, 'incremental matching failed, importing all entries as pending');
        }
      }

      // ---------- ledger + queue 分批事务写入 ----------
      // 基于已翻译文本场景：已有 target 的词条直接写入台账，不入队
      const importedWork = pendingWork.filter((e) => !!e.target);
      // 规则注册表命中的可跳过文本（纯数字/纯代码/大驼峰指令）：标记 no_translation（ledger.state），target 置原文——
      // 导出（target && state≠failed/untranslated）原样带出、进度计完成、不入队、不消耗翻译节点，单独计数见 checkpoint/广播 noTranslation。
      // 代码片段过滤开关：导入时读取一次，作用于本次导入（skipWork 判定）；关闭时仅放行 code 类规则。
      const filterCode = isCodeSnippetFilterEnabled(storage.db);
      const entryCtx = (e: RawEntry): EntryTextContext => ({ format: typeof body?.format === 'string' ? body.format : undefined, inGame: (e as { inGame?: unknown }).inGame === true, filterCode });
      const skipWork = pendingWork.filter((e) => !e.target && classifyEntryText(e.source, entryCtx(e)).skipReason !== null);
      const skipIdx = new Set(skipWork.map((e) => e.idx));
      const pendingEntries = pendingWork.filter((e) => !e.target && !skipIdx.has(e.idx));
      type LedgerRow = { idx: number; sourceHash: string; source: string | null; target: string | null; origin: string | null; state: string; stateReason?: string | null; nodeId?: string | null; attempts?: number; durationMs?: number };
      const rows: LedgerRow[] = [];
      const workByIdx = new Map(work.map((e) => [e.idx, e]));
      // 关闭代码片段过滤后，继承自基任务的 no_translation（reason=code）按当前开关重判：不再命中跳过规则的转为待翻译并入队。
      if (!filterCode) {
        for (const r of reusedRows) {
          if (r.state !== 'no_translation' || r.stateReason !== 'code') continue;
          const w = workByIdx.get(r.idx);
          if (!w || !String(w.source ?? '').trim()) continue;
          if (classifyEntryText(String(w.source), entryCtx(w)).skipReason !== null) continue;
          r.state = 'untranslated';
          delete r.stateReason;
          delete r.target;
        }
      }
      for (const r of reusedRows) {
        const priorState = r.state ?? 'translated';
        const priorReason = r.stateReason ?? null;
        rows.push({ idx: r.idx, sourceHash: r.sourceHash, source: workByIdx.get(r.idx)?.source ?? null, target: r.target ?? null, origin: 'reused', state: priorState, stateReason: priorReason, nodeId: r.nodeId ?? null, attempts: r.attempts ?? 0, durationMs: r.durationMs ?? 0 });
      }
      for (const e of importedWork) rows.push({ idx: e.idx, sourceHash: e.sourceHash, source: e.source ?? null, target: e.target ?? null, origin: 'imported', state: 'translated', stateReason: null });
      for (const e of skipWork) rows.push({ idx: e.idx, sourceHash: e.sourceHash, source: e.source ?? null, target: e.source.trim(), origin: null, state: 'no_translation', stateReason: classifyEntryText(e.source, entryCtx(e)).skipReason });
      for (const e of pendingEntries) rows.push({ idx: e.idx, sourceHash: e.sourceHash, source: e.source ?? null, target: null, origin: null, state: 'untranslated', stateReason: null });

      broadcastImportProgress(id, 'ledger', 0, total);
      const ledgerStmt = importDb.prepare('INSERT OR REPLACE INTO ledger (task_id, idx, source_hash, source, target, origin, node_id, attempts, state, state_reason, duration_ms, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)');
      const queueStmt = importDb.prepare('INSERT OR IGNORE INTO queue (task_id, idx, source_hash, status, preferred_node, priority, avoid_node) VALUES (?,?,?,?,?,?,?)');
      const now = Date.now();
      for (let i = 0; i < rows.length; i += IMPORT_BATCH) {
        throwIfImportAborted(id);
        const batch = rows.slice(i, i + IMPORT_BATCH);
        runInTransaction(() => {
          for (const r of batch) {
            ledgerStmt.run(id, r.idx, r.sourceHash, r.source, r.target, r.origin, r.nodeId ?? null, r.attempts ?? 0, r.state, r.stateReason ?? null, r.durationMs ?? 0, now);
            if (r.state === 'untranslated' || r.state === 'needs_retranslate') queueStmt.run(id, r.idx, r.sourceHash, 'pending', null, 0, null);
          }
        });
        broadcastImportProgress(id, 'ledger', Math.min(i + IMPORT_BATCH, rows.length), total);
        await yieldToLoop(); // 每批后让出事件循环，HTTP/WS 不再被同步循环占满
      }

      // 复用词条继承基任务历史版本（按 source_hash 映射的基 idx 复制，含原节点/选中标记）
      if (baseTaskId && reusedRows.length) {
        try {
          const verStmt = importDb.prepare('INSERT OR IGNORE INTO entry_versions (task_id, idx, target, node_id, selected, created_at) VALUES (?,?,?,?,?,?)');
          runInTransaction(() => {
            for (const r of reusedRows) {
              if (r.baseIdx === undefined) continue;
              const vers = EntryVersionRowSchema.partial().array().parse(importDb.prepare('SELECT target, node_id, selected, created_at FROM entry_versions WHERE task_id=? AND idx=?').all(String(baseTaskId), r.baseIdx));
              for (const v of vers) verStmt.run(id, r.idx, v.target != null ? String(v.target) : null, v.node_id != null ? String(v.node_id) : null, Number(v.selected ?? 0), Number(v.created_at ?? now));
            }
          });
        } catch (e) { log.warn({ taskId: id, error: errMsg(e) }, 'copying entry versions from base task failed'); }
      }

      // ---------- 写 pending 文件（异步 IO，移出响应路径） ----------
      if (pendingEntries.length) {
        throwIfImportAborted(id);
        broadcastImportProgress(id, 'file', rows.length, total);
        try {
          await mkdirAsync('data/tasks', { recursive: true });
          await writeFileAsync(`data/tasks/${id}.json`, JSON.stringify(pendingEntries));
        } catch (e) {
          log.warn({ taskId: id, error: errMsg(e) }, 'writing pending entries file failed');
        }
        await yieldToLoop();
      }
      // 复用分流落未翻译的条目：旧行 failed/untranslated 若保留旧 target，先存版本行再清（设计§3）
      if (baseTaskId && reuseOldByHash.size && pendingEntries.length) {
        try {
          const orphanStmt = importDb.prepare('INSERT OR IGNORE INTO entry_versions (task_id, idx, target, node_id, selected, created_at) VALUES (?,?,?,?,?,?)');
          runInTransaction(() => {
            for (const e of pendingEntries) {
              const o = reuseOldByHash.get(e.sourceHash);
              if (!o || o.target == null || String(o.target) === '') continue;
              if (!kindsMatch(entryKindByIdx.get(e.idx))) continue;
              const os = o.state != null ? String(o.state) : '';
              if (os !== 'failed' && os !== 'untranslated') continue;
              orphanStmt.run(id, e.idx, String(o.target), o.node_id != null ? String(o.node_id) : null, 0, now);
            }
          });
        } catch (err) { log.warn({ taskId: id, error: errMsg(err) }, 'preserving superseded base targets as versions failed'); }
      }

      // txt：模板随任务落盘（data/tasks/<id>.rvpacker.json），
      // 导出 ?format=txt 时按模板逐行渲染，未匹配行原样保留（旧 format 值 rvpacker-txt 仍可读）
      if ((body?.format === 'txt' || body?.format === 'rvpacker-txt') && isTxtTemplate(body.rvpackerTemplate)) {
        throwIfImportAborted(id);
        try {
          await mkdirAsync('data/tasks', { recursive: true });
          await writeFileAsync(`data/tasks/${id}.rvpacker.json`, JSON.stringify(body.rvpackerTemplate));
        } catch (e) {
          log.warn({ taskId: id, error: errMsg(e) }, 'writing rvpacker template file failed');
        }
        await yieldToLoop();
      }
      // JSON：骨架（源文件原文）随任务落盘并写单文件清单，导出按原形状模板回填（与 ZIP 内 JSON 同一渲染）
      if (typeof body?.jsonSkeleton === 'string' && body.jsonSkeleton && (body?.jsonKind === 'json-array' || body?.jsonKind === 'json-map')) {
        throwIfImportAborted(id);
        try {
          const dir = `data/tasks/${id}`;
          await mkdirAsync(dir, { recursive: true });
          await writeFileAsync(`${dir}/source.json`, body.jsonSkeleton);
          const srcName = String(body?.fileName ?? body?.sourceFileName ?? body?.filename ?? body?.source_file_name ?? '').split(/[\\/]/).pop()?.replace(/["\r\n]/g, '') || 'data.json';
          await writeFileAsync(`${dir}/manifest.json`, JSON.stringify({ format: 'json', files: [{ name: srcName, kind: body.jsonKind, entryStart: 0, entryCount: total, skeletonFile: 'source.json' }] }));
        } catch (e) {
          log.warn({ taskId: id, error: errMsg(e) }, 'writing json skeleton failed');
        }
        await yieldToLoop();
      }
      throwIfImportAborted(id);

      // 导入完成前自动全量校验（docs/implementation/35）：带自带译文的行按全部静态规则判定
      // （R1 文本分流 / R2 无可译形态 / 术语门禁 / 结构检查 / 语义检查），校验后 pending/noTranslation
      // 按 DB 现状重算；校验顶层失败不判任务 failed（数据已落库），仅记录并提示用户手动重跑全量校验
      let validationSummary: ValidateAllSummary | null = null;
      let validationError: string | null = null;
      let finalPending = pendingEntries.length;
      let finalNoTranslation = skipWork.length;
      // 基于旧任务导入：复用条目保留基任务判定状态与译文不重验，只验非复用条目（新/变更/待分类）；
      // 无基任务或零复用时退化为全量校验（语义与改造前一致）。取舍：复用行不再用新任务术语表重过门禁，
      // 存量任务仍可手动全量校验兜底。
      const reusedIdxSet = new Set(reusedRows.map((r) => r.idx));
      const incrementalValidate = Boolean(baseTaskId && reusedRows.length > 0);
      const validateIdxFilter: ReadonlySet<number> | undefined = incrementalValidate
        ? new Set(work.map((e) => e.idx).filter((i) => !reusedIdxSet.has(i)))
        : undefined;
      try {
        broadcastImportProgress(id, 'validate', 0, total);
        validationSummary = await validateAllEntries({
          db: importDb,
          taskId: id,
          log,
          shouldAbort: () => throwIfImportAborted(id),
          yieldToLoop,
          ...(validateIdxFilter ? { idxFilter: validateIdxFilter } : {}),
          onProgress: (done, tot) => broadcastImportProgress(id, 'validate', done, tot),
        });
        const postCounts = importDb.prepare("SELECT COALESCE(SUM(state IN ('untranslated','needs_retranslate')),0) AS pending, COALESCE(SUM(state='no_translation'),0) AS no_translation FROM ledger WHERE task_id=?").get(id) as { pending?: unknown; no_translation?: unknown } | undefined;
        finalPending = Number(postCounts?.pending ?? finalPending);
        finalNoTranslation = Number(postCounts?.no_translation ?? finalNoTranslation);
      } catch (e) {
        if (e === IMPORT_ABORTED) throw e;
        validationError = errMsg(e);
        log.error({ taskId: id, error: validationError }, 'import auto validate failed');
        try { insertAudit(importDb, { id: randomUUID(), taskId: id, actor: '', action: 'task.import-validate', target: id, result: 'failed', ts: Date.now(), meta: JSON.stringify({ total, error: validationError }) }); } catch (e) { logSwallowed('task-import-service.ts', e); }
      }
      const validationMeta = validationSummary
        ? { validation: { checked: validationSummary.checked, passed: validationSummary.passed, needsRetranslate: validationSummary.needsRetranslate, existingNeedsRetranslate: validationSummary.existingNeedsRetranslate, releasedZeroCandidate: validationSummary.releasedZeroCandidate, currentNeedsRetranslate: validationSummary.currentNeedsRetranslate, pendingSelection: validationSummary.pendingSelection, untranslatedRemaining: validationSummary.untranslatedRemaining, byReason: validationSummary.byReason, byCheck: validationSummary.byCheck, byDisposition: validationSummary.byDisposition, scope: incrementalValidate ? 'incremental' : 'full', ...(incrementalValidate ? { reusedSkipped: reusedRows.length } : {}), durationMs: validationSummary.durationMs } }
        : validationError
          ? { validationError }
          : {};

      importDb.prepare('UPDATE tasks SET status=?, updated_at=? WHERE id=?').run(finalPending === 0 ? 'done' : 'pending', Date.now(), id);
      setImportCheckpoint(id, 'imported', { stage: 'done', done: total, total, terms: termCount, termSkipped, ...(termError ? { termsError: termError } : {}), reused: reusedRows.length, imported: importedWork.length, noTranslation: finalNoTranslation, pending: finalPending, ...validationMeta });
      const reusedByState: Record<string, number> = {};
      let reusedTargetEqualsSource = 0;
      for (const r of reusedRows) {
        const s = r.state ?? 'translated';
        reusedByState[s] = (reusedByState[s] ?? 0) + 1;
        const src = workByIdx.get(r.idx)?.source;
        if (r.target != null && src != null && String(r.target) === String(src)) reusedTargetEqualsSource++;
      }
      const importDoneMeta = { total, reused: reusedRows.length, imported: importedWork.length, pending: finalPending, terms: termCount, termSkipped, noTranslation: finalNoTranslation, ...(importMatchStats ?? {}), reusedByState, reusedTargetEqualsSource, ...validationMeta };
      log.info({ taskId: id, ...importDoneMeta, ...(termError ? { termError } : {}) }, 'task import done');
      try { insertAudit(importDb, { id: randomUUID(), taskId: id, actor: '', action: 'task.import', target: id, result: 'done', ts: Date.now(), meta: JSON.stringify(importDoneMeta) }); } catch (e) { logSwallowed('task-import-service.ts', e); }
      broadcast({ type: 'task-imported', id, name, total, reused: reusedRows.length, imported: importedWork.length, pending: finalPending, terms: termCount, termSkipped, noTranslation: finalNoTranslation, ...validationMeta, ...(termError ? { termsError: termError } : {}) });
      // 兼容旧前端：既有 task-created 监听在导入真正完成时才触发刷新
      broadcast({ type: 'task-created', id, name });
    } catch (e) {
      if (e === IMPORT_ABORTED) {
        log.info({ taskId: id }, 'task import aborted (task deleted or import cancelled)');
        return;
      }
      const message = errMsg(e);
      log.error({ taskId: id, error: message }, 'task import failed');
      try { importDb.prepare('UPDATE tasks SET status=?, updated_at=? WHERE id=?').run('failed', Date.now(), id); } catch (e) { logSwallowed('task-import-service.ts', e); }
      setImportCheckpoint(id, 'import-error', { stage: 'error', done: total, total, error: message });
      broadcast({ type: 'task-import-error', id, error: message });
    } finally {
      cancelledImports.delete(id);
      settleImport(id);
    }
  };

  return { runTermExtraction, runTaskImport };
};
