
/**
 * 守护进程 HTTP/WebSocket 路由注册：任务、节点、术语、审计、日志、调试、鉴权、代理相关路由。
 */

import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import type { WebSocket } from '@fastify/websocket';
import { childLogger } from '../../../infrastructure/logging/logger.js';
const log = childLogger('daemon');
import { mkdir as mkdirAsync, writeFile as writeFileAsync } from 'node:fs/promises';
import { join, resolve, sep, isAbsolute } from 'node:path';
import type { CandidateTerm } from '../../../application/term/candidate-extractor.js';
import type { NormalizedCandidate } from '../../../application/term/term-normalizer.js';
import type { IncrementalEntry } from '../../../application/incremental/matcher.js';
import { classifyEntryText } from '../../../domain/text/rules.js';
import { createHash } from 'node:crypto';
import { registerNodesRoutes } from './nodes-routes.js';
import { registerLedgerRoutes } from './ledger-routes.js';
import { registerGlossaryRoutes } from './glossary-routes.js';
import { registerOpsRoutes } from './ops-routes.js';
import type { Storage } from '../../../infrastructure/storage/storage.js';
import { markImportingTasksFailed, taskExists as repoTaskExists } from '../../../infrastructure/storage/repositories/tasks.js';
import { getSetting as repoGetSetting } from '../../../infrastructure/storage/repositories/settings.js';
import { upsertCheckpoint, getCheckpointData } from '../../../infrastructure/storage/repositories/checkpoint.js';
import { CheckpointPayloadSchema, type CheckpointPayload } from '../../../infrastructure/storage/checkpoint.js';
import { registerProxyRoutes } from './proxy-routes.js';
import { createTaskRuntime } from '../../../runtime/daemon/task-runtime.js';
import { createTaskImportService } from '../../../application/task/task-import-service.js';
import { createRunTranslationService } from '../../../application/translation/run-translation.js';
import { registerTasksRoutes } from './tasks-routes.js';
import { registerTaskImportRoutes } from './task-import-routes.js';
import { sanitizeName as sanitizeNameFn, safeOutputPath as safeOutputPathFn, errMsg as errMsgFn, rowCount as rowCountFn, getSetting as getSettingFn, setSetting as setSettingFn, getRetentionDays as getRetentionDaysFn } from '../http-helpers.js';
import { logSwallowed } from '../../../infrastructure/logging/logger.js';

type Row = Record<string, unknown>;
type SqlVal = string | number | bigint | null | Uint8Array;
type NormalizedCandidateLike = { term: string; count: number; kind: string; normalizedKey: string };
type GlobalTermRow = { term?: unknown; kind?: unknown; target?: unknown; normalized_key?: unknown };
type ImportBody = { entries?: unknown; baseTaskId?: unknown; base_task_id?: unknown; skipTermAnalysis?: unknown; fileName?: unknown; sourceFileName?: unknown; filename?: unknown; source_file_name?: unknown; name?: unknown; taskName?: unknown; id?: unknown; profile?: unknown };
type IncrementalOldRow = { source_hash?: unknown; target?: unknown; state?: unknown; state_reason?: unknown; node_id?: unknown; attempts?: unknown; duration_ms?: unknown; idx?: unknown };
type VersionCopyRow = { target?: unknown; node_id?: unknown; selected?: unknown; created_at?: unknown };
type DbNodeRow = { id: unknown; enabled?: unknown; priority?: unknown; max_chars?: unknown; batch?: unknown; adult?: unknown; failure_count?: unknown; max_concurrent?: unknown };
type QueueRow = { idx: number; source_hash: string; preferred_node?: string | null; avoid_node?: string | null };
type GlossaryGateRow = { term?: unknown; kind?: unknown; target?: unknown };
type GlossaryUpsertBody = { kind?: unknown; target?: unknown; taskId?: unknown; task_id?: unknown; source?: unknown; retranslate?: unknown; count?: unknown };
type RetranslateAffectedRow = { task_id: unknown; idx: unknown; source?: unknown; target?: unknown; origin?: unknown };
type GlossaryListRow = { term: string; kind?: unknown; target?: unknown; task_id?: unknown; count?: number; [k: string]: unknown };

