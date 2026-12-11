import type { TranslationNode } from '../../domain/translation/node-port.js';
import type { Storage } from '../../infrastructure/storage/storage.js';
import type { ProxyPool } from '../proxy/proxy-pool.js';
import type { Logger } from 'pino';
import type { TermEntry } from '../../application/term/term-service.js';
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
import { classifyTranslationFailure } from '../../application/translation/failure-classifier.js';
import {
  LedgerRowSchema,
  QueueRowSchema,
  EntryVersionRowSchema,
  GlossaryRowSchema,
  NodeRowSchema,
  TaskRowSchema,
} from '../../domain/translation/api-schemas.js';

type DbNodeRow = { id: unknown; enabled?: unknown; priority?: unknown; max_chars?: unknown; batch?: unknown; adult?: unknown; failure_count?: unknown; max_concurrent?: unknown };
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
type ExportRow = { idx?: unknown; source?: unknown; target?: unknown; ok?: unknown };

export interface RunTranslationServiceDeps {
  storage: Storage;
  runningTasks: Set<string>;
  importingTasks: Set<string>;
  taskStopFlags: Map<string, 'paused' | 'cancelled'>;
  runStats: Map<string, { inFlight: number; cap: number; totalSlots: number; byNode: Record<string, number> }>;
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
}

