import { ContentShieldDetector } from 'content-shield';
import { EN } from 'content-shield/languages/en';
import { ZH } from 'content-shield/languages/zh';
import { JA } from 'content-shield/languages/ja';
const adultDetector = new ContentShieldDetector({ languages: ['en', 'zh', 'ja'], languageData: { en: EN, zh: ZH, ja: JA }, fuzzyMatching: false, categories: ['sexual'] });
import type { TranslationNode } from '../../domain/translation/node-port.js';
import type { Storage } from '../../infrastructure/storage/storage.js';
import type { ProxyPool } from '../proxy/proxy-pool.js';
import type { Logger } from 'pino';
import type { TermEntry } from '../../application/term/term-service.js';
import { checkTermGateWithIndex } from '../../application/term/term-service.js';
import { NodeRegistry } from '../../infrastructure/nodes/registry.js';
import { GoogleFreeNode } from '../../infrastructure/nodes/free/google-node.js';
import { GoogleInternalNode } from '../../infrastructure/nodes/free/google-internal-node.js';
import { AlibabaNode } from '../../infrastructure/nodes/free/alibaba-node.js';
import { BilibiliNode } from '../../infrastructure/nodes/free/bilibili-node.js';
import { BingNode } from '../../infrastructure/nodes/free/bing-node.js';
import { LaraNode } from '../../infrastructure/nodes/free/lara-node.js';
import { LingvanexNode } from '../../infrastructure/nodes/free/lingvanex-node.js';
import { MyMemoryNode } from '../../infrastructure/nodes/free/mymemory-node.js';
import { LocalLlamaNode } from '../../infrastructure/nodes/local/llama-node.js';
import { createQueueService } from '../../application/queue/queue-service.js';
import { Scheduler } from '../../application/scheduler/scheduler.js';
import { DEFAULT_SCHEDULER_CONFIG } from '../../application/scheduler/types.js';
import { NodeLoadTracker } from '../../application/scheduler/load-tracker.js';
import { classifyTranslationFailure } from '../../application/translation/failure-classifier.js';
import { GlobalBatchBudget } from '../../application/translation/global-budget.js';
import { ResourcePressureMonitor } from '../../application/translation/resource-pressure.js';
import { env } from '../../config/env.js';
import {
  LedgerRowSchema,
  QueueRowSchema,
  EntryVersionRowSchema,
  GlossaryRowSchema,
  NodeRowSchema,
  TaskRowSchema,
} from '../../domain/translation/api-schemas.js';
import { appendLedger, resolveEntryState, type EntryState } from '../../infrastructure/storage/ledger.js';
import { recordEntryVersionAttempt, deleteEntryVersionsByIdx, countEntryVersions } from '../../infrastructure/storage/repositories/versions.js';
import { iterateLedgerExportRowsSorted } from '../../infrastructure/storage/repositories/ledger.js';
import { checkpointWal } from '../../infrastructure/storage/db.js';
import { deleteQueueEntry, releaseQueueEntry } from '../../infrastructure/storage/queue.js';
import { structureChecks, semanticChecks, type SemanticCheckIndex, type SemanticCheckOptions } from '../../application/quality/qa-gate.js';
import { buildGlossarySnapshot, sameGlossaryTerms, type GlossarySnapshot } from './glossary-snapshot.js';
import { hasHashEscape as entryHasHashEscape, toSendText, restoreHashEscape, joinBatch, splitBatchResult, protectTags, restoreTags, applyTermPlaceholders, validateTermPlaceholders, termPlaceholdersFixedIntact, restoreTermPlaceholders, type TermPlaceholder, type TermPlaceholderValidation } from './send-text.js';
import { isUntranslatableShape } from '../../domain/text/special.js';
import { classifyEntryText } from '../../domain/text/rules.js';
import { renderJsonSkeletonText } from '../../application/format/zip.js';
import { writeSourceSortedExportJson } from '../../application/format/export-json.js';
import { logSwallowed } from '../../infrastructure/logging/logger.js';
import { getTaskStatus, setTaskStatusFrom, getTask, setTaskTargetLang } from '../../infrastructure/storage/repositories/tasks.js';
import { DEFAULT_TARGET_LANG, normalizeTargetLang, unsupportedTargetLangMessage } from '../../domain/translation/languages.js';

type DbNodeRow = { id: unknown; type?: unknown; enabled?: unknown; priority?: unknown; max_chars?: unknown; batch?: unknown; adult?: unknown; failure_count?: unknown; max_concurrent?: unknown };
type QueueRow = { idx: number; source_hash: string; preferred_node?: string | null; avoid_node?: string | null };
type GlossaryGateRow = { term?: unknown; kind?: unknown; target?: unknown }

/**
 * Batch guard helper: safely access first element of a batch array.
 * Replaces non-null assertions on the batch head with explicit checks.
 * Throws a structured error if the batch is unexpectedly empty.
 */
function batchFirst<T>(batch: T[]): T {
  const first = batch[0];
  if (first === undefined) {
    throw new Error('Internal error: batchFirst called on empty batch');
  }
  return first;
}
/** EntryKind 瞬时路由标签：认领时按原文现算、不落库；code 类优先本地翻译节点，其余普通。 */
function entryKindForText(text: string): 'plain' | 'code' | 'keep' {
  try { const c = classifyEntryText(text); if (c.skipReason === 'code' || c.skipReason === 'id' || c.skipReason === 'command') return 'code'; } catch (e) { logSwallowed('run-translation.ts', e); }
  if (/\b[A-Za-z_][\w]*(_\w+)+\b/.test(text)) return 'code';
  return 'plain';
}
/** 成人内容瞬时标记：content-shield sexual 类别检测（关模糊匹配，en/zh/ja）、不落库；命中后优先具备 adult 能力的翻译节点（无则回退全池）。 */
export async function isAdultText(text: string): Promise<boolean> {
  if (!text) return false;
  try {
    const r = await adultDetector.analyze(text);
    return (r.matches ?? []).length > 0;
  } catch { return false; }
}
async function batchAdultFlags(texts: string[]): Promise<boolean[]> {
  if (!texts.length) return [];
  try {
    const rs = await adultDetector.batchAnalyze(texts);
    return rs.map((r) => (r.matches ?? []).length > 0);
  } catch { return texts.map(() => false); }
}

// 翻译节点耗时与占位符观测（load-aware 先行）：按任务×翻译节点累计调用数/成功/失败/总耗时，
// 并累计占位符校验通过与失败及涉及的占位符字符串，运行结束落 info 日志供后续调度权重与占位符形态对比。
type BatchSeparatorStats = {
  attempts: number;
  matched: number;
  mismatched: number;
  tooFew: number;
  tooMany: number;
  emptySegments: number;
  emptyResponses: number;
  failedResponses: number;
};
type NodeTimingEntry = {
  calls: number;
  ok: number;
  fail: number;
  totalMs: number;
  placeholderChecks: number;
  placeholderPass: number;
  placeholderFail: number;
  placeholderReasons: Record<string, number>;
  placeholderStrings: Set<string>;
  separatorStats: BatchSeparatorStats;
};
const nodeTiming = new Map<string, Map<string, NodeTimingEntry>>();
function nodeTimingFor(taskId: string, nodeId: string): NodeTimingEntry {
  let per = nodeTiming.get(taskId);
  if (!per) { per = new Map(); nodeTiming.set(taskId, per); }
  let cur = per.get(nodeId);
  if (!cur) {
    cur = {
      calls: 0, ok: 0, fail: 0, totalMs: 0,
      placeholderChecks: 0, placeholderPass: 0, placeholderFail: 0, placeholderReasons: {}, placeholderStrings: new Set(),
      separatorStats: { attempts: 0, matched: 0, mismatched: 0, tooFew: 0, tooMany: 0, emptySegments: 0, emptyResponses: 0, failedResponses: 0 },
    };
    per.set(nodeId, cur);
  }
  return cur;
}
function recordNodeTiming(taskId: string, nodeId: string, ms: number, ok: boolean): void {
  const cur = nodeTimingFor(taskId, nodeId);
  cur.calls += 1; if (ok) cur.ok += 1; else cur.fail += 1; cur.totalMs += ms;
}
function recordNodePlaceholderValidation(taskId: string, nodeId: string, placeholders: readonly TermPlaceholder[], validation: TermPlaceholderValidation): void {
  const cur = nodeTimingFor(taskId, nodeId);
  cur.placeholderChecks += 1;
  if (validation.ok) cur.placeholderPass += 1; else cur.placeholderFail += 1;
  for (const reason of validation.reasons) cur.placeholderReasons[reason] = (cur.placeholderReasons[reason] ?? 0) + 1;
  for (const p of placeholders) cur.placeholderStrings.add(p.token);
}
// 批量分隔符回包质量：r.ok=false / 空响应单独计数，只有成功且非空的回包才参与段数匹配统计。
function recordBatchSeparatorResult(taskId: string, nodeId: string, expectedParts: number, parts: readonly string[], ok: boolean, hasText: boolean): void {
  const cur = nodeTimingFor(taskId, nodeId);
  const stats = cur.separatorStats;
  stats.attempts += 1;
  if (!ok) { stats.failedResponses += 1; return; }
  if (!hasText) { stats.emptyResponses += 1; return; }
  if (parts.length === expectedParts) stats.matched += 1;
  else {
    stats.mismatched += 1;
    if (parts.length < expectedParts) stats.tooFew += 1;
    else stats.tooMany += 1;
  }
  stats.emptySegments += parts.filter((p) => p.trim().length === 0).length;
}
function nodeTimingSnapshot(taskId: string): {
  nodeId: string;
  calls: number;
  ok: number;
  fail: number;
  avgMs: number;
  totalMs: number;
  placeholderStats: { checks: number; passed: number; failed: number; reasons: Record<string, number>; strings: string[] };
  separatorStats: BatchSeparatorStats;
}[] {
  const per = nodeTiming.get(taskId);
  if (!per) return [];
  return [...per.entries()].map(([nodeId, v]) => ({
    nodeId,
    calls: v.calls,
    ok: v.ok,
    fail: v.fail,
    avgMs: v.calls ? Math.round(v.totalMs / v.calls) : 0,
    totalMs: v.totalMs,
    placeholderStats: {
      checks: v.placeholderChecks,
      passed: v.placeholderPass,
      failed: v.placeholderFail,
      reasons: { ...v.placeholderReasons },
      strings: [...v.placeholderStrings].sort(),
    },
    separatorStats: { ...v.separatorStats },
  })).sort((a, b) => b.calls - a.calls);
}