export interface RouteContext {
  broadcast: (msg: unknown) => void;
  /** 当前正在异步导入的任务 id 集合（POST /tasks 快速返回后后台仍在导入）。 */
  importingTasks: Set<string>;
  /** 等待某任务的异步导入结束；未在导入时立即解析（测试/优雅关闭用）。 */
  whenImportSettled: (id: string) => Promise<void>;
}

/**
 * 注册所有业务路由。
 * @param app Fastify 实例。
 * @param storage 存储层实例。
 * @returns 路由上下文（含 broadcast）。
 */
export function registerRoutes(app: FastifyInstance, storage: Storage): RouteContext {
  const runtime = createTaskRuntime();
  const wsClients = runtime.wsClients;
  const broadcast = runtime.broadcast;
  const runningTasks = runtime.runningTasks;
  const taskStopFlags = runtime.taskStopFlags;
  const runStats = runtime.runStats;
  const importingTasks = runtime.importingTasks;
  const importWaiters = runtime.importWaiters;
  const whenImportSettled = runtime.whenImportSettled;
  const settleImport = runtime.settleImport;

  const getSetting = (key: string): string | null => getSettingFn(storage, key);
  const setSetting = (key: string, value: string) => setSettingFn(storage, key, value);
  const getRetentionDays = (_storage: Storage, key: string, def: number) => getRetentionDaysFn(storage, key, def);
  const sanitizeName = sanitizeNameFn;
  const safeOutputPath = safeOutputPathFn;
  const errMsg = errMsgFn;
  const rowCount = rowCountFn;

  const getEntryConcurrency = (): number => {
    try {
      const v = Math.floor(Number(repoGetSetting(storage.db, 'entryConcurrency')));
      return Number.isFinite(v) && v >= 1 ? Math.min(200, v) : 5;
    } catch { return 5; }
  };
  const yieldToLoop = () => new Promise<void>((resolve) => setImmediate(resolve));
  const importDb: Storage['db'] = storage.db;
  const runInTransaction = <T,>(fn: () => T): T => {
    importDb.exec('BEGIN');
    try {
      const r = fn();
      importDb.exec('COMMIT');
      return r;
    } catch (e) {
      try { importDb.exec('ROLLBACK'); } catch (e) { logSwallowed('routes.ts', e); }
      throw e;
    }
  };
  try { markImportingTasksFailed(storage.db, Date.now()); } catch (e) { logSwallowed('routes.ts', e); }

  const { proxyPool, applyProxySettingsSnapshot } = registerProxyRoutes({ app, storage });
  registerNodesRoutes({ app, storage, sanitizeName });
  registerGlossaryRoutes({ app, storage, broadcast, runInTransaction, yieldToLoop });
  registerLedgerRoutes({ app, storage, broadcast });
  registerOpsRoutes({ app, storage, sanitizeName, safeOutputPath, setSetting, getRetentionDays, getEntryConcurrency });


  app.get('/ws', { websocket: true, schema: { tags: ['认证与系统'], summary: 'WebSocket 实时推送', description: '认证开启时先 POST /auth/ws-ticket 取一次性票据，再以 ?ticket= 握手；连接建立后立即收到 {type:\'hello\'}。' } }, (socket: WebSocket) => {
    try {
      wsClients.add(socket);
      socket.send(JSON.stringify({ type: 'hello' }));
      socket.on('close', () => wsClients.delete(socket));
      socket.on('error', (e: Error) => { try { log.error({ scope: 'ws' }, `error: ${errMsg(e)}`); } catch (e) { logSwallowed('routes.ts', e); } });
    } catch (e) {
      try { log.error({ scope: 'ws' }, `handler error: ${errMsg(e)}`); } catch (e) { logSwallowed('routes.ts', e); }
    }
  });

  const cancelledImports = new Set<string>();
  const IMPORT_BATCH = 500;

  // 崩溃恢复：进程重启时 importingTasks 必为空，DB 中残留的 importing 均为上次未完成的导入
  try { markImportingTasksFailed(storage.db, Date.now()); } catch (e) { logSwallowed('routes.ts', e); }
  const setImportCheckpoint = (id: string, stage: string, data: unknown) => {
    try {
      upsertCheckpoint(storage.db, id, stage, JSON.stringify(data), Date.now());
    } catch (e) { logSwallowed('routes.ts', e); }
  };
  const broadcastImportProgress = (id: string, stage: string, done: number, total: number) => {
    setImportCheckpoint(id, 'importing', { stage, done, total });
    broadcast({ type: 'task-import-progress', id, stage, done, total });
  };
  type RawEntry = { idx?: unknown; source?: unknown; sourceHash?: unknown; target?: unknown };
  const hashOfEntry = (e: RawEntry): string =>
    (typeof e?.sourceHash === 'string' && e.sourceHash) ? e.sourceHash : (typeof e?.source === 'string' && e.source ? createHash('sha256').update(e.source).digest('hex') : String(typeof e?.idx === 'number' ? e.idx : 0));
  const taskExists = (id: string): boolean => {
    try { return repoTaskExists(storage.db, id); } catch { return true; }
  };
  const IMPORT_ABORTED = Symbol('import-aborted');
  const throwIfImportAborted = (id: string) => {
    if (cancelledImports.has(id) || !taskExists(id)) throw IMPORT_ABORTED;
  };
  /**
   * 术语分析状态（/run 门禁与前端确认提示共用）：
   * - 新导入任务以 checkpoint data 为准：stage='done' 且无 termsError → 完成（termSkipped 视为完成，表示主动跳过/无未翻译文本）；
   * - 存量任务（无 done checkpoint）：任务已 done 或 glossary 已有该任务术语 → 视为分析已跑过（完成），由开始翻译前的确认提示兜底人工核对；
   * - 其余（分析失败 termsError、无任何术语、尚在导入）→ 未完成。
   */
  const getTermAnalysisState = (id: string): { complete: boolean; skipped: boolean; terms: number; error: string | null } => {
    let data: CheckpointPayload | null = null;
    try {
      const r = getCheckpointData(storage.db, id);
      if (r?.data != null) { try { const parsed = CheckpointPayloadSchema.safeParse(JSON.parse(String(r.data))); if (parsed.success) data = parsed.data; } catch (e) { logSwallowed('routes.ts', e); } }
    } catch (e) { logSwallowed('routes.ts', e); }
    if (data?.stage === 'done') {
      if (data.termsError) return { complete: false, skipped: false, terms: Number(data.terms ?? 0) || 0, error: String(data.termsError) };
      return { complete: true, skipped: !!data.termSkipped, terms: Number(data.terms ?? 0) || 0, error: null };
    }
    return { complete: false, skipped: false, terms: 0, error: data?.termsError ? String(data.termsError) : null };
  };
  registerTasksRoutes({ app, storage, broadcast, log, sanitizeName, errMsg, rowCount, runStats, taskStopFlags, runningTasks, importingTasks, cancelledImports, getTermAnalysisState, getRetentionDays });
  /**
   * 术语提取管线（导入与「重新术语分析」端点共用）：分片收集频次跨片归并 → 全量阈值过滤/聚类 →
   * 规模化上限 → 复用已有译文/按预算并发抓取译文 → 批量入库 + 全局术语派生。
   * shouldAbort 为真时抛 IMPORT_ABORTED（仅导入路径传入，删除任务等中止信号必须穿透）。
   */
  const taskImportService = createTaskImportService({
    storage, importDb, runInTransaction, yieldToLoop, broadcast, log, cancelledImports, IMPORT_BATCH,
    setImportCheckpoint, broadcastImportProgress, hashOfEntry, taskExists, IMPORT_ABORTED, throwIfImportAborted,
    classifyEntryText, errMsg, rowCount, settleImport,
  });
  const runTermExtraction = taskImportService.runTermExtraction;
  const runTaskImport = taskImportService.runTaskImport;

  const runTranslationService = createRunTranslationService({
    storage, runningTasks, importingTasks, taskStopFlags, runStats, broadcast, log, errMsg, rowCount,
    proxyPool, applyProxySettingsSnapshot, getEntryConcurrency, getTermAnalysisState, sanitizeName, getRetentionDays,
  });

  registerTaskImportRoutes({ app, storage, broadcast, log, sanitizeName, errMsg, importingTasks, runningTasks, runTaskImport, runTermExtraction, runTranslationService, broadcastImportProgress, setImportCheckpoint });

  return { broadcast, importingTasks, whenImportSettled };
}