export const createRunTranslationService = (deps: RunTranslationServiceDeps) => {
  const { storage, runningTasks, importingTasks, taskStopFlags, runStats, broadcast, log, errMsg, rowCount, proxyPool, applyProxySettingsSnapshot, getEntryConcurrency, getTermAnalysisState, sanitizeName, getRetentionDays } = deps;
  const buildExportMap = (rows: ExportRow[]): Record<string, string> => {
    const map: Record<string, string> = {};
    for (const r of rows) {
      if (!r.source || !r.target || !r.ok) continue;
      map[String(r.source)] = String(r.target);
    }
    return map;
  };

  const runTask = async (rawId: string, targetLangInput?: string): Promise<Record<string, unknown>> => {
    const id = sanitizeName(rawId);
    const targetLang = typeof targetLangInput === 'string' && targetLangInput ? targetLangInput : 'zh-CN';
    if (runningTasks.has(id)) return { ok: false, error: 'already running' };
    // 导入未完成时禁止运行：ledger/queue 尚未写全，直接运行会读到空/残缺数据
    if (importingTasks.has(id)) return { ok: false, error: 'importing', message: '任务正在导入，请等待导入完成后再运行' };
    // 术语分析未完成禁止开始翻译：避免术语尚未生成/确认就开译导致译名不一致（前端确认提示之外再加一道服务端门禁）
    const termState = getTermAnalysisState(id);
    if (!termState.complete) {
      log.warn({ taskId: id, terms: termState }, 'task run rejected: term analysis not ready');
      return { ok: false, error: 'terms-not-ready', message: '术语分析未完成，请先完成术语分析后再开始翻译（可点击任务行的「术语分析」重新分析）', terms: termState };
    }
    runningTasks.add(id);
    // 残留 claimed 回滚 pending（崩溃/强杀时在途批次遗留，否则永远不会被重新认领）
    try { storage.db.prepare("UPDATE queue SET status='pending' WHERE task_id=? AND status='claimed'").run(id); } catch {}
    // 代理池配置一次性下发：开始翻译时把保存的待应用快照真正应用到代理池
    try { applyProxySettingsSnapshot(); } catch (e) { log.warn({ taskId: id, error: errMsg(e) }, 'apply proxy settings snapshot failed'); }
    taskStopFlags.delete(id);
    storage.db.prepare('UPDATE tasks SET status=?, updated_at=? WHERE id=?').run('running', Date.now(), id);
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
        // 调度器：从数据库读取已启用节点，按优先级/失败率选择；失败则记录并冷却
        const sched = new Scheduler(DEFAULT_SCHEDULER_CONFIG);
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
        const dbNodes = NodeRowSchema.partial().array().parse(storage.db.prepare('SELECT id, enabled, priority, max_chars, batch, adult, failure_count, max_concurrent FROM nodes').all());
        const schedNodes = dbNodes
          .filter(n => !!n.enabled)
          .map(n => ({ id: String(n.id), enabled: true as const, maxChars: Number(n.max_chars ?? 0) || 0, maxConcurrent: Math.max(1, Number(n.max_concurrent ?? 5) || 5), batch: !!n.batch, adult: !!n.adult, failureRate: (Number(n.failure_count ?? 0) || 0) / 10, priority: Number(n.priority ?? 0) || 0 }));
        sched.setNodes(schedNodes);
        // 批量合并翻译：累积条目至节点 maxChars 的 ~80%，合并为一次请求
        const TARGET_RATIO = 0.8;
        const processOne = async (batch: { idx: number; sourceHash: string; preferredNode: string | null; avoidNode?: string | null; text: string; proxyArg?: { host: string; port: number; protocol: 'http' | 'socks5' } | null; usedProxy?: string | null }[]) => {
          if (batch.length === 0) return;
          const first = batchFirst(batch);
          const firstText = first.text;
          const item = { idx: first.idx, kind: 'plain' as const, text: firstText };
          const failedSources = new Set<string>();
          let avoidNodeId = first.avoidNode ?? null;
          if (!avoidNodeId) {
            try {
              const hasVer = storage.db.prepare('SELECT 1 FROM entry_versions WHERE task_id=? AND idx=? LIMIT 1').get(id, first.idx);
              if (hasVer) {
                const vr = EntryVersionRowSchema.partial().nullable().parse(storage.db.prepare('SELECT node_id FROM entry_versions WHERE task_id=? AND idx=? ORDER BY created_at DESC LIMIT 1').get(id, first.idx));
                avoidNodeId = vr?.node_id ?? null;
              } else {
                const lr = LedgerRowSchema.partial().nullable().parse(storage.db.prepare('SELECT node_id, retranslate FROM ledger WHERE task_id=? AND idx=?').get(id, first.idx));
                if (lr?.retranslate) avoidNodeId = lr?.node_id ?? null;
              }
            } catch {}
          }
          let nodeId = first.preferredNode || '';
          if (!nodeId) {
            const picked = sched.pickNode(item, failedSources, avoidNodeId ?? undefined);
            nodeId = picked?.id ?? 'google-free';
          }
           const combinedText = batch.map(b => b.text).join('\n');
           log.debug({ taskId: id, batchSize: batch.length, nodeId, chars: combinedText.length }, 'translating batch');
           const t0 = Date.now();
            let results: { ok: boolean; text: string; error?: string | undefined }[] = [];
            let nodeSwitches = 0;
            let usedProxy: string | null = null;
            const MAX_SWITCHES = Math.max(3, schedNodes.length);
            let entrySuccess = false;
            const failedAttempts: Array<{ nodeId: string; failureType: string; lastError: string | null }> = [];
            const fixedProxyArg = first.proxyArg ?? undefined;
            const fixedUsedProxy = first.usedProxy ?? null;
            while (true) {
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
                // 先代理后节点：本批代理在认领时已选定，失败只换翻译节点、不换代理
                const proxyArg = fixedProxyArg;
                usedProxy = fixedUsedProxy;
                if (supportsBatch) {
                  const r = await adapter.translate({ text: combinedText, targetLang, proxy: proxyArg });
                  const parts = (r.text ?? '').split('\n');
                  if (parts.length === batch.length) {
                    results = parts.map((p: string) => ({ ok: r.ok && (p ?? '').trim().length > 0, text: p, error: r.error }));
                  } else {
                    log.warn({ taskId: id, nodeId, batchSize: batch.length, partsLength: parts.length }, 'batch line count mismatch, falling back to sequential per-item translation');
                    results = [];
                    for (const b of batch) {
                      const rr = await adapter.translate({ text: b.text, targetLang, proxy: proxyArg });
                      results.push({ ok: rr.ok, text: rr.text ?? '', ...(rr.error ? { error: rr.error } : {}) });
                    }
                  }
                  const allFailed = results.every(x => !x.ok);
                  failureType = classifyTranslationFailure({ ok: r.ok, text: r.text ?? '', ...(r.error ? { error: r.error } : {}) }, undefined, combinedText);
                  lastError = r.error ?? null;
                  if (r.ok && !allFailed) { batchSuccess = true; break; }
                  break;
                } else {
                  let allFailed = true;
                  results = [];
                  let firstFail: { ok: boolean; text: string; error?: string | undefined; source?: string | undefined } | undefined;
                  for (const b of batch) {
                    const r = await adapter.translate({ text: b.text, targetLang, proxy: proxyArg });
                    results.push({ ok: r.ok, text: r.text ?? '', error: r.error });
                    if (r.ok) allFailed = false;
                    if (!r.ok && !firstFail) firstFail = { ok: r.ok, text: r.text ?? '', error: r.error, source: b.text };
                  }
                  failureType = firstFail ? classifyTranslationFailure({ ok: false, text: firstFail.text ?? '', ...(firstFail.error ? { error: firstFail.error } : {}), ...(firstFail.source ? { source: firstFail.source } : {}) }, undefined, firstFail.source) : 'unknown';
                  lastError = firstFail?.error ?? null;
                  if (!allFailed) { batchSuccess = true; break; }
                  break;
                }
              }
              if (batchSuccess) {
                try { storage.db.prepare('UPDATE nodes SET failure_count = 0 WHERE id=?').run(nodeId); } catch {}
                sched.recordSuccess(nodeId);
                entrySuccess = true;
                break;
              }
              try { storage.db.prepare('UPDATE nodes SET failure_count = failure_count + 1, last_failure_type=? WHERE id=?').run(failureType ?? 'unknown', nodeId); } catch {}
              // 先不冷却：换下一个翻译节点继续试，直到全部节点都不行才统一进冷却
              failedAttempts.push({ nodeId, failureType: failureType ?? 'unknown', lastError });
              failedSources.add(nodeId);
              nodeSwitches++;
              if (nodeSwitches >= MAX_SWITCHES) break;
              const next = sched.pickNode(item, failedSources, avoidNodeId ?? undefined);
              if (!next) break;
              nodeId = next.id;
            }

          // 全部翻译节点都不行才进冷却（任一节点成功则不冷却先前失败的节点）
          if (!entrySuccess) {
            for (const fa of failedAttempts) {
              if (fa.failureType === 'rate_limited') sched.recordFailure(fa.nodeId, fa.lastError ?? 'rate_limited', 30000);
              else if (fa.failureType === 'quota_exhausted') sched.recordFailure(fa.nodeId, fa.lastError ?? 'quota_exhausted', 12 * 60 * 60 * 1000);
              else sched.recordFailure(fa.nodeId, fa.lastError ?? fa.failureType);
            }
          }
          log.info({ taskId: id, batchSize: batch.length, nodeId, proxy: usedProxy, ok: results.every(x=>x.ok), durationMs: Date.now()-t0 }, 'batch translated');
          // 写入台账
          for (let i = 0; i < batch.length; i++) {
            const b = batch[i];
            if (!b) continue;
            const rr = results[i] ?? { ok: false, text: '', error: 'no result' };
            // 是否为重译（已有历史版本）
            let isRetranslation = false;
            try { const v = storage.db.prepare('SELECT 1 FROM entry_versions WHERE task_id=? AND idx=? LIMIT 1').get(id, b.idx); if (v) isRetranslation = true; } catch {}
            let retranslate = false;
             let retranslateReason = 'none';
            // 术语门禁（含保留原文/固定译文）对重译结果同样生效：不通过则标记需重译
            let termGateOk = true;
            try {
              const rows = GlossaryRowSchema.partial().array().parse(storage.db.prepare("SELECT term, kind, target FROM glossary WHERE task_id = '' OR task_id=?").all(id));
              if (rows.length > 0) {
                const terms: TermEntry[] = rows.map((x) => ({ term: String(x.term ?? ''), translation: String(x.target ?? x.term ?? ''), kind: (x.kind === 'keep' || x.kind === 'fixed' ? x.kind : 'candidate') as TermEntry['kind'] }));
                const { checkTermGate } = await import('../../application/term/term-service.js');
                const gate = checkTermGate(b.text, rr.text ?? '', terms);
                if (!gate.ok) { retranslate = true; retranslateReason = 'term'; termGateOk = false; }
              }
            } catch {}
            try {
              const { structureChecks, semanticChecks } = await import('../../application/quality/qa-gate.js');
              const qaChecks = [...structureChecks(b.text, rr.text ?? ''), ...semanticChecks(b.text, rr.text ?? '')];
              if (qaChecks.some(c => !c.passed)) { retranslate = true; retranslateReason = retranslateReason === 'none' ? 'qa' : 'term+qa'; }
            } catch {}
            if (rr.ok) storage.db.prepare("UPDATE queue SET status='done' WHERE task_id=? AND idx=?").run(id, b.idx);
            else storage.db.prepare("UPDATE queue SET status='failed', failed_source=? WHERE task_id=? AND idx=?").run(nodeId, id, b.idx);
            try {
              const { appendLedger } = await import('../../infrastructure/storage/ledger.js');
              // 若翻译失败，保留原有译文不覆盖
              let targetToSave = rr.text;
              if (!rr.ok) {
                try { const old = LedgerRowSchema.partial().nullable().parse(storage.db.prepare('SELECT target FROM ledger WHERE task_id=? AND idx=?').get(id, b.idx)); if (old?.target) targetToSave = String(old.target); } catch {}
              }
              // 若此前存在历史版本，则本次为重译
              appendLedger(storage.db, { taskId: id, idx: b.idx, sourceHash: b.sourceHash, source: b.text, target: targetToSave, channel: 'free', nodeId, attempts: 1, ok: rr.ok, error: rr.ok ? (rr.error ?? '') : `${classifyTranslationFailure({ ok: rr.ok, text: rr.text ?? '', ...(rr.error ? { error: rr.error } : {}) }, undefined, b.text)}${rr.error ? ': ' + rr.error : ''}`, durationMs: Date.now()-t0, retranslate, retranslated: isRetranslation && rr.ok && (rr.text ?? "").trim().length > 0, retranslateReason });
               if (rr.ok && (rr.text ?? '').trim().length > 0) { try { storage.db.prepare('INSERT INTO entry_versions (task_id, idx, target, node_id, selected, created_at) VALUES (?,?,?,?,?,?)').run(id, b.idx, rr.text ?? '', nodeId, 0, Date.now()); } catch {} }
            // 重译自动采纳：若译文与上一版本完全相同，直接选中并跳过手动选择
            let __identicalAccepted = false;
            let autoNoTrans = false;
            if (rr.ok && isRetranslation && termGateOk && !autoNoTrans && (rr.text ?? "").trim().length > 0) {
              try {
                const prevVersions = EntryVersionRowSchema.partial().array().parse(storage.db.prepare('SELECT target FROM entry_versions WHERE task_id=? AND idx=?').all(id, b.idx));
                const isIdentical = prevVersions.some((v) => String(v.target ?? '') === (rr.text ?? ''));
                if (isIdentical) {
                  const newVer = EntryVersionRowSchema.partial().nullable().parse(storage.db.prepare('SELECT id FROM entry_versions WHERE task_id=? AND idx=? ORDER BY created_at DESC LIMIT 1').get(id, b.idx));
                  if (newVer) {
                    storage.db.prepare('UPDATE ledger SET target=?, retranslate=0, retranslated=1 WHERE task_id=? AND idx=?').run(rr.text ?? '', id, b.idx);
                    storage.db.prepare('UPDATE entry_versions SET selected=0 WHERE task_id=? AND idx=?').run(id, b.idx);
                    storage.db.prepare('UPDATE entry_versions SET selected=1 WHERE id=?').run(Number(newVer.id));
                    storage.db.prepare('DELETE FROM entry_versions WHERE task_id=? AND idx=? AND id<>?').run(id, b.idx, Number(newVer.id));
                  }
                  __identicalAccepted = true;
                }
              } catch {}
            }
            // 重译自动采纳：重译完成后若质量门禁通过，自动选中新版本（直接采纳）（仅在未直接采纳相同译文时）
            if (rr.ok && isRetranslation && !__identicalAccepted && (rr.text ?? "").trim().length > 0) {
              try {
                const { structureChecks, semanticChecks } = await import('../../application/quality/qa-gate.js');
                const checks = [...structureChecks(b.text, rr.text ?? ''), ...semanticChecks(b.text, rr.text ?? '')];
                if (checks.every(c => c.passed) && termGateOk && !autoNoTrans) {
                  // 自动采纳：将新版本设为 selected，删除旧版本，更新 ledger
                  const newVer = EntryVersionRowSchema.partial().nullable().parse(storage.db.prepare('SELECT id FROM entry_versions WHERE task_id=? AND idx=? ORDER BY created_at DESC LIMIT 1').get(id, b.idx));
                  if (newVer) {
                    storage.db.prepare('UPDATE ledger SET target=?, retranslate=0, retranslated=1 WHERE task_id=? AND idx=?').run(rr.text ?? '', id, b.idx);
                    storage.db.prepare('UPDATE entry_versions SET selected=0 WHERE task_id=? AND idx=?').run(id, b.idx);
                    storage.db.prepare('UPDATE entry_versions SET selected=1 WHERE id=?').run(Number(newVer.id));
                    storage.db.prepare('DELETE FROM entry_versions WHERE task_id=? AND idx=? AND id<>?').run(id, b.idx, Number(newVer.id));
                  }
                }
              } catch {}
            }
            // 保留原文词条：重译前后版本都不含保留词 -> 自动标记无需翻译
            try {
              if (rr.ok && isRetranslation && !termGateOk) {
                const grow = GlossaryRowSchema.partial().array().parse(storage.db.prepare("SELECT term, kind FROM glossary WHERE (task_id = '' OR task_id=?) AND kind='keep'").all(id));
                const keepHit = grow.filter((g) => String(b.text).includes(String(g.term ?? '')));
                if (keepHit.length) {
                  const prevTargets = EntryVersionRowSchema.partial().array().parse(storage.db.prepare('SELECT target FROM entry_versions WHERE task_id=? AND idx=?').all(id, b.idx)).filter((v) => String(v.target ?? '') !== String(rr.text ?? '')).map((v) => String(v.target ?? ''));
                  const newText = String(rr.text ?? '');
                  const anyVersionHasKeep = keepHit.some((g) => prevTargets.some((t: string) => t.includes(String(g.term ?? ''))) || newText.includes(String(g.term ?? '')));
                  autoNoTrans = keepHit.length > 0 && !anyVersionHasKeep;
                  if (!anyVersionHasKeep) {
                    storage.db.prepare("UPDATE ledger SET target=source, channel='no-translation', ok=1, retranslate=0, retranslated=0 WHERE task_id=? AND idx=?").run(id, b.idx);
                    try { storage.db.prepare('DELETE FROM queue WHERE task_id=? AND idx=?').run(id, b.idx); } catch {}
                    try { storage.db.prepare('DELETE FROM entry_versions WHERE task_id=? AND idx=?').run(id, b.idx); } catch {}
                  }
                }
              }
            } catch {}
            } catch {}
          }
          try { const done = (rowCount((storage.db.prepare("SELECT COUNT(*) c FROM ledger WHERE task_id=? AND ok=1 AND target IS NOT NULL AND target != ''").get(id) as { c?: unknown } | undefined)?.c)); const total = (rowCount((storage.db.prepare('SELECT COUNT(DISTINCT idx) c FROM ledger WHERE task_id=?').get(id) as { c?: unknown } | undefined)?.c)); broadcast({ type: 'task-progress', id, done, total }); } catch {}
        };

        // 条目进入队列按优先级选一个翻译节点（单次选定写入批次）；全局条数 = 同时在飞批次数上限（默认5，全局公用）
        const globalConcurrency = getEntryConcurrency();
        // 代理备选可用数低于全局条数时以备选为上限并提示
        const activeProxies = proxyPool?.enabled ? proxyPool.activeCount() : Infinity;
        if (proxyPool?.enabled && activeProxies < globalConcurrency) {
          log.warn({ taskId: id, totalSlots: globalConcurrency, activeProxies }, 'active proxies below requested concurrency, capped');
          broadcast({ type: 'concurrency-capped', id, totalSlots: globalConcurrency, activeProxies });
        }
        const effectiveConcurrency = Math.max(1, Math.min(globalConcurrency, proxyPool?.enabled ? activeProxies : globalConcurrency));
        runStats.set(id, { inFlight: 0, cap: effectiveConcurrency, totalSlots: globalConcurrency, byNode: {} });
        let inFlightBatches = 0;
        const claimBatch = () => {
          const rows = QueueRowSchema.partial().array().parse(storage.db.prepare("SELECT idx, source_hash, preferred_node, avoid_node FROM queue WHERE task_id=? AND status='pending' ORDER BY priority DESC, idx").all(id));
          if (rows.length === 0) return [];
          const firstRow = rows[0];
          if (!firstRow) return [];
          const firstEntry = byIdx.get(firstRow.idx ?? 0) ?? { source: '' };
          const firstItem = { idx: firstRow.idx ?? 0, kind: 'plain' as const, text: firstEntry.source ?? '' };
          // 重译避开上次节点：与 processOne 旧逻辑一致（有历史版本避开最新版本节点，否则 ledger 重译标记避开上次节点）
          let avoidNodeId: string | null = firstRow.avoid_node ?? null;
          if (!avoidNodeId) {
            try {
              const hasVer = storage.db.prepare('SELECT 1 FROM entry_versions WHERE task_id=? AND idx=? LIMIT 1').get(id, firstRow.idx ?? 0);
              if (hasVer) {
                const vr = EntryVersionRowSchema.partial().nullable().parse(storage.db.prepare('SELECT node_id FROM entry_versions WHERE task_id=? AND idx=? ORDER BY created_at DESC LIMIT 1').get(id, firstRow.idx ?? 0));
                avoidNodeId = vr?.node_id ?? null;
              } else {
                const lr = LedgerRowSchema.partial().nullable().parse(storage.db.prepare('SELECT node_id, retranslate FROM ledger WHERE task_id=? AND idx=?').get(id, firstRow.idx ?? 0));
                if (lr?.retranslate) avoidNodeId = lr?.node_id ?? null;
              }
            } catch {}
          }
          // 先选代理节点：本批共用这一个代理，之后再按优先级选翻译节点；失败只换翻译节点
          const pickedProxy = proxyPool?.enabled ? proxyPool.pick() : undefined;
          const batchProxyArg = pickedProxy ? { host: pickedProxy.host, port: pickedProxy.port, protocol: pickedProxy.protocol } : null;
          const batchUsedProxy = pickedProxy ? `${pickedProxy.protocol ?? 'http'}://${pickedProxy.host}:${pickedProxy.port}` : null;
          let nodeId = firstRow.preferred_node || '';
          if (!nodeId) {
            const picked = sched.pickNode(firstItem, new Set<string>(), avoidNodeId ?? undefined);
            if (!picked) return [];
            nodeId = picked.id;
          }
          const node = schedNodes.find(n => n.id === nodeId);
          const maxChars = node?.maxChars ?? 5000;
          const target = Math.floor(maxChars * TARGET_RATIO);
          const batch: { idx: number; sourceHash: string; preferredNode: string | null; avoidNode?: string | null; text: string; proxyArg?: { host: string; port: number; protocol: 'http' | 'socks5' } | null; usedProxy?: string | null }[] = [];
          let chars = 0;
          for (const r of rows) {
            const e = byIdx.get(r.idx ?? 0) ?? { source: '' };
            const text = e.source ?? '';
            if (batch.length > 0 && chars + text.length > target) break;
            storage.db.prepare("UPDATE queue SET status='claimed' WHERE task_id=? AND idx=?").run(id, r.idx ?? 0);
            batch.push({ idx: r.idx ?? 0, sourceHash: r.source_hash ?? '', preferredNode: r.preferred_node ?? nodeId, avoidNode: r.avoid_node ?? null, text, proxyArg: batchProxyArg, usedProxy: batchUsedProxy });
            chars += text.length;
            if (chars >= target) break;
            if (batch.length >= 20) break;
          }
          inFlightBatches++;
          { const st = runStats.get(id); if (st) { st.inFlight++; st.byNode[nodeId] = (st.byNode[nodeId] ?? 0) + 1; } }
          return batch;
        };

        const workers = Array.from({ length: effectiveConcurrency }, async () => {
          while (true) {
            const stopReq = taskStopFlags.get(id);
            if (stopReq) { log.info({ taskId: id, stop: stopReq }, 'run worker stopping at batch boundary'); break; }
            const batch = claimBatch();
            if (batch.length === 0) {
              if (inFlightBatches > 0) { await new Promise((r) => setTimeout(r, 50)); continue; }
              break;
            }
            const nid = String(batchFirst(batch).preferredNode ?? '');
            try { await processOne(batch); }
            catch (e) { log.error({ taskId: id, error: String(e) }, 'batch failed'); }
            finally {
              inFlightBatches = Math.max(0, inFlightBatches - 1);
              const st = runStats.get(id); if (st) { st.inFlight = Math.max(0, st.inFlight - 1); st.byNode[nid] = Math.max(0, (st.byNode[nid] ?? 1) - 1); }
            }
          }
        });
        await Promise.all(workers);
        runStats.delete(id);
        const stopFlagC = taskStopFlags.get(id);
        if (stopFlagC) {
          try { storage.db.prepare("UPDATE queue SET status='pending' WHERE task_id=? AND status='claimed'").run(id); } catch {}
          log.info({ taskId: id, stop: stopFlagC }, 'task run stopped before completion; remaining entries stay pending for resume');
        } else {
        // 完成后生成最终输出文件
        try {
          const rows = LedgerRowSchema.partial().array().parse(storage.db.prepare('SELECT idx, source, target, ok FROM ledger WHERE task_id=? ORDER BY idx').all(id));
          const fsPromises = await import('node:fs/promises');
          await fsPromises.mkdir('data/output', { recursive: true });
          await fsPromises.writeFile(`data/output/${id}.json`, JSON.stringify(buildExportMap(rows), null, 2));
          try {
            const stat = await fsPromises.stat(`data/output/${id}.json`);
            const retentionDays = getRetentionDays(storage, 'artifactRetentionDays', 7);
            const now = Date.now();
            const taskRow = TaskRowSchema.partial().nullable().parse(storage.db.prepare('SELECT name, display_name FROM tasks WHERE id=?').get(id));
            storage.db.prepare('INSERT OR REPLACE INTO artifacts (id, task_id, task_name, file_name, file_path, kind, target_lang, size_bytes, source_file_name, created_at, expires_at, deleted_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)')
              .run(`artifact-${id}`, id, String(taskRow?.name ?? taskRow?.display_name ?? id), `${id}.json`, `data/output/${id}.json`, 'final', 'zh', stat.size, `${id}.json`, now, now + retentionDays * 86400000, null);
          } catch {}
        } catch {}
        // 完成后清理进程临时文件
        try {
          const { cleanupTaskFiles } = await import('../../application/task/cleanup.js');
          await cleanupTaskFiles(id, true); // 保留导出文件，仅清理 pending entries 临时文件
        } catch {}
        const failedCnt = (rowCount((storage.db.prepare("SELECT COUNT(*) c FROM queue WHERE task_id=? AND status='failed'").get(id) as { c?: unknown } | undefined)?.c));
        if (failedCnt > 0) {
          storage.db.prepare('UPDATE tasks SET status=?, updated_at=? WHERE id=?').run('failed', Date.now(), id);
          broadcast({ type: 'task-failed', id, error: `${failedCnt} entries failed` });
        } else {
          storage.db.prepare('UPDATE tasks SET status=?, updated_at=? WHERE id=?').run('done', Date.now(), id);
          broadcast({ type: 'task-done', id });
        }
        }
      } catch (e) {
        storage.db.prepare('UPDATE tasks SET status=?, updated_at=? WHERE id=?').run('failed', Date.now(), id);
        broadcast({ type: 'task-failed', id, error: errMsg(e) });
      } finally {
        runningTasks.delete(id);
      }
    })();
    return { ok: true, id };

  };

  return { runTask };
};