export interface RunTranslationServiceDeps {
  storage: Storage;
  runningTasks: Set<string>;
  importingTasks: Set<string>;
  taskStopFlags: Map<string, 'paused' | 'cancelled'>;
  runStats: Map<string, { inFlight: number; cap: number; totalSlots: number; rampAllowed?: number; globalInFlight?: number; globalCap?: number; resourceLevel?: string; rssPct?: number; loopP95Ms?: number; byNode: Record<string, number> }>;
  broadcast: (msg: unknown) => void;
  log: Logger;
  errMsg: (e: unknown) => string;
  rowCount: (v: unknown) => number;
  proxyPool: ProxyPool;
  applyProxySettingsSnapshot: () => void;
  getEntryConcurrency: () => number;
  getTermAnalysisState: (id: string) => { complete: boolean; skipped: boolean; terms: number; error: string | null };
  sanitizeName: (s: unknown) => string;
  getRetentionDays: (storage: Storage, key: string, def: number) => number;
  /** 可选：注入共享翻译节点负载观测（测试或嵌入式调用）；缺省为当前服务实例内部创建。 */
  nodeLoadTracker?: NodeLoadTracker;
}

export const createRunTranslationService = (deps: RunTranslationServiceDeps) => {
  const { storage, runningTasks, importingTasks, taskStopFlags, runStats, broadcast, log, errMsg, rowCount, proxyPool, applyProxySettingsSnapshot, getEntryConcurrency, getTermAnalysisState, sanitizeName, getRetentionDays } = deps;
  // 资源压力采样器：内存占比三级（80% 进入高压/65% 解除/60% 中压）+ 事件循环延迟。
  // 状态变化落观测日志（resource pressure transition），后续按频次/时长调 env 百分比阈值。
  let resourceSampleCount = 0;
  const resourceMonitor = new ResourcePressureMonitor({
    limitMb: env.TRANSLATE_MEM_LIMIT_MB,
    pressurePct: env.TRANSLATE_MEM_PRESSURE_PCT,
    releasePct: env.TRANSLATE_MEM_RELEASE_PCT,
    holdPct: env.TRANSLATE_MEM_HOLD_PCT,
    loopMediumMs: env.TRANSLATE_LOOP_MEDIUM_MS,
    loopHighMs: env.TRANSLATE_LOOP_HIGH_MS,
    onTransition: (s) => {
      if (s.level === 'high' || s.pressured) log.warn(s, 'resource pressure transition');
      else log.debug(s, 'resource pressure transition');
    },
    onSample: (s) => {
      resourceSampleCount++;
      if (resourceSampleCount % 25 === 0) log.debug(s, 'resource sample');
    },
  });
  resourceMonitor.start();
  // 跨运行全局预算：上限实时取条目并发设置与可用代理端点数较小者（设置变更即时生效），
  // 与各运行自身 AIMD 串联（先爬坡、再全局预算、后认领），保证多任务并行时在飞总数有界。
  const globalBudget = new GlobalBatchBudget(
    () => Math.min(getEntryConcurrency(), proxyPool?.enabled ? proxyPool.activeCount() : Number.POSITIVE_INFINITY),
    (info) => log.debug(info, 'global budget wait'),
    resourceMonitor,
  );
  // 翻译节点负载观测跨任务共享（同一服务实例），让新任务继承近期翻译节点健康与延迟趋势；
  // 运行重启后清零。调度器仍保留每次运行的冷却/失败状态与优先级排序。
  const nodeLoadTracker = deps.nodeLoadTracker ?? new NodeLoadTracker();
  const runTask = async (rawId: string, targetLangInput?: string): Promise<Record<string, unknown>> => {
    const id = sanitizeName(rawId);
    const rawTargetLang = typeof targetLangInput === 'string' ? targetLangInput.trim() : '';
    const requestedTargetLang = rawTargetLang ? normalizeTargetLang(rawTargetLang) : null;
    if (rawTargetLang && !requestedTargetLang) {
      return { ok: false, error: 'unsupported-target-lang', message: unsupportedTargetLangMessage(rawTargetLang) };
    }
    if (runningTasks.has(id)) return { ok: false, error: 'already running' };
    // 导入未完成时禁止运行：ledger/queue 尚未写全，直接运行会读到空/残缺数据
    if (importingTasks.has(id)) return { ok: false, error: 'importing', message: '任务正在导入，请等待导入完成后再运行' };
    // 内存 Set 与 DB 同时校验：崩溃残留的 running/importing 任务不能再被启动，
    // 待删除、已取消任务也不得被 /run 覆盖回 running。
    const taskStatus = getTaskStatus(storage.db, id);
    if (taskStatus === undefined) return { ok: false, error: 'task-not-found', message: '任务不存在或已删除' };
    if (taskStatus === 'pending_delete') return { ok: false, error: 'pending-delete', message: '任务已标记待删除，不能再开始翻译' };
    if (taskStatus === 'cancelled') return { ok: false, error: 'task-cancelled', message: '任务已取消，不能开始翻译，请重译已标记词条或创建新任务' };
    if (taskStatus === 'importing') return { ok: false, error: 'importing', message: '任务仍在导入中，请稍后重试' };
    if (taskStatus === 'running') return { ok: false, error: 'already running', message: '任务仍在运行中，请先等待其停止' };
    if (!['pending', 'paused', 'failed', 'done'].includes(taskStatus)) return { ok: false, error: 'invalid-task-state', message: `当前任务状态不可开始翻译（${taskStatus}）` };
    // 目标语言归属任务：未显式传入时沿用任务已保存的语言；已有译文后禁止切换语言，
    // 避免同一任务账本混入多种语言（需要换语言时应新建任务）。
    const storedTargetLang = normalizeTargetLang(getTask(storage.db, id)?.target_lang) ?? DEFAULT_TARGET_LANG;
    if (requestedTargetLang && requestedTargetLang !== storedTargetLang) {
      let hasTranslated = false;
      try {
        hasTranslated = storage.db.prepare("SELECT 1 AS x FROM ledger WHERE task_id=? AND target IS NOT NULL AND target <> '' LIMIT 1").get(id) !== undefined;
      } catch (e) { logSwallowed('run-translation.ts', e); }
      if (hasTranslated) {
        return { ok: false, error: 'target-lang-locked', message: `任务已有译文，不能把目标语言从 ${storedTargetLang} 改为 ${requestedTargetLang}；请新建任务并选择目标语言` };
      }
    }
    const targetLang = requestedTargetLang ?? storedTargetLang;
    // 术语分析未完成禁止开始翻译：避免术语尚未生成/确认就开译导致译名不一致（前端确认提示之外再加一道服务端门禁）
    const termState = getTermAnalysisState(id);
    if (!termState.complete) {
      log.warn({ taskId: id, terms: termState }, 'task run rejected: term analysis not ready');
      return { ok: false, error: 'terms-not-ready', message: '术语分析未完成，请先完成术语分析后再开始翻译（可点击任务行的「术语分析」重新分析）', terms: termState };
    }
    runningTasks.add(id);
    const started = setTaskStatusFrom(storage.db, id, 'running', Date.now(), ['pending', 'paused', 'failed', 'done']);
    if (!started) {
      runningTasks.delete(id);
      return { ok: false, error: 'task-state-changed', message: '任务状态已变化，请刷新后重试' };
    }
    if (targetLang !== storedTargetLang) setTaskTargetLang(storage.db, id, targetLang);
    // 残留 claimed 回滚 pending（崩溃/强杀时在途批次遗留，否则永远不会被重新认领）
    try { storage.db.prepare("UPDATE queue SET status='pending' WHERE task_id=? AND status='claimed'").run(id); } catch (e) { logSwallowed('run-translation.ts', e); }
    // 兜底：needs_retranslate 是明确的可重跑状态；即使队列行缺失（例如无候选待选择降级、历史数据），开始运行时也补 pending 队列
    // 零候选降级发生在本次收集结束、不在此处入队，避免同一轮 worker 立刻再次领取形成原地重试循环
    try {
      storage.db.prepare("INSERT OR IGNORE INTO queue (task_id, idx, source_hash, status, preferred_node, priority, avoid_node) SELECT task_id, idx, source_hash, 'pending', NULL, 1, NULL FROM ledger WHERE task_id=? AND state='needs_retranslate'").run(id);
    } catch (e) { logSwallowed('run-translation.ts', e); }
    // 代理池配置一次性下发：开始翻译时把保存的待应用快照真正应用到代理池
    try { applyProxySettingsSnapshot(); } catch (e) { log.warn({ taskId: id, error: errMsg(e) }, 'apply proxy settings snapshot failed'); }
    taskStopFlags.delete(id);
    log.info({ taskId: id, targetLang }, 'task started');
    broadcast({ type: 'task-started', id });
    // 异步执行，不阻塞响应
    (async () => {
      try {
        // 从 SQLite ledger 读取条目源文本（entries 不再存 JSON 文件）
        const ledgerRows = LedgerRowSchema.partial().array().parse(storage.db.prepare('SELECT idx, source FROM ledger WHERE task_id=?').all(id));
        const byIdxMap = new Map<number, { idx: number; source: string }>();
        for (const r of ledgerRows) {
          if (!byIdxMap.has(Number(r.idx)) || (r.source != null && String(r.source).trim())) {
            byIdxMap.set(Number(r.idx), { idx: Number(r.idx), source: String(r.source ?? '') });
          }
        }
        const byIdx = byIdxMap;
        const q = createQueueService(storage.db);
        // 调度器：从数据库读取已启用翻译节点，按优先级/失败率选择；失败则记录并冷却
        const sched = new Scheduler(DEFAULT_SCHEDULER_CONFIG, nodeLoadTracker);
        const nodeRegistry = new NodeRegistry();
        nodeRegistry.add(new GoogleFreeNode());
        nodeRegistry.add(new GoogleInternalNode());
        nodeRegistry.add(new AlibabaNode());
        nodeRegistry.add(new BilibiliNode());
        nodeRegistry.add(new BingNode());
        nodeRegistry.add(new LaraNode());
        nodeRegistry.add(new LingvanexNode());
        nodeRegistry.add(new MyMemoryNode());
        nodeRegistry.add(new LocalLlamaNode());
        const adapterMap = new Map<string, TranslationNode>(nodeRegistry.list().map((n) => [n.id, n]));
        const dbNodes = NodeRowSchema.partial().array().parse(storage.db.prepare('SELECT id, type, enabled, priority, max_chars, batch, adult, failure_count, max_concurrent FROM nodes').all());
        // Profile 三开关接线：按任务 profile 名读 config/profiles/<name>.json；
        // 文件缺失全开（保持守护进程现行行为），文件存在时尊重开关（缺省同 profile-loader：local/paid 关、batch 开）。
        let profSwitches = { localEnabled: true, paidEnabled: true, batchEnabled: true };
        try {
          const prow = storage.db.prepare('SELECT profile FROM tasks WHERE id=?').get(id) as { profile?: unknown } | undefined;
          const pname = String(prow?.profile ?? '').replace(/[^A-Za-z0-9_-]/g, '') || 'default';
          const fsSync = await import('node:fs');
          const ppath = `config/profiles/${pname}.json`;
          if (fsSync.existsSync(ppath)) {
            const raw = JSON.parse(fsSync.readFileSync(ppath, 'utf8')) as Record<string, unknown>;
            profSwitches = { localEnabled: raw.localEnabled === true, paidEnabled: raw.paidEnabled === true, batchEnabled: raw.batchEnabled !== false };
            log.info({ taskId: id, profile: pname, ...profSwitches }, 'profile switches applied');
          }
        } catch (e) { logSwallowed('run-translation.ts', e); }
        const schedNodes = dbNodes
          .filter(n => !!n.enabled)
          .map(n => ({ id: String(n.id), type: String(n.type ?? 'free'), enabled: true as const, maxChars: Number(n.max_chars ?? 0) || 0, maxConcurrent: Math.max(1, Number(n.max_concurrent ?? 5) || 5), batch: !!n.batch, adult: !!n.adult, failureRate: (Number(n.failure_count ?? 0) || 0) / 10, priority: Number(n.priority ?? 0) || 0 }))
          .filter(n => (profSwitches.localEnabled || n.type !== 'local') && (profSwitches.paidEnabled || n.type !== 'paid'))
          .map(n => profSwitches.batchEnabled ? n : { ...n, batch: false });
        sched.setNodes(schedNodes);
        // 术语表运行级快照缓存：认领组批与逐条结算原先每批/每条全量读 glossary，改 5s TTL 快照（任务术语优先）
        let glossaryCache: GlossarySnapshot | null = null;
        const loadGlossarySnapshot = (): GlossarySnapshot => {
          const now = Date.now();
          if (glossaryCache && now - glossaryCache.at < 5000) return glossaryCache;
          const grows = GlossaryRowSchema.partial().array().parse(storage.db.prepare("SELECT term, kind, target FROM glossary WHERE task_id = '' OR task_id=? ORDER BY (task_id=?) DESC").all(id, id));
          // 精确同名去重：排序保证任务级行在前，任务级覆盖全局；大小写不同视为不同术语。
          const seenTerms = new Set<string>();
          const terms: TermEntry[] = [];
          for (const x of grows) {
            const term = String(x.term ?? '');
            if (!term || seenTerms.has(term)) continue;
            seenTerms.add(term);
            terms.push({ term, translation: String(x.target ?? term), kind: (x.kind === 'fixed' ? 'fixed' : 'keep') as TermEntry['kind'] });
          }
          // TTL 到点重查但术语内容未变（含顺序）时：复用上一快照的派生数据（门禁/QA 索引、批术语、keep 术语），
          // 只刷新时间戳；只有术语变化才重建索引，避免每个 TTL 周期都重建。
          if (glossaryCache && sameGlossaryTerms(glossaryCache.terms, terms)) {
            glossaryCache.at = now;
            return glossaryCache;
          }
          glossaryCache = buildGlossarySnapshot(terms, now);
          return glossaryCache;
        };
        // 批量合并翻译：累积条目至翻译节点 maxChars 的 ~80%，合并为一次请求
        const TARGET_RATIO = 0.8;
        // 运行复用缓存：本次运行内翻译完成同 hash 条目的译文供后续批次直接复用（只读兄弟行，不改写兄弟）
        const siblingReuseCache = new Map<string, { target: string; nodeId: string }>();
        const lookupSiblingReuse = (sourceHash: string, selfIdx: number): { target: string; nodeId: string } | null => {
          if (!sourceHash) return null;
          const cached = siblingReuseCache.get(sourceHash);
          if (cached) return cached;
          try {
            const row = LedgerRowSchema.partial().nullable().parse(storage.db.prepare("SELECT target, node_id FROM ledger WHERE task_id=? AND source_hash=? AND idx<>? AND state IN ('translated','retranslated') AND target IS NOT NULL AND TRIM(target)<>'' ORDER BY idx DESC LIMIT 1").get(id, sourceHash, selfIdx) ?? null);
            if (row?.target) {
              const hit = { target: String(row.target), nodeId: row.node_id ? String(row.node_id) : '' };
              siblingReuseCache.set(sourceHash, hit);
              return hit;
            }
          } catch (e) { logSwallowed('run-translation.ts', e); }
          return null;
        };
        const processOne = async (batch: { idx: number; sourceHash: string; preferredNode: string | null; avoidNode?: string | null; text: string; sourceText: string; proxyArg?: { host: string; port: number; protocol: 'http' | 'socks5'; username?: string | undefined; password?: string | undefined } | null; usedProxy?: string | null; hadHashEscape?: boolean; protectedTags?: string[]; termPlaceholders?: TermPlaceholder[] }[], reuse?: ReadonlyMap<number, { target: string; nodeId: string }>) => {
          if (batch.length === 0) return { ok: false };
          const first = batchFirst(batch);
          const firstText = first.sourceText ?? first.text;
          const item = { idx: first.idx, kind: entryKindForText(firstText), text: firstText, adult: await isAdultText(firstText) };
          const failedSources = new Set<string>();
          let avoidNodeId = first.avoidNode ?? null;
          if (!avoidNodeId) {
            try {
              const hasVer = storage.db.prepare('SELECT 1 FROM entry_versions WHERE task_id=? AND idx=? LIMIT 1').get(id, first.idx);
              if (hasVer) {
                const vr = EntryVersionRowSchema.partial().nullable().parse(storage.db.prepare('SELECT node_id FROM entry_versions WHERE task_id=? AND idx=? ORDER BY created_at DESC LIMIT 1').get(id, first.idx) ?? null);
                avoidNodeId = vr?.node_id ?? null;
              } else {
                const lr = LedgerRowSchema.partial().nullable().parse(storage.db.prepare('SELECT node_id, state FROM ledger WHERE task_id=? AND idx=?').get(id, first.idx) ?? null);
                if (lr?.state === 'needs_retranslate') avoidNodeId = lr?.node_id ?? null;
              }
            } catch (e) { logSwallowed('run-translation.ts', e); }
          }
          let nodeId = first.preferredNode || '';
          if (!nodeId) {
            // t13 F3：首选翻译节点同样传本批代理端点键，使 proxy+node 组合冷却在首选时生效（与换翻译节点路径对齐）
            const picked = sched.pickNode(item, failedSources, avoidNodeId ?? undefined, first.usedProxy ?? undefined);
            nodeId = picked?.id ?? 'google-free';
          }
           // §4.2 批合并：用独占行 #### 连接（send-text joinBatch）；§4.1 预处理已在 claimBatch 完成
           const combinedText = joinBatch(batch.map(b => b.text));
           log.debug({ taskId: id, batchSize: batch.length, nodeId, chars: combinedText.length }, 'translating batch');
           const t0 = Date.now();
            let results: { ok: boolean; text: string; error?: string | undefined }[] = [];
            let nodeSwitches = 0;
            let usedProxy: string | null = null;
            const MAX_SWITCHES = Math.max(3, schedNodes.length);
            let entrySuccess = false;
            // t8c 逐条结构失败记录：entryPos -> 结构失败过的翻译节点集合（批内换翻译节点重试的耗尽判定，逐条隔离不污染批友）
            const entryStructureFailedNodes = new Map<number, Set<string>>();
            let nodeLoopExhausted = false;
            const markEntryStructure = (pos: number, failed: boolean, onNode: string): void => {
              if (!failed) return;
              const s = entryStructureFailedNodes.get(pos) ?? new Set<string>();
              s.add(onNode);
              entryStructureFailedNodes.set(pos, s);
            };
            const entryStructureFailedNow = (pos: number, text: string): boolean => {
              const bb = batch[pos];
              if (!bb) return false;
              const src = bb.sourceText ?? bb.text;
              const tgt = bb.hadHashEscape ? restoreHashEscape(text) : text;
              return structureChecks(src, tgt).some((c) => !c.passed);
            };
            // 术语占位符严格计数（原始回包上判：缺失/重复/游离 ⟦T{n}⟧ 即本条失败，口径同结构失败逐条隔离）；
            // 校验结果同时累计到翻译节点占位符统计；失败时跳过版本入册并标记具体失败原因。
            const entryPlaceholderFailedNodes = new Map<number, Set<string>>();
            const validateEntryPlaceholders = (bb: (typeof batch)[number], rawText: string, onNode: string): TermPlaceholderValidation | null => {
              if (!bb.termPlaceholders?.length) return null;
              const validation = validateTermPlaceholders(rawText ?? '', bb.termPlaceholders);
              recordNodePlaceholderValidation(id, onNode, bb.termPlaceholders, validation);
              sched.recordPlaceholderValidation(onNode, validation.ok);
              if (!validation.ok) {
                log.warn({
                  taskId: id,
                  idx: bb.idx,
                  nodeId: onNode,
                  reasons: validation.reasons,
                  missing: validation.missing,
                  duplicated: validation.duplicated,
                  unexpected: validation.unexpected,
                  placeholders: bb.termPlaceholders.map((p) => p.token),
                }, 'term placeholder validation failed; translation not recorded');
              }
              return validation;
            };
            const markEntryPlaceholder = (pos: number, failed: boolean, onNode: string): void => {
              if (!failed) return;
              const s = entryPlaceholderFailedNodes.get(pos) ?? new Set<string>();
              s.add(onNode);
              entryPlaceholderFailedNodes.set(pos, s);
            };
            // 全部引擎版本留痕：每次翻译节点尝试返回文本即以未选中状态入册（重译失败待选择时全部版本可供挑选；采纳时结算再自动选中最新）
            const recordAttemptVersion = (pos: number, rawText: string, onNode: string): void => {
              const bb = batch[pos];
              if (!bb) return;
              let t = rawText ?? '';
              if (bb.protectedTags && bb.protectedTags.length > 0) t = restoreTags(t, bb.protectedTags);
              if (bb.hadHashEscape) t = restoreHashEscape(t);
              if (bb.termPlaceholders && bb.termPlaceholders.length > 0) t = restoreTermPlaceholders(t, bb.termPlaceholders).text;
              if (!t.trim()) return;
              try {
                // ?? null：无台账行时 .get() 返回 undefined，nullable schema 对 undefined 抛错会被吞、入册永不执行
                const lr = LedgerRowSchema.partial().nullable().parse(storage.db.prepare('SELECT target, source FROM ledger WHERE task_id=? AND idx=?').get(id, bb.idx) ?? null);
                recordEntryVersionAttempt(storage.db, id, bb.idx, t, onNode, String(lr?.target ?? ''), String(lr?.source ?? bb.sourceText ?? ''));
              } catch (e) { logSwallowed('run-translation.ts', e); }
            };
            // 收集阶段候选门禁评估（口径同结算：还原三段 → 占位严格计数 → checkTermGate → structure/semantic checks）
            const evaluateCollectedCandidate = async (bb: (typeof batch)[number], rawReturned: string, onNode: string): Promise<{ text: string; passAll: boolean; gateFailNames: string[]; placeholderOk: boolean }> => {
              const srcText = bb.sourceText ?? bb.text;
              let t = rawReturned ?? '';
              if (bb.protectedTags && bb.protectedTags.length > 0) t = restoreTags(t, bb.protectedTags);
              if (bb.hadHashEscape) t = restoreHashEscape(t);
              const placeholderValidation = validateEntryPlaceholders(bb, rawReturned ?? '', onNode);
              const placeholderFailed = placeholderValidation !== null && !placeholderValidation.ok;
              if (bb.termPlaceholders && bb.termPlaceholders.length > 0) {
                const restoredPh = restoreTermPlaceholders(t, bb.termPlaceholders);
                t = restoredPh.text;
              }
              let termGateOk = !placeholderFailed;
              let qaOptions: SemanticCheckOptions = {};
              let qaIndex: SemanticCheckIndex | undefined;
              try {
                const snap = loadGlossarySnapshot();
                if (snap.terms.length > 0) {
                  // 索引与术语快照同生命周期：同一快照下所有条目复用，不逐条重建
                  if (!checkTermGateWithIndex(snap.gateIndex, srcText, t).ok) termGateOk = false;
                  qaOptions = snap.qaOptions;
                  qaIndex = snap.qaIndex;
                }
              } catch (e) { logSwallowed('run-translation.ts', e); }
              let qaStructureFailed = false;
              let qaSemanticFailed = false;
              const names: string[] = [];
              try {
                const sr = structureChecks(srcText, t);
                const smr = semanticChecks(srcText, t, [], qaOptions, qaIndex);
                qaStructureFailed = sr.some((c) => !c.passed);
                qaSemanticFailed = smr.some((c) => !c.passed);
                names.push(...(placeholderFailed ? ['term-placeholder'] : []), ...(!termGateOk ? ['term-gate'] : []), ...[...sr, ...smr].filter((c) => !c.passed).map((c) => c.name));
              } catch (e) { logSwallowed('run-translation.ts', e); }
              return { text: t, passAll: !placeholderFailed && termGateOk && !qaStructureFailed && !qaSemanticFailed && t.trim().length > 0, gateFailNames: names, placeholderOk: !placeholderFailed };
            };
            const failedAttempts: Array<{ nodeId: string; failureType: string; lastError: string | null }> = [];
            const fixedProxyArg = first.proxyArg ?? undefined;
            const fixedUsedProxy = first.usedProxy ?? null;
            let finalFailureType: string | null = null;
            // 入册快照：结算时 isRetranslation 的「有历史版本」判定只认运行开始前已存在的版本行；
            // 本次尝试刚入册的版本不得把首译条目误判为重译（待选择）
            const hadVersionBefore = new Set<number>();
            for (const bb of batch) { try { if (storage.db.prepare('SELECT 1 FROM entry_versions WHERE task_id=? AND idx=? LIMIT 1').get(id, bb.idx)) hadVersionBefore.add(bb.idx); } catch (e) { logSwallowed('run-translation.ts', e); } }
            const reuseAll = !!reuse && reuse.size === batch.length;
            if (reuseAll) {
              results = batch.map((_, ri) => ({ ok: true, text: reuse!.get(ri)!.target }));
              entrySuccess = true;
              // 复用路径同样入册版本（复用文本已还原，直接入册）：否则重译复用命中且门禁失败待选择时候选译文无处留存
              batch.forEach((_, ri) => { const rv = reuse!.get(ri); if (rv) recordAttemptVersion(ri, rv.target, rv.nodeId || nodeId); });
            }
            while (!reuseAll) {
              const node = schedNodes.find(n => n.id === nodeId);
              const adapter: TranslationNode = adapterMap.get(nodeId) ?? new GoogleFreeNode();
              const supportsBatch = !!node?.batch && batch.length > 1;
              results = [];
              let failureType: string | null = null;
              let lastError: string | null = null;
              let proxyAttempts = 0;
              const maxProxyRetries = proxyPool?.maxProxyRetries ?? 2;
              let batchSuccess = false;
              while (true) {
                // 先选代理端点、后选翻译节点：本批代理端点在认领时已选定，失败只换翻译节点、不换代理端点
                const proxyArg = fixedProxyArg;
                usedProxy = fixedUsedProxy;
                if (supportsBatch) {
                  const _t0 = Date.now();
                  const r = await adapter.translate({ text: combinedText, targetLang, proxy: proxyArg });
                  const elapsedMs = Date.now() - _t0;
                  recordNodeTiming(id, nodeId, elapsedMs, r.ok);
                  // §4.2 切分：按独占行 #### 切分（保持段内换行）
                  const rawText = r.text ?? '';
                  const parts = splitBatchResult(rawText);
                  const hasText = rawText.trim().length > 0;
                  sched.recordCall(nodeId, elapsedMs, r.ok && hasText);
                  recordBatchSeparatorResult(id, nodeId, batch.length, parts, r.ok, hasText);
                  if (r.ok && hasText) sched.recordBatchOutcome(nodeId, parts.length === batch.length);
                  if (parts.length === batch.length) {
                    results = parts.map((p: string) => ({ ok: r.ok && p.trim().length > 0, text: p, error: r.error }));
                  } else {
                    if (r.ok && hasText) {
                      const mismatchType = parts.length < batch.length ? 'too_few' : 'too_many';
                      log.warn({
                        taskId: id, nodeId, batchSize: batch.length, partsLength: parts.length,
                        expectedParts: batch.length, actualParts: parts.length, mismatchType,
                        emptySegments: parts.filter((p) => p.trim().length === 0).length,
                      }, 'batch separator count mismatch, falling back to sequential per-item translation');
                    } else {
                      log.warn({ taskId: id, nodeId, batchSize: batch.length, ok: r.ok, hasText, textLength: rawText.length }, 'batch response unavailable, falling back to sequential per-item translation');
                    }
                    results = [];
                    for (const b of batch) {
                      const _t1 = Date.now();
                      const rr = await adapter.translate({ text: b.text, targetLang, proxy: proxyArg });
                      const elapsedFallbackMs = Date.now() - _t1;
                      recordNodeTiming(id, nodeId, elapsedFallbackMs, rr.ok);
                      sched.recordCall(nodeId, elapsedFallbackMs, rr.ok && (rr.text ?? '').trim().length > 0);
                      results.push({ ok: rr.ok, text: rr.text ?? '', ...(rr.error ? { error: rr.error } : {}) });
                    }
                  }
                  const allFailed = results.every(x => !x.ok);
                  failureType = classifyTranslationFailure({ ok: r.ok, text: r.text ?? '', ...(r.error ? { error: r.error } : {}) }, r.status, combinedText);
                  finalFailureType = failureType;
                  lastError = r.error ?? null;
                  if (r.ok && !allFailed) {
                    // t13 F1（批路径同逐条路径）：全部翻译完成条目结构或占位符严格计数失败 -> 换翻译节点重试，批内逐条记录失败翻译节点
                    let anyStructurePass = false;
                    let anyPf = false; let anySf = false;
                    results.forEach((x, pos) => {
                      if (!x.ok) return;
                      const bb = batch[pos];
                      if (!bb) return;
                      const pv = validateEntryPlaceholders(bb, x.text ?? '', nodeId);
                      if (!pv || pv.ok) recordAttemptVersion(pos, x.text ?? '', nodeId);
                      const sf = entryStructureFailedNow(pos, x.text ?? '');
                      const pf = pv !== null && !pv.ok;
                      markEntryStructure(pos, sf, nodeId);
                      markEntryPlaceholder(pos, pf, nodeId);
                      if (sf) anySf = true;
                      if (pf) anyPf = true;
                      if (!sf && !pf) anyStructurePass = true;
                    });
                    if (anyStructurePass) { batchSuccess = true; }
                    else { failureType = anyPf && !anySf ? 'term_placeholder' : 'structure_failed'; finalFailureType = failureType; lastError = anyPf && !anySf ? 'term placeholder strict count failed on all entries' : 'structure check failed on all entries'; }
                    break;
                  }
                  break;
                } else {
                  let allFailed = true;
                  results = [];
                  let firstFail: { ok: boolean; text: string; error?: string | undefined; source?: string | undefined; status?: number | undefined } | undefined;
                  for (const b of batch) {
                    const _t2 = Date.now();
                    const r = await adapter.translate({ text: b.text, targetLang, proxy: proxyArg });
                    const elapsedMs = Date.now() - _t2;
                    recordNodeTiming(id, nodeId, elapsedMs, r.ok);
                    sched.recordCall(nodeId, elapsedMs, r.ok && (r.text ?? '').trim().length > 0);
                    results.push({ ok: r.ok, text: r.text ?? '', error: r.error });
                    if (r.ok) allFailed = false;
                    if (!r.ok && !firstFail) firstFail = { ok: r.ok, text: r.text ?? '', error: r.error, source: b.text, status: r.status };
                  }
                  failureType = firstFail ? classifyTranslationFailure({ ok: false, text: firstFail.text ?? '', ...(firstFail.error ? { error: firstFail.error } : {}) }, firstFail.status, firstFail.source) : 'unknown';
                  finalFailureType = failureType;
                  lastError = firstFail?.error ?? null;
                  if (!allFailed) {
                    // t8c（逐条路径同批合并路径）：全部翻译完成条目结构或占位符严格计数失败 -> 换翻译节点重试
                    let anyStructurePass = false;
                    let anyPf = false; let anySf = false;
                    results.forEach((x, pos) => {
                      if (!x.ok) return;
                      const bb = batch[pos];
                      if (!bb) return;
                      const pv = validateEntryPlaceholders(bb, x.text ?? '', nodeId);
                      if (!pv || pv.ok) recordAttemptVersion(pos, x.text ?? '', nodeId);
                      const sf = entryStructureFailedNow(pos, x.text ?? '');
                      const pf = pv !== null && !pv.ok;
                      markEntryStructure(pos, sf, nodeId);
                      markEntryPlaceholder(pos, pf, nodeId);
                      if (sf) anySf = true;
                      if (pf) anyPf = true;
                      if (!sf && !pf) anyStructurePass = true;
                    });
                    if (anyStructurePass) { batchSuccess = true; }
                    else { failureType = anyPf && !anySf ? 'term_placeholder' : 'structure_failed'; finalFailureType = failureType; lastError = anyPf && !anySf ? 'term placeholder strict count failed on all entries' : 'structure check failed on all entries'; }
                    break;
                  }
                  break;
                }
              }
              if (batchSuccess) {
                try { storage.db.prepare('UPDATE nodes SET failure_count = 0 WHERE id=?').run(nodeId); } catch (e) { logSwallowed('run-translation.ts', e); }
                sched.recordSuccess(nodeId);
                sched.recordPairSuccess(fixedUsedProxy, nodeId);
                entrySuccess = true;
                break;
              }
              try { storage.db.prepare('UPDATE nodes SET failure_count = failure_count + 1, last_failure_type=? WHERE id=?').run(failureType ?? 'unknown', nodeId); } catch (e) { logSwallowed('run-translation.ts', e); }
              log.debug({ taskId: id, nodeId, failureType: failureType ?? 'unknown', batchSize: batch.length, switches: nodeSwitches + 1 }, 'batch node attempt failed, switching node');
              // 先不冷却：换下一个翻译节点继续试，直到全部翻译节点都不行才统一进冷却
              failedAttempts.push({ nodeId, failureType: failureType ?? 'unknown', lastError });
              failedSources.add(nodeId);
              nodeSwitches++;
              // t13 F1：换翻译节点循环走完（达上限或无可用翻译节点）即耗尽——结算时结构失败条目据此落待选择/structure
              if (nodeSwitches >= MAX_SWITCHES) { nodeLoopExhausted = true; break; }
              const next = sched.pickNode(item, failedSources, avoidNodeId ?? undefined, fixedUsedProxy);
              if (!next) { nodeLoopExhausted = true; break; }
              nodeId = next.id;
            }

          // 全部翻译节点都不行才进冷却（任一翻译节点成功则不冷却先前失败的翻译节点）
          if (!entrySuccess) {
            for (const fa of failedAttempts) {
              if (fa.failureType === 'rate_limited') sched.recordPairFailure(fixedUsedProxy, fa.nodeId, fa.lastError ?? 'rate_limited', 60000); // 限流按 proxy+node 组合冷却 60s，不冷却翻译节点本身
              else if (fa.failureType === 'quota_exhausted') sched.recordFailure(fa.nodeId, fa.lastError ?? 'quota_exhausted', 12 * 60 * 60 * 1000);
              else sched.recordFailure(fa.nodeId, fa.lastError ?? fa.failureType);
            }
          }
          log.info({ taskId: id, batchSize: batch.length, nodeId, proxy: usedProxy, ok: results.every(x=>x.ok), durationMs: Date.now()-t0 }, 'batch translated');
          // 写入台账：统一单次结算。本批结算写入包一层事务（≤30 条逐条语句原为各自自动提交，WAL 下开销与掉电窗口都大）；
          // 每 25 条让出点先提交再续开，避免长事务持锁。每条既有 try/catch 兜单个语句失败，整批异常才回滚本分片。
          // 门禁未过补译清单：结算先落待选择，事务提交后由失败收集阶段串行遍历剩余翻译节点补译
          const pendingCollect: Array<{ pos: number; tried: Set<string>; sourceText: string; priorTarget: string }> = [];
          let settleTxnOpen = false;
          try { storage.db.exec('BEGIN IMMEDIATE'); settleTxnOpen = true; } catch (e) { logSwallowed('run-translation.ts', e); }
          try {
          for (let i = 0; i < batch.length; i++) {
            const b = batch[i];
            if (!b) continue;
            // 结算逐条同步门禁：大批合并时每 25 条让出事件循环，避免结算段长时间占住 HTTP
            if (i > 0 && i % 25 === 0) {
              if (settleTxnOpen) { try { storage.db.exec('COMMIT'); settleTxnOpen = false; } catch (e) { logSwallowed('run-translation.ts', e); } }
              await new Promise<void>((resolve) => setImmediate(resolve));
              if (!settleTxnOpen) { try { storage.db.exec('BEGIN IMMEDIATE'); settleTxnOpen = true; } catch (e) { logSwallowed('run-translation.ts', e); } }
            }
            const rr = results[i] ?? { ok: false, text: '', error: 'no result' };
            const reuseHit = reuse?.get(i);
            const itemNodeId = reuseHit?.nodeId || nodeId;
            // 原文（保留 \#）用于 ledger source 与全部门禁；b.text 是发送后文本，仅供适配器
            const sourceText = b.sourceText ?? b.text;

            // §4.3 收方还原：原条目含 \# 时，把结果中的真实换行转回 \#（须在 QA/术语门禁前）
            if (!reuseHit && rr.ok && rr.text && b.protectedTags && b.protectedTags.length > 0) {
              rr.text = restoreTags(rr.text, b.protectedTags);
            }
            if (!reuseHit && rr.ok && rr.text && b.hadHashEscape) {
              rr.text = restoreHashEscape(rr.text);
            }
            // 术语占位符还原（在标签/换行还原之后，固定译文/术语原文原样入文）：严格计数失败整条判负
            let placeholderFailed = false;
            let placeholderOnlyKeepFailed = false;
            if (!reuseHit && rr.ok && rr.text && b.termPlaceholders && b.termPlaceholders.length > 0) {
              const rawText = rr.text;
              const restoredPh = restoreTermPlaceholders(rawText, b.termPlaceholders);
              placeholderFailed = !restoredPh.ok;
              // 细口径：仅 keep 占位符失败、fixed 完整时，结算仍可走保留原文判定（fixed 失败不放行）
              placeholderOnlyKeepFailed = placeholderFailed && termPlaceholdersFixedIntact(rawText, b.termPlaceholders);
              rr.text = restoredPh.text;
            }
            // 先读取结算前状态与现行译文：needs_retranslate/retranslated 且保留旧译文时本次同构成重译，
            // 即使尚无 entry_versions 行（否则重译后只剩 1 个版本行，版本列表看不到旧译文）
            let priorState: EntryState | undefined;
            let priorTarget = '';
            try {
              const lr = LedgerRowSchema.partial().nullable().parse(storage.db.prepare('SELECT state, target FROM ledger WHERE task_id=? AND idx=?').get(id, b.idx) ?? null);
              if (lr?.state) priorState = lr.state as EntryState;
              if (lr?.target) priorTarget = String(lr.target);
            } catch (e) { logSwallowed('run-translation.ts', e); }
            let isRetranslation = priorState === 'needs_retranslate' || priorState === 'retranslated';
            if (!isRetranslation && hadVersionBefore.has(b.idx)) isRetranslation = true;
            let hasHistoryVersions = isRetranslation;
            
            // 术语门禁（含保留原文/固定译文）对重译结果同样生效：不通过则设为需重译
            let termGateOk = true;
            if (placeholderFailed) { termGateOk = false; }
            let qaOptions: SemanticCheckOptions = {};
            let qaIndex: SemanticCheckIndex | undefined;
            try {
              const snap = loadGlossarySnapshot();
              if (snap.terms.length > 0) {
                const gate = checkTermGateWithIndex(snap.gateIndex, sourceText, rr.text ?? '');
                if (!gate.ok) { termGateOk = false; }
                if (placeholderFailed) { termGateOk = false; }
                // t8e 真实固定术语喂入语义门禁（fixed 必含子串 + keep/fixed 覆盖判定）
                // t13 F3：translation===term 的 fixed 同样喂入 contains-fixed（与 term-service 门禁对齐），仅排除空译文
                qaOptions = snap.qaOptions;
                qaIndex = snap.qaIndex;
              }
            } catch (e) { logSwallowed('run-translation.ts', e); }

            // QA 门禁（逐条、切分后执行；失败只影响本条，绝不污染批友——t8a）
            let qaStructureFailed = false;
            let qaStructureExhausted = false;
            let qaSemanticFailed = false;
            let gateFailNames: string[] = [];
            try {
              const structureResults = structureChecks(sourceText, rr.text ?? '');
              const semanticResults = semanticChecks(sourceText, rr.text ?? '', [], qaOptions, qaIndex);
              qaStructureFailed = structureResults.some(c => !c.passed);
              qaSemanticFailed = semanticResults.some(c => !c.passed);
              // 失败项名与全量校验同口径：术语门禁失败记 term-gate 置首，其后结构+语义失败项名
              gateFailNames = [...(placeholderFailed ? ['term-placeholder'] : []), ...(!termGateOk ? ['term-gate'] : []), ...[...structureResults, ...semanticResults].filter(c => !c.passed).map(c => c.name)];
              // t8c 耗尽判定逐条：本条在最终翻译节点仍结构失败、且批内换翻译节点循环已耗尽（去除旧 entrySuccess 批级污染）
              qaStructureExhausted = qaStructureFailed && nodeLoopExhausted && (entryStructureFailedNodes.get(i)?.has(nodeId) ?? false);
            } catch (e) { logSwallowed('run-translation.ts', e); }
            
            // 保留原文自动判定（keep 术语、任一版本都不含保留词；首次翻译同样判定，不再限定重译；
            // 占位失败仅 keep 类失败放行——fixed 丢失仍走待选择，不被吞进保留）
            let keepOriginalHit = false;
            try {
              const { containsKeepTerm } = await import('../../application/term/term-service.js');
              if (rr.ok && !termGateOk && (!placeholderFailed || placeholderOnlyKeepFailed)) {
                const keepHit = loadGlossarySnapshot().keepTerms.filter((term) => containsKeepTerm(String(sourceText), term));
                if (keepHit.length) {
                  const versionRows = EntryVersionRowSchema.partial().array().parse(storage.db.prepare('SELECT target FROM entry_versions WHERE task_id=? AND idx=?').all(id, b.idx));
                  const prevTargets = [...versionRows, ...(priorTarget ? [{ target: priorTarget }] : [])].filter((v) => String(v.target ?? '') !== String(rr.text ?? '')).map((v) => String(v.target ?? ''));
                  const newText = String(rr.text ?? '');
                  const anyVersionHasKeep = keepHit.some((term) => prevTargets.some((t: string) => containsKeepTerm(t, term)) || containsKeepTerm(newText, term));
                  keepOriginalHit = keepHit.length > 0 && !anyVersionHasKeep;
                }
              }
            } catch (e) { logSwallowed('run-translation.ts', e); }
            
            // priorState/priorTarget 已在上方结算前读取（重译判定与版本留痕共用）
            
            // 统一结算（逐条独立；transportFailed = 本条翻译节点运输失败 -> t8b 回队列不结算）
            const resolved = resolveEntryState(priorState, {
              ok: rr.ok,
              isRetranslation,
              hasHistoryVersions,
              termGateOk,
              qaStructureFailed,
              qaStructureExhausted,
              qaSemanticFailed,
              keepOriginalHit,
              failureType: rr.ok ? undefined : (finalFailureType ?? undefined),
              transportFailed: !rr.ok,
              identicalUntranslatable: rr.ok && typeof rr.text === 'string' && rr.text === sourceText && isUntranslatableShape(sourceText),
              targetEmpty: !String(rr.text ?? '').trim(),
            });
            // 门禁未过 → 待选择：首译/重译同一终态 retranslated（无选中版本），全部引擎版本已入册待选；收集阶段再串行遍历剩余翻译节点
            const pendingSelection = resolved.state === 'retranslated';
            if (pendingSelection) {
              // 待选择 = 未采纳：清掉旧选中标记（版本行保留，待用户在重译管理选择）
              try { storage.db.prepare('UPDATE entry_versions SET selected=0 WHERE task_id=? AND idx=?').run(id, b.idx); } catch (e) { logSwallowed('run-translation.ts', e); }
              // 登记补译清单：已试翻译节点 = 本批失败翻译节点 + 最终翻译节点 + 复用来源翻译节点，收集阶段在其外逐个单条补译
              const triedNodes = new Set<string>(failedSources);
              triedNodes.add(nodeId);
              if (reuseHit?.nodeId) triedNodes.add(reuseHit.nodeId);
              // 零候选降级时需恢复重译前的旧译文；target 已在本轮待选择阶段回落为原文
              pendingCollect.push({ pos: i, tried: triedNodes, sourceText, priorTarget: priorTarget && priorTarget !== sourceText ? priorTarget : '' });
            }
            if (resolved.requeue) {
              // t8b：批量或翻译节点运输错误整条回 pending，下一轮换翻译节点或代理端点重试（不写 failed/待选择）
              try { releaseQueueEntry(storage.db, id, b.idx); } catch (e) { logSwallowed('run-translation.ts', e); }
              continue;
            }

            // 确定要保存的 target
            let targetToSave = rr.text;
            if (!rr.ok) {
              try { const old = LedgerRowSchema.partial().nullable().parse(storage.db.prepare('SELECT target FROM ledger WHERE task_id=? AND idx=?').get(id, b.idx) ?? null); if (old?.target) targetToSave = String(old.target); } catch (e) { logSwallowed('run-translation.ts', e); }
            }
            
            // 处理特殊状态的 target
            if (resolved.state === 'no_translation') {
              targetToSave = sourceText.trim();
            } else if (resolved.state === 'kept_original' || pendingSelection) {
              targetToSave = sourceText;
            } else if (resolved.state === 'failed') {
              // failed 保留旧 target（如有），不导出
            }
            
            // 写入 ledger
            appendLedger(storage.db, { taskId: id, idx: b.idx, sourceHash: b.sourceHash, source: sourceText, target: targetToSave, origin: reuseHit ? 'reused' : 'free', nodeId: itemNodeId, attempts: 1, error: rr.ok ? (pendingSelection ? gateFailNames.join(',') : (rr.error ?? '')) : `${classifyTranslationFailure({ ok: rr.ok, text: rr.text ?? '', ...(rr.error ? { error: rr.error } : {}) }, undefined, sourceText)}${rr.error ? ': ' + rr.error : ''}`, durationMs: Date.now()-t0, state: resolved.state, stateReason: resolved.stateReason });
            
            // 统一口径：采纳即清除全部版本记录（版本行只为待选择候选存在；译文已落 ledger，待选择候选已在尝试期入册）
            if (resolved.state === 'translated') {
              try { deleteEntryVersionsByIdx(storage.db, id, b.idx); } catch (e) { logSwallowed('run-translation.ts', e); }
            }
            
            // 保留原文：统一口径清除版本记录（保留判定已在上方结算前读过版本行；kept 时 ledger target=源文）
            if (resolved.state === 'kept_original') {
              try { deleteEntryVersionsByIdx(storage.db, id, b.idx); } catch (e) { logSwallowed('run-translation.ts', e); }
            }

            // 根据新 state 处理队列行
            if (resolved.state === 'untranslated' || resolved.state === 'needs_retranslate') {
              // 保留队列行（pending/claimed），继续处理
            } else {
              // 终态：删除队列行
              try { deleteQueueEntry(storage.db, id, b.idx); } catch (e) { logSwallowed('run-translation.ts', e); }
            }

            // 运行复用缓存：本次结算成功的译文供后续批次同 hash 条目复用（待选择不进缓存）
            if (rr.ok && resolved.state === 'translated' && b.sourceHash && typeof rr.text === 'string' && rr.text.trim()) {
              siblingReuseCache.set(b.sourceHash, { target: rr.text, nodeId: itemNodeId });
            }
            
          }
          } catch (e) {
            if (settleTxnOpen) { try { storage.db.exec('ROLLBACK'); settleTxnOpen = false; } catch (e) { logSwallowed('run-translation.ts', e); } }
            throw e;
          }
          if (settleTxnOpen) { try { storage.db.exec('COMMIT'); settleTxnOpen = false; } catch { try { storage.db.exec('ROLLBACK'); } catch (e) { logSwallowed('run-translation.ts', e); } } }
          // 失败收集阶段（事务已提交后，避免网络调用持锁）：门禁未过条目在已试翻译节点之外串行单条补译，任一候选全门禁通过即采纳并清除版本记录；全败保留全部版本待选择，error 更新为最后一个被评估候选的失败名
          if (pendingCollect.length > 0) {
            for (const pc of pendingCollect) {
              if (taskStopFlags.get(id)) break;
              const bb = batch[pc.pos];
              if (!bb) continue;
              const tried = new Set<string>(pc.tried);
              let lastFailNames = '';
              let adopted = false;
              while (!adopted) {
                const candNode = sched.pickNode(item, tried, avoidNodeId ?? undefined, fixedUsedProxy);
                if (!candNode) break;
                const candId = candNode.id;
                tried.add(candId);
                sched.acquireNode(candId);
                try {
                  const adapter: TranslationNode = adapterMap.get(candId) ?? new GoogleFreeNode();
                  const _t3 = Date.now();
                  const r = await adapter.translate({ text: bb.text, targetLang, proxy: fixedProxyArg });
                  const elapsedCandidateMs = Date.now() - _t3;
                  recordNodeTiming(id, candId, elapsedCandidateMs, r.ok);
                  sched.recordCall(candId, elapsedCandidateMs, r.ok && (r.text ?? '').trim().length > 0);
                  if (!r.ok) {
                    const ft = classifyTranslationFailure({ ok: false, text: r.text ?? '', ...(r.error ? { error: r.error } : {}) }, r.status, bb.text);
                    if (ft === 'rate_limited') sched.recordPairFailure(fixedUsedProxy, candId, r.error ?? ft, 60000);
                    else if (ft === 'quota_exhausted') sched.recordFailure(candId, r.error ?? ft, 12 * 60 * 60 * 1000);
                    else sched.recordFailure(candId, r.error ?? ft);
                    continue;
                  }
                  const ev = await evaluateCollectedCandidate(bb, r.text ?? '', candId);
                  if (ev.placeholderOk) recordAttemptVersion(pc.pos, r.text ?? '', candId);
                  if (ev.passAll) {
                    appendLedger(storage.db, { taskId: id, idx: bb.idx, sourceHash: bb.sourceHash, source: pc.sourceText, target: ev.text, origin: 'free', nodeId: candId, attempts: tried.size, error: '', durationMs: Date.now() - t0, state: 'translated' });
                    try { deleteEntryVersionsByIdx(storage.db, id, bb.idx); } catch (e) { logSwallowed('run-translation.ts', e); }
                    if (bb.sourceHash) siblingReuseCache.set(bb.sourceHash, { target: ev.text, nodeId: candId });
                    try { storage.db.prepare('UPDATE nodes SET failure_count = 0 WHERE id=?').run(candId); } catch (e) { logSwallowed('run-translation.ts', e); }
                    sched.recordSuccess(candId);
                    sched.recordPairSuccess(fixedUsedProxy, candId);
                    adopted = true;
                    log.info({ taskId: id, idx: bb.idx, nodeId: candId }, 'gate-fail collection adopted candidate');
                  } else {
                    lastFailNames = ev.gateFailNames.join(',');
                  }
                } catch {
                  // 单个翻译节点收集异常不扩散：该翻译节点按已试跳过，继续下一个翻译节点
                } finally {
                  sched.releaseNode(candId);
                }
              }
              if (!adopted && lastFailNames) {
                try { storage.db.prepare('UPDATE ledger SET error=? WHERE task_id=? AND idx=?').run(lastFailNames, id, bb.idx); } catch (e) { logSwallowed('run-translation.ts', e); }
              }
              // 全部翻译节点失败且没有任何候选版本（典型：术语占位符严格校验失败，候选按约定不入册）：
              // 继续留在待选择会让用户在“选择版本”里无版本可选、且队列已删，彻底卡死；降级为需重译并保留失败检查名。
              // 不在此处补队列，防止本轮 worker 立刻再次领取造成循环；下一次开始翻译/重译时由 runTask 入口统一补 pending。
              if (!adopted) {
                let candidateCount = 0;
                try { candidateCount = countEntryVersions(storage.db, id, bb.idx); } catch (e) { logSwallowed('run-translation.ts', e); }
                if (candidateCount === 0) {
                  try {
                    if (pc.priorTarget) {
                      storage.db.prepare("UPDATE ledger SET state='needs_retranslate', target=? WHERE task_id=? AND idx=? AND state='retranslated'").run(pc.priorTarget, id, bb.idx);
                    } else {
                      storage.db.prepare("UPDATE ledger SET state='needs_retranslate' WHERE task_id=? AND idx=? AND state='retranslated'").run(id, bb.idx);
                    }
                    log.info({ taskId: id, idx: bb.idx, error: lastFailNames }, 'pending selection has no candidate versions; downgraded to needs_retranslate');
                  } catch (e) { logSwallowed('run-translation.ts', e); }
                }
              }
            }
          }
          try { const done = (rowCount((storage.db.prepare("SELECT COUNT(*) c FROM ledger WHERE task_id=? AND state IN ('translated','no_translation','kept_original') AND target IS NOT NULL AND target != ''").get(id) as { c?: unknown } | undefined)?.c)); const total = (rowCount((storage.db.prepare('SELECT COUNT(DISTINCT idx) c FROM ledger WHERE task_id=?').get(id) as { c?: unknown } | undefined)?.c)); broadcast({ type: 'task-progress', id, done, total }); } catch (e) { logSwallowed('run-translation.ts', e); }
          // 结算层结果信号（供并发爬坡）：entrySuccess = 至少一个翻译节点成功且至少一条结构通过；整批全失败为 false
          return { ok: entrySuccess };
        };
        
        // 条目进入队列按优先级选一个翻译节点（单次选定写入批次）；全局条数 = 同时在飞批次数上限（默认5，全局公用）
        const globalConcurrency = getEntryConcurrency();
        // 代理端点备选可用数低于全局条数时以备选为上限并提示
        const activeProxies = proxyPool?.enabled ? proxyPool.activeCount() : Infinity;
        if (proxyPool?.enabled && activeProxies < globalConcurrency) {
          log.warn({ taskId: id, totalSlots: globalConcurrency, activeProxies }, 'active proxies below requested concurrency, capped');
          broadcast({ type: 'concurrency-capped', id, totalSlots: globalConcurrency, activeProxies });
        }
        const effectiveConcurrency = Math.max(1, Math.min(globalConcurrency, proxyPool?.enabled ? activeProxies : globalConcurrency));
        runStats.set(id, { inFlight: 0, cap: effectiveConcurrency, totalSlots: globalConcurrency, rampAllowed: 1, globalInFlight: globalBudget.snapshot().globalInFlight, globalCap: globalBudget.snapshot().globalCap, byNode: {} });
        const runStartedAt = Date.now(); let claimMsTotal = 0;
        try { storage.db.prepare('UPDATE tasks SET run_started_at=?, run_finished_at=NULL WHERE id=?').run(Date.now(), id); } catch (e) { logSwallowed('run-translation.ts', e); }
        let inFlightBatches = 0;
        // 并发渐进爬坡（AIMD）：全局并发只是上限，不是启动目标。初始仅放行 1 批，
        // 每批成功按 +1/limit 加性扩张（约 limit 次成功后 +1），任一批失败折半收缩，
        // 避免启动瞬间满并发领取/发送打爆内存上限（PM2 512MB 曾把进程杀掉）。
        let rampLimit = 1;
        let rampInUse = 0;
        const rampAcquire = async (): Promise<boolean> => {
          while (true) {
            if (taskStopFlags.get(id)) return false;
            if (rampInUse < Math.max(1, Math.floor(rampLimit))) { rampInUse++; return true; }
            await new Promise((r) => setTimeout(r, 25));
          }
        };
        const rampSuccess = () => {
          // 资源门控递增：高压时成功也收缩，中压不递增——只涨不看资源的旧逻辑会把进程推到被杀边缘
          const rLevel = resourceMonitor.level();
          if (rLevel === 'high') {
            const before = Math.floor(rampLimit);
            rampLimit = Math.max(1, rampLimit / 2);
            const after = Math.floor(rampLimit);
            if (after !== before) {
              const st = runStats.get(id); if (st) st.rampAllowed = after;
              log.warn({ taskId: id, rampAllowed: after, cap: effectiveConcurrency, ...resourceMonitor.snapshot() }, 'concurrency ramp down under resource pressure');
            }
            return;
          }
          if (rLevel === 'medium') {
            log.debug({ taskId: id, cap: effectiveConcurrency, ...resourceMonitor.snapshot() }, 'concurrency ramp up skipped under medium resource pressure');
            return;
          }
          const before = Math.floor(rampLimit);
          // 慢启动：limit<=4 时每批成功 +1 快速爬升；之后加性扩张 +1/limit
          const inc = rampLimit <= 4 ? 1 : 1 / Math.max(1, rampLimit);
          rampLimit = Math.min(effectiveConcurrency, rampLimit + inc);
          const after = Math.floor(rampLimit);
          if (after !== before) {
            const st = runStats.get(id); if (st) st.rampAllowed = after;
            log.debug({ taskId: id, rampAllowed: after, cap: effectiveConcurrency }, 'concurrency ramp up');
          }
        };
        const rampFailure = () => {
          const before = Math.floor(rampLimit);
          rampLimit = Math.max(1, rampLimit / 2);
          const after = Math.floor(rampLimit);
          if (after !== before) {
            const st = runStats.get(id); if (st) st.rampAllowed = after;
            log.warn({ taskId: id, rampAllowed: after, cap: effectiveConcurrency }, 'concurrency ramp down after batch failure');
          }
        };
        const refreshGlobalStats = () => {
          const st = runStats.get(id);
          if (st) {
            const s = globalBudget.snapshot(); st.globalInFlight = s.globalInFlight; st.globalCap = s.globalCap;
            const r = resourceMonitor.snapshot(); st.resourceLevel = r.level; st.rssPct = r.rssPct; st.loopP95Ms = r.loopP95Ms;
          }
        };
        log.info({ taskId: id, cap: effectiveConcurrency, rampStart: 1, globalInFlight: globalBudget.snapshot().globalInFlight, globalCap: globalBudget.snapshot().globalCap }, 'concurrency ramp start (cap is a maximum, not a target)');
        const claimBatch = async () => {
          // 只预读有限窗口（组批最多 30 条）：避免每批认领都全量解析 pending 队列行
          const rows = QueueRowSchema.partial().array().parse(storage.db.prepare("SELECT idx, source_hash, preferred_node, avoid_node FROM queue WHERE task_id=? AND status='pending' ORDER BY priority DESC, idx LIMIT 200").all(id));
          if (rows.length === 0) return [];
          const firstRow = rows[0];
          if (!firstRow) return [];
          const firstEntry = byIdx.get(firstRow.idx ?? 0) ?? { source: '' };
          const lookaheadTexts = rows.slice(0, 30).map((x) => byIdx.get(x.idx ?? 0)?.source ?? '');
          const adultFlags = await batchAdultFlags([firstEntry.source ?? '', ...lookaheadTexts]);
          const firstItem = { idx: firstRow.idx ?? 0, kind: entryKindForText(firstEntry.source ?? ''), text: firstEntry.source ?? '', adult: adultFlags.some(Boolean) };
          // 重译避开上次翻译节点：有历史版本避开最新版本翻译节点，否则 ledger state=needs_retranslate 避开上次翻译节点
          let avoidNodeId: string | null = firstRow.avoid_node ?? null;
          if (!avoidNodeId) {
            try {
              const hasVer = storage.db.prepare('SELECT 1 FROM entry_versions WHERE task_id=? AND idx=? LIMIT 1').get(id, firstRow.idx ?? 0);
              if (hasVer) {
                const vr = EntryVersionRowSchema.partial().nullable().parse(storage.db.prepare('SELECT node_id FROM entry_versions WHERE task_id=? AND idx=? ORDER BY created_at DESC LIMIT 1').get(id, firstRow.idx ?? 0) ?? null);
                avoidNodeId = vr?.node_id ?? null;
              } else {
                const lr = LedgerRowSchema.partial().nullable().parse(storage.db.prepare('SELECT node_id, state FROM ledger WHERE task_id=? AND idx=?').get(id, firstRow.idx ?? 0) ?? null);
                if (lr?.state === 'needs_retranslate') avoidNodeId = lr?.node_id ?? null;
              }
            } catch (e) { logSwallowed('run-translation.ts', e); }
          }
          // 先选代理端点：本批共用这一个代理端点，之后再按优先级选翻译节点；失败只换翻译节点
          const pickedProxy = proxyPool?.enabled ? proxyPool.pick() : undefined;
          const batchProxyArg = pickedProxy ? { host: pickedProxy.host, port: pickedProxy.port, protocol: pickedProxy.protocol, ...(pickedProxy.username ? { username: pickedProxy.username } : {}), ...(pickedProxy.password ? { password: pickedProxy.password } : {}) } : null;
          const batchUsedProxy = pickedProxy ? `${pickedProxy.protocol ?? 'http'}://${pickedProxy.host}:${pickedProxy.port}` : null;
          let nodeId = firstRow.preferred_node || '';
          if (nodeId && sched.isNodeAtCap(nodeId)) {
            // 偏好翻译节点已达 max_concurrent：改选未达上限翻译节点（软上限，无替代时仍用偏好翻译节点）
            const alt = sched.pickNode(firstItem, new Set<string>(), avoidNodeId ?? undefined, batchUsedProxy);
            if (alt) nodeId = alt.id;
          }
          if (!nodeId) {
            const picked = sched.pickNode(firstItem, new Set<string>(), avoidNodeId ?? undefined, batchUsedProxy);
            if (!picked) return [];
            nodeId = picked.id;
          }
          const node = schedNodes.find(n => n.id === nodeId);
          const maxChars = node?.maxChars ?? 5000;
          const target = Math.floor(maxChars * TARGET_RATIO);
          const batch: { idx: number; sourceHash: string; preferredNode: string | null; avoidNode?: string | null; text: string; sourceText: string; proxyArg?: { host: string; port: number; protocol: 'http' | 'socks5'; username?: string | undefined; password?: string | undefined } | null; usedProxy?: string | null; proxyId?: string | null; hadHashEscape?: boolean; protectedTags?: string[]; termPlaceholders?: TermPlaceholder[] }[] = [];
          // §4.1 发送预处理（send-text 一处）：字面 \# → 真实换行；原文存 sourceText
          // §4.2 预检只检候选批：先按发送后文本字符预算（含每界 6 字符分隔符）与 cap 30 算候选，
          // 候选内任一条含字面 #### 则该批改单发第一条（不拼 ####，避免假边界/吞后文）
          const BATCH_CAP = 30;
          const SEP_LEN = 6; // '\n####\n'
          // 术语占位符（常开）：本批适用术语（任务级优先于全局；candidate 存量按 keep）
          let batchTerms: { term: string; kind: 'keep' | 'fixed'; translation: string }[] = [];
          try {
            batchTerms = loadGlossarySnapshot().batchTerms;
            if (firstItem.kind !== 'code' && batchTerms.some((t) => t.term && (firstEntry.source ?? '').includes(t.term))) firstItem.kind = 'keep';
          } catch (e) { logSwallowed('run-translation.ts', e); }
          const candidates: { r: (typeof rows)[number]; text: string; sendT: string; protectedTags: string[]; termPlaceholders: TermPlaceholder[] }[] = [];
          let chars = 0;
          const seenHashes = new Set<string>();
          for (const r of rows) {
            const text = byIdx.get(r.idx ?? 0)?.source ?? '';
            // t8f：空源文永不入批（认领时过滤并删队列行，残留空源不会被反复领取）
            if (!text.trim()) { try { deleteQueueEntry(storage.db, id, r.idx ?? 0); } catch (e) { logSwallowed('run-translation.ts', e); } continue; }
            // 同批同 hash 去重：同批只送一份，其余留队列，下一批由运行复用缓存/兄弟行直接复用、不再送翻译节点
            const rh = String(r.source_hash ?? '');
            if (rh) { if (seenHashes.has(rh)) continue; seenHashes.add(rh); }
            const ph = applyTermPlaceholders(text, batchTerms);
            const prot = protectTags(toSendText(ph.text));
            const sendT = prot.text;
            const addLen = candidates.length === 0 ? sendT.length : SEP_LEN + sendT.length;
            if (candidates.length > 0 && chars + addLen > target) break;
            candidates.push({ r, text, sendT, protectedTags: prot.tags, termPlaceholders: ph.placeholders });
            chars += addLen;
            if (chars >= target || candidates.length >= BATCH_CAP) break;
          }
          const claimOne = (c: (typeof candidates)[number]) => {
            storage.db.prepare("UPDATE queue SET status='claimed' WHERE task_id=? AND idx=?").run(id, c.r.idx ?? 0);
            batch.push({ idx: c.r.idx ?? 0, sourceHash: c.r.source_hash ?? '', preferredNode: nodeId, avoidNode: c.r.avoid_node ?? null, text: c.sendT, sourceText: c.text, proxyArg: batchProxyArg, usedProxy: batchUsedProxy, proxyId: pickedProxy?.id ?? null, hadHashEscape: entryHasHashEscape(c.text), protectedTags: c.protectedTags, termPlaceholders: c.termPlaceholders });
          };
          const firstCand = candidates[0];
          if (firstCand && candidates.some((c) => c.text.includes('####'))) claimOne(firstCand);
          else for (const c of candidates) claimOne(c);
          inFlightBatches++;
          // 翻译节点在飞登记（max_concurrent 软门控）+ 代理端点在飞登记（pick 优先未达上限者）
          sched.acquireNode(nodeId);
          if (pickedProxy) proxyPool?.acquireEndpoint(pickedProxy.id);
          { const st = runStats.get(id); if (st) { st.inFlight++; st.byNode[nodeId] = (st.byNode[nodeId] ?? 0) + 1; } }
          if (batch.length === 0) {
            // 候选被过滤为空：立即释放登记，避免计数泄漏（工人按空批分支直接返回，不走 finally）
            inFlightBatches = Math.max(0, inFlightBatches - 1);
            sched.releaseNode(nodeId);
            if (pickedProxy) proxyPool?.releaseEndpoint(pickedProxy.id);
            { const st = runStats.get(id); if (st) { st.inFlight = Math.max(0, st.inFlight - 1); st.byNode[nodeId] = Math.max(0, (st.byNode[nodeId] ?? 1) - 1); } }
            return batch;
          }
          log.debug({ taskId: id, batchSize: batch.length, nodeId, proxy: batchUsedProxy, firstIdx: batch[0]?.idx, lastIdx: batch[batch.length - 1]?.idx }, 'batch claimed');
          return batch;
        };

        type BatchItems = Parameters<typeof processOne>[0];
        function partitionReuse(items: BatchItems) {
          const send: BatchItems = [];
          const reuseItems: BatchItems = [];
          const reuse = new Map<number, { target: string; nodeId: string }>();
          for (const b of items) {
            const src = b.sourceText ?? b.text;
            const hit = lookupSiblingReuse(b.sourceHash, b.idx);
            if (hit && hit.target.trim() && hit.target !== src) {
              reuse.set(reuseItems.length, hit);
              reuseItems.push(b);
            } else send.push(b);
          }
          return { send, reuseItems, reuse };
        }

        const workers = Array.from({ length: effectiveConcurrency }, async () => {
          while (true) {
            const stopReq = taskStopFlags.get(id);
            if (stopReq) { log.info({ taskId: id, stop: stopReq }, 'run worker stopping at batch boundary'); break; }
            // 爬坡门控：先拿到放行名额再认领（名额不足时在此等待，等待期间响应停止标志）
            const acquired = await rampAcquire();
            if (!acquired) { log.info({ taskId: id, stop: taskStopFlags.get(id) }, 'run worker stopping at batch boundary'); break; }
            // 跨运行全局预算：先过本运行爬坡，再申请全局在飞名额（排队期间响应停止标志）
            const budgetOk = await globalBudget.acquire(id, () => !!taskStopFlags.get(id));
            if (!budgetOk) {
              rampInUse = Math.max(0, rampInUse - 1);
              log.info({ taskId: id, stop: taskStopFlags.get(id) }, 'run worker stopping at batch boundary');
              break;
            }
            refreshGlobalStats();
            const __claimT0 = Date.now();
            const batch = await claimBatch();
            claimMsTotal += Date.now() - __claimT0;
            if (batch.length === 0) {
              rampInUse = Math.max(0, rampInUse - 1);
              globalBudget.release();
              refreshGlobalStats();
              if (inFlightBatches > 0) { await new Promise((r) => setTimeout(r, 50)); continue; }
              break;
            }
            const nid = String(batchFirst(batch).preferredNode ?? '');
            let batchFailed = false;
            let batchSettledOk = false;
            let rampMeasured = false;
            try {
              const part = partitionReuse(batch);
              if (part.send.length > 0) { rampMeasured = true; const r = await processOne(part.send); if (r?.ok) batchSettledOk = true; }
              if (part.reuseItems.length > 0) { const r = await processOne(part.reuseItems, part.reuse); if (r?.ok) batchSettledOk = true; }
            }
            catch (e) { batchFailed = true; log.error({ taskId: id, error: String(e) }, 'batch failed'); }
            finally {
              inFlightBatches = Math.max(0, inFlightBatches - 1);
              rampInUse = Math.max(0, rampInUse - 1);
              globalBudget.release();
              refreshGlobalStats();
              // 结算层信号：抛异常或整批全失败才折半收缩；至少一条结算成功才扩张；纯复用批（无发送）不计量
              if (rampMeasured) { if (batchFailed || !batchSettledOk) rampFailure(); else rampSuccess(); }
              const st = runStats.get(id); if (st) { st.inFlight = Math.max(0, st.inFlight - 1); st.byNode[nid] = Math.max(0, (st.byNode[nid] ?? 1) - 1); }
              sched.releaseNode(nid);
              const pid = String((batchFirst(batch) as { proxyId?: unknown })?.proxyId ?? '');
              if (pid && proxyPool?.enabled) proxyPool.releaseEndpoint(pid);
            }
          }
        });
        await Promise.all(workers);
        runStats.delete(id);
        try { const cp = checkpointWal(storage.db); if (cp) log.debug({ taskId: id, ...cp }, 'wal checkpoint after run'); } catch (e) { logSwallowed('run-translation.ts', e); }
        const stopFlagC = taskStopFlags.get(id);
        if (stopFlagC) {
          try { storage.db.prepare("UPDATE queue SET status='pending' WHERE task_id=? AND status='claimed'").run(id); } catch (e) { logSwallowed('run-translation.ts', e); }
          setTaskStatusFrom(storage.db, id, stopFlagC, Date.now(), ['running']);
          broadcast({ type: stopFlagC === 'paused' ? 'task-paused' : 'task-cancelled', id });
          log.info({ taskId: id, stop: stopFlagC }, 'task run stopped before completion; remaining entries stay pending for resume');
        } else {
        // 完成后生成最终输出文件
        try {
          const fsPromises = await import('node:fs/promises');
          await fsPromises.mkdir('data/output', { recursive: true });
          let skeletonText: string | null = null;
          try {
            const man = JSON.parse(await fsPromises.readFile(`data/tasks/${id}/manifest.json`, 'utf-8')) as { format?: unknown; files?: Array<{ kind?: unknown; skeletonFile?: unknown }> };
            const rec = man.format === 'json' && Array.isArray(man.files) ? man.files[0] : undefined;
            if (rec && (rec.kind === 'json-array' || rec.kind === 'json-map') && typeof rec.skeletonFile === 'string') {
              const rows = LedgerRowSchema.partial().array().parse(storage.db.prepare('SELECT idx, source, target, state FROM ledger WHERE task_id=? ORDER BY idx').all(id));
              const skel = await fsPromises.readFile(`data/tasks/${id}/${rec.skeletonFile.split(/[\\/]/).pop()}`, 'utf-8');
              const tmap = new Map<number, string>();
              for (const r of rows) { if (r.target && r.state !== 'untranslated' && r.state !== 'failed') tmap.set(Number(r.idx ?? 0), String(r.target)); }
              skeletonText = renderJsonSkeletonText(rec.kind, skel, tmap);
            }
          } catch (e) { logSwallowed('run-translation.ts', e); }
          if (skeletonText !== null) {
            // 骨架保形：整串分片写盘并让出事件循环（按字节切片避免代理对切断乱码）
            const fh = await fsPromises.open(`data/output/${id}.json`, 'w');
            try {
              const buf = Buffer.from(skeletonText, 'utf-8');
              const CHUNK = 1024 * 1024;
              for (let off = 0; off < buf.length; off += CHUNK) {
                await fh.write(buf.subarray(off, off + CHUNK));
                if (off + CHUNK < buf.length) await new Promise<void>((resolve) => setImmediate(resolve));
              }
            } finally { await fh.close(); }
          } else {
            // 映射导出流式写盘：SQL 按 source 字典序迭代，避免全量行/映射/整串三重内存尖峰
            await writeSourceSortedExportJson(`data/output/${id}.json`, iterateLedgerExportRowsSorted(storage.db, id), (r) => {
              if (!r.source || !r.target || r.state === 'untranslated' || r.state === 'failed') return null;
              return String(r.target);
            });
          }
          try {
            const stat = await fsPromises.stat(`data/output/${id}.json`);
            const retentionDays = getRetentionDays(storage, 'artifactRetentionDays', 7);
            const now = Date.now();
            const taskRow = TaskRowSchema.partial().nullable().parse(storage.db.prepare('SELECT name, display_name FROM tasks WHERE id=?').get(id) ?? null);
            storage.db.prepare('INSERT OR REPLACE INTO artifacts (id, task_id, task_name, file_name, file_path, kind, target_lang, size_bytes, source_file_name, created_at, expires_at, deleted_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)')
              .run(`artifact-${id}`, id, String(taskRow?.name ?? taskRow?.display_name ?? id), `${id}.json`, `data/output/${id}.json`, 'final', 'zh', stat.size, `${id}.json`, now, now + retentionDays * 86400000, null);
          } catch (e) { logSwallowed('run-translation.ts', e); }
        } catch (e) { logSwallowed('run-translation.ts', e); }
        // 完成后清理进程临时文件
        try {
          const { cleanupTaskFiles } = await import('../../application/task/cleanup.js');
          await cleanupTaskFiles(id, true); // 保留导出文件，仅清理 pending entries 临时文件
        } catch (e) { logSwallowed('run-translation.ts', e); }
        const failedCnt = (rowCount((storage.db.prepare("SELECT COUNT(*) c FROM ledger WHERE task_id=? AND state='failed'").get(id) as { c?: unknown } | undefined)?.c));
        if (failedCnt > 0) {
          setTaskStatusFrom(storage.db, id, 'failed', Date.now(), ['running']);
          const __snap = nodeTimingSnapshot(id);
          log.warn({ taskId: id, failed: failedCnt, durationMs: Date.now() - runStartedAt, claimMs: claimMsTotal, nodeStats: __snap }, 'task run finished with failed entries');
          broadcast({ type: 'task-failed', id, error: `${failedCnt} entries failed` });
        } else {
          setTaskStatusFrom(storage.db, id, 'done', Date.now(), ['running']);
          const __snap = nodeTimingSnapshot(id);
          const __durMs = Date.now() - runStartedAt;
          const __translateMs = __snap.reduce((s, n) => s + n.totalMs, 0);
          log.info({ taskId: id, durationMs: __durMs, claimMs: claimMsTotal, translateMs: __translateMs, otherMs: Math.max(0, __durMs - claimMsTotal - __translateMs), nodeStats: __snap }, 'task run done');
          broadcast({ type: 'task-done', id });
        }
        }
      } catch (e) {
        const stopFlagE = taskStopFlags.get(id);
        if (stopFlagE) {
          // 停止请求引发的异常不能被记成 failed，否则暂停/取消结果会被异常路径覆盖。
          try { storage.db.prepare("UPDATE queue SET status='pending' WHERE task_id=? AND status='claimed'").run(id); } catch (e2) { logSwallowed('run-translation.ts', e2); }
          setTaskStatusFrom(storage.db, id, stopFlagE, Date.now(), ['running']);
          log.info({ taskId: id, stop: stopFlagE, error: errMsg(e) }, 'task run stopped after error; remaining entries stay pending for resume');
          broadcast({ type: stopFlagE === 'paused' ? 'task-paused' : 'task-cancelled', id });
        } else {
          setTaskStatusFrom(storage.db, id, 'failed', Date.now(), ['running']);
          log.error({ taskId: id, error: errMsg(e), nodeStats: nodeTimingSnapshot(id) }, 'task run crashed');
          broadcast({ type: 'task-failed', id, error: errMsg(e) });
        }
      } finally {
        try { storage.db.prepare('UPDATE tasks SET run_finished_at=? WHERE id=?').run(Date.now(), id); } catch (e) { logSwallowed('run-translation.ts', e); }
        taskStopFlags.delete(id);
        runningTasks.delete(id);
        nodeTiming.delete(id);
      }
    })();
    return { ok: true, id, targetLang };
  };

  return { runTask };
};
