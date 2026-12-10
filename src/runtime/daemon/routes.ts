
/**
 * 守护进程 HTTP/WebSocket 路由注册：任务、节点、术语、审计、日志、调试、鉴权、代理相关路由。
 */

import type { FastifyInstance } from 'fastify';
import { childLogger } from '../../infrastructure/logging/logger.js';
const log = childLogger('daemon');
import { readFileSync, writeFileSync, existsSync, mkdirSync, appendFileSync, statSync } from 'node:fs';
import { mkdir as mkdirAsync, writeFile as writeFileAsync } from 'node:fs/promises';
import { join, resolve, sep, isAbsolute } from 'node:path';
import { classifyTranslationFailure, isProxyRetryable, isProviderSwitch } from '../../application/translation/failure-classifier.js';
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
import { isNoTranslationText } from '../../domain/text/special.js';
import { createHash } from 'node:crypto';
import { registerNodesRoutes } from './nodes-routes.js';
import { registerLedgerRoutes } from './ledger-routes.js';
import { registerOpsRoutes } from './ops-routes.js';
import type { Storage } from '../../infrastructure/storage/storage.js';
import { registerProxyRoutes } from './proxy-routes.js';

export interface RouteContext {
  broadcast: (msg: any) => void;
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
  const wsClients = new Set<any>();
  const broadcast = (msg: any) => {
    const data = JSON.stringify(msg);
    for (const s of wsClients) { try { s.send(data); } catch {} }
  };
  const getSetting = (key: string): string | null => {
    try { const r = storage.db.prepare('SELECT value FROM app_settings WHERE key=?').get(key) as any; if (r?.value != null) return String(r.value); } catch {}
    try { const r = storage.db.prepare("SELECT value FROM proxy_settings WHERE key=?").get(key) as any; if (r?.value != null) return String(r.value); } catch {}
    return null;
  };
  const setSetting = (key: string, value: string) => {
    storage.db.prepare('INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES (?,?,?)').run(key, value, Date.now());
  };
  const getRetentionDays = (storage: Storage, key: string, def: number) => {
    const v = getSetting(key);
    const n = v != null ? Number(v) : NaN;
    return Number.isFinite(n) && n > 0 ? n : def;
  };

  const sanitizeName = (value: any): string => String(value ?? '').replace(/[\\/\x00-\x1f\x7f]/g, '').trim();
  const safeOutputPath = (input: any): string | null => {
    const base = resolve(process.cwd(), 'data/output');
    if (input == null) return null;
    let s = String(input);
    s = s.replace(/^\.?[\\/]/, '');
    if (/^data[\\/]output[\\/]/i.test(s)) s = s.replace(/^data[\\/]output[\\/]/i, '');
    const r = isAbsolute(s) ? resolve(s) : resolve(base, s);
    if (r === base) return r;
    if (r.startsWith(base + sep)) return r;
    return null;
  };

  const { proxyPool, applyProxySettingsSnapshot } = registerProxyRoutes({ app, storage });

  app.get('/ws', { websocket: true }, (socket: any, req: any) => {
    try {
      wsClients.add(socket);
      socket.send(JSON.stringify({ type: 'hello' }));
      socket.on('close', () => wsClients.delete(socket));
      socket.on('error', (e: any) => { try { appendFileSync(join(process.cwd(), 'data', 'daemon.log'), `[${new Date().toISOString()}] [ws] error: ${e?.message ?? e}\\n`); } catch {} });
    } catch (e: any) {
      try { appendFileSync(join(process.cwd(), 'data', 'daemon.log'), `[${new Date().toISOString()}] [ws] handler error: ${e?.message ?? e}\\n`); } catch {}
    }
  });

  app.get('/tasks', async (req: any) => {
    const excludePendingDelete = req.query?.excludePendingDelete === 'true' || req.query?.excludePendingDelete === '1';
    const status = req.query?.status;
    let sql = 'SELECT * FROM tasks';
    const params: any[] = [];
    const conds: string[] = [];
    if (excludePendingDelete) conds.push("status <> 'pending_delete'");
    if (status) { conds.push('status = ?'); params.push(status); }
    if (conds.length) sql += ' WHERE ' + conds.join(' AND ');
    const tasks = storage.db.prepare(sql).all(...params) as any[];
    return tasks.map((t: any) => {
      const total = (storage.db.prepare('SELECT COUNT(*) AS c FROM ledger WHERE task_id=?').get(t.id) as any)?.c ?? 0;
      const done = (storage.db.prepare("SELECT COUNT(*) AS c FROM ledger WHERE task_id=? AND ok=1 AND target IS NOT NULL AND target != ''").get(t.id) as any)?.c ?? 0;
      const noTranslation = (storage.db.prepare("SELECT COUNT(*) AS c FROM ledger WHERE task_id=? AND channel='no-translation'").get(t.id) as any)?.c ?? 0;
      const retranslateTotal = (storage.db.prepare('SELECT COUNT(*) AS c FROM ledger WHERE task_id=? AND (retranslate=1 OR retranslated=1)').get(t.id) as any)?.c ?? 0;
      const retranslateDone = (storage.db.prepare('SELECT COUNT(*) AS c FROM ledger WHERE task_id=? AND retranslated=1').get(t.id) as any)?.c ?? 0;
      const st = runStats.get(t.id);
      return { ...t, progress: total ? `${done}/${total}` : '0/0', noTranslation, retranslateTotal, retranslateDone, ...(st ? { inFlight: st.inFlight, cap: st.cap, totalSlots: st.totalSlots, activeNodes: Object.keys(st.byNode).filter((k) => (st.byNode[k] ?? 0) > 0), nodeCounts: { ...st.byNode } } : {}) };
    });
  });

  // 导出格式：{原文: 译文} 映射对象（按 idx 顺序构建，同原文后写覆盖先写；无原文的行跳过）
  const buildExportMap = (rows: any[]): Record<string, string> => {
    const map: Record<string, string> = {};
    for (const r of rows) {
      if (!r.source || !r.target || !r.ok) continue;
      map[String(r.source)] = r.target;
    }
    return map;
  };

  app.get('/tasks/:id/export', async (req: any, reply: any) => {
    const id = sanitizeName(req.params?.id);
    const rows = storage.db.prepare('SELECT idx, source, source_hash, target, ok, channel FROM ledger WHERE task_id=? ORDER BY idx').all(id) as any[];
    // 版本选择：若有 selected 版本则用其 target，否则用最新版本，否则用 ledger target
    const resolveTarget = (idx: number, fallback: string) => {
      try {
        const sel = storage.db.prepare('SELECT target FROM entry_versions WHERE task_id=? AND idx=? AND selected=1 ORDER BY created_at DESC LIMIT 1').get(id, idx) as any;
        if (sel?.target) return sel.target;
        const latest = storage.db.prepare('SELECT target FROM entry_versions WHERE task_id=? AND idx=? ORDER BY created_at DESC LIMIT 1').get(id, idx) as any;
        if (latest?.target) return latest.target;
      } catch {}
      return fallback;
    };
    const exported = buildExportMap(rows.filter((r: any) => r.target && r.ok).map((r: any) => ({ ...r, target: resolveTarget(r.idx, r.target) })));
    try {
      mkdirSync('data/output', { recursive: true });
      writeFileSync(`data/output/${id}.json`, JSON.stringify(exported, null, 2));
      // 登记产物记录（与删除路径共用同一 artifact-${id}/${id}.json，重复下载直接覆盖更新）
      try {
        const stat = statSync(`data/output/${id}.json`);
        const retentionDays = getRetentionDays(storage, 'artifactRetentionDays', 7);
        const now = Date.now();
        const taskRow = storage.db.prepare('SELECT name, display_name FROM tasks WHERE id=?').get(id) as any;
        storage.db.prepare('INSERT OR REPLACE INTO artifacts (id, task_id, task_name, file_name, file_path, kind, target_lang, size_bytes, source_file_name, created_at, expires_at, deleted_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)')
          .run(`artifact-${id}`, id, taskRow?.name ?? taskRow?.display_name ?? id, `${id}.json`, `data/output/${id}.json`, 'final', 'zh', stat.size, `${id}.json`, now, now + retentionDays * 86400000, null);
      } catch {}
    } catch {}
    try {
      reply.header('Content-Type', 'application/json');
      reply.header('Content-Disposition', `attachment; filename="${id}.json"`);
    } catch {}
    return exported;
  });

  app.get('/tasks/:id/progress', async (req: any) => {
    const id = sanitizeName(req.params?.id);
    let stage = 'none', data: any = null;
    try { const r = storage.db.prepare('SELECT stage, data FROM checkpoint WHERE task_id=?').get(id) as any; if (r) { stage = r.stage; try { data = JSON.parse(r.data); } catch {} } } catch {}
    let done = 0, total = 0;
    try { done = (storage.db.prepare("SELECT COUNT(*) c FROM ledger WHERE task_id=? AND ok=1 AND target IS NOT NULL AND target <> ''").get(id) as any)?.c ?? 0; } catch {}
    try { total = (storage.db.prepare('SELECT COUNT(*) c FROM queue WHERE task_id=?').get(id) as any)?.c ?? 0; if (!total) total = (storage.db.prepare('SELECT COUNT(*) c FROM ledger WHERE task_id=?').get(id) as any)?.c ?? 0; } catch {}
    // total = ledger entries count (entries not stored in JSON file)
    try {
      const c = (storage.db.prepare('SELECT COUNT(DISTINCT idx) c FROM ledger WHERE task_id=?').get(id) as any)?.c ?? 0;
      if (c > 0) total = c;
    } catch {}
    let noTranslation = 0;
    try { noTranslation = (storage.db.prepare("SELECT COUNT(*) c FROM ledger WHERE task_id=? AND channel='no-translation'").get(id) as any)?.c ?? 0; } catch {}
    const st = runStats.get(id);
    return { stage, data, done, total, noTranslation, terms: getTermAnalysisState(id), ...(st ? { runStats: st } : {}) };
  });

  app.post('/tasks/:id/retry-failed', async (req: any) => {
    const id = sanitizeName(req.params?.id);
    const cur = storage.db.prepare('SELECT status FROM tasks WHERE id=?').get(id) as any;
    if (!cur) return { ok: false, error: 'not found' };
    if (runningTasks.has(id) || importingTasks.has(id)) return { ok: false, error: importingTasks.has(id) ? 'importing' : 'already running' };
    // 重置失败队列条目为 pending，并删除其失败台账，以便重新翻译
    storage.db.prepare("UPDATE queue SET status='pending', failed_source=NULL WHERE task_id=? AND status='failed'").run(id);
    const failedIdx = storage.db.prepare("SELECT idx FROM queue WHERE task_id=? AND status='pending'").all(id) as any[];
    for (const r of failedIdx) {
      try {
        const lr = storage.db.prepare('SELECT target, node_id FROM ledger WHERE task_id=? AND idx=?').get(id, r.idx) as any;
        if (lr?.target) storage.db.prepare('INSERT INTO entry_versions (task_id, idx, target, node_id, selected, created_at) VALUES (?,?,?,?,?,?)').run(id, r.idx, lr.target, lr.node_id ?? null, 0, Date.now());
      } catch {}
      try { storage.db.prepare('UPDATE ledger SET target=NULL, retranslate=0, retranslated=0 WHERE task_id=? AND idx=?').run(id, r.idx); } catch {}
    }
    storage.db.prepare('UPDATE tasks SET status=?, updated_at=? WHERE id=?').run('pending', Date.now(), id);
    broadcast({ type: 'task-retry', id });
    return { ok: true };
  });

  app.post('/tasks/:id/retranslate-marked', async (req: any) => {
    const id = sanitizeName(req.params?.id);
    const cur = storage.db.prepare('SELECT status FROM tasks WHERE id=?').get(id) as any;
    if (!cur) return { ok: false, error: 'not found' };
    if (runningTasks.has(id) || importingTasks.has(id)) return { ok: false, error: importingTasks.has(id) ? 'importing' : 'already running' };
    const rows = storage.db.prepare("SELECT idx, source_hash, target, node_id FROM ledger WHERE task_id=? AND retranslate=1").all(id) as any[];
    const idxs = rows.map((r: any) => r.idx);
    if (idxs.length === 0) return { ok: true, count: 0, message: 'no marked entries' };
    for (const r of rows) {
      // 旧译文已在上一轮运行中保存为版本，此处不再重复保存，避免冗余版本
      // 保留 source 字段，仅重置 target，避免原文丢失
      // 复用/导入已译词条从未入队，先补 queue 行（否则 UPDATE 影响0行、/run 无 pending 可领直接停止）
      try { storage.db.prepare("INSERT OR IGNORE INTO queue (task_id, idx, source_hash, status, preferred_node, priority, avoid_node) VALUES (?, ?, ?, 'pending', NULL, 0, ?)").run(id, r.idx, r.source_hash ?? '', r.node_id ?? null); } catch {}
       storage.db.prepare("UPDATE queue SET status='pending', failed_source=NULL, avoid_node=? WHERE task_id=? AND idx=?").run(r.node_id ?? null, id, r.idx);
      // 保留原译文，仅重置重译标记；新译文成功后由 run loop 覆盖
      try { storage.db.prepare('UPDATE ledger SET retranslate=1, retranslated=0 WHERE task_id=? AND idx=?').run(id, r.idx); } catch {}
    }
    storage.db.prepare('UPDATE tasks SET status=?, updated_at=? WHERE id=?').run('pending', Date.now(), id);
    broadcast({ type: 'task-retranslate', id, count: idxs.length });
    return { ok: true, count: idxs.length };
  });

  // 版本管理：列出任务各词条的翻译版本（前后对比）
  app.get('/tasks/:id/versions', async (req: any) => {
    const id = sanitizeName(req.params?.id);
    const managed = req.query?.managed === '1' || req.query?.managed === 'true';
    const ledgerRows = storage.db.prepare('SELECT idx, source, target, node_id, retranslate, retranslated FROM ledger WHERE task_id=? ORDER BY idx').all(id) as any[];
    const versions = storage.db.prepare('SELECT id, idx, target, node_id, selected, created_at FROM entry_versions WHERE task_id=? ORDER BY idx, created_at').all(id) as any[];
    const byIdx = new Map<number, any[]>();
    for (const v of versions) {
      if (!byIdx.has(v.idx)) byIdx.set(v.idx, []);
      byIdx.get(v.idx)!.push(v);
    }
    let entries = ledgerRows.map((r: any) => {
      const vs = byIdx.get(r.idx) ?? [];
      // 默认选中：selected=1 的版本；否则最新版本
      const selected = vs.find((v: any) => v.selected === 1) || (vs.length ? vs[vs.length - 1] : null);
      return {
        idx: r.idx,
        source: r.source,
        currentTarget: r.target,
        retranslate: !!r.retranslate,
        retranslated: (!!r.retranslated || vs.length >= 2) && !vs.some((v: any) => !!v.selected),
        versions: vs,
        selectedVersionId: selected ? selected.id : null,
        selectedTarget: selected ? selected.target : r.target,
      };
    });
    // 重译词条管理：展示已有重译版本（>=2）或已完成/标记需重译的词条，避免重译完成后消失
    if (managed) {
      entries = entries.filter((e: any) => (Array.isArray(e.versions) && e.versions.length >= 2) || e.retranslated || e.retranslate);
    }
    return { entries };
  });

  // 重译词条管理：仅返回 entry_versions 计数 >= 2 的 idx
  app.get('/tasks/:id/retranslate-entries', async (req: any) => {
    const id = sanitizeName(req.params?.id);
    const includePendingDelete = req.query?.includePendingDelete === 'true' || req.query?.includePendingDelete === '1';
    try {
      const task = storage.db.prepare('SELECT status FROM tasks WHERE id=?').get(id) as any;
      if (!includePendingDelete && (task?.status === 'pending_delete' || !task)) return { entries: [] };
    } catch {}
    const ledgerRows = storage.db.prepare('SELECT idx, source, target, node_id, retranslate, retranslated FROM ledger WHERE task_id=? ORDER BY idx').all(id) as any[];
    const versions = storage.db.prepare('SELECT id, idx, target, node_id, selected, created_at FROM entry_versions WHERE task_id=? ORDER BY idx, created_at').all(id) as any[];
    const byIdx = new Map<number, any[]>();
    for (const v of versions) {
      if (!byIdx.has(v.idx)) byIdx.set(v.idx, []);
      byIdx.get(v.idx)!.push(v);
    }
    const entries = ledgerRows
      .map((r: any) => {
        const vs = byIdx.get(r.idx) ?? [];
        return {
          idx: r.idx,
          source: r.source,
          currentTarget: r.target,
          retranslate: !!r.retranslate,
          retranslated: (!!r.retranslated || vs.length >= 2) && !vs.some((v: any) => !!v.selected),
          versionCount: vs.length,
          versions: vs,
        };
      })
      .filter((e: any) => e.versionCount >= 2 || e.retranslated || e.retranslate);
    return { entries };
  });

  // 选择某个版本：替换当前译文、删除其他版本、去掉需重译标识
  app.post('/tasks/:id/versions/:versionId/select', async (req: any) => {
    const { id, versionId } = req.params;
    const v = storage.db.prepare('SELECT idx, target FROM entry_versions WHERE id=? AND task_id=?').get(Number(versionId), id) as any;
    if (!v) return { ok: false, error: 'version not found' };
    // 替换当前译文为选中版本，并去掉需重译标识；保留已重译标记
    storage.db.prepare('UPDATE ledger SET target=?, retranslate=0, retranslated=0 WHERE task_id=? AND idx=?').run(v.target, id, v.idx);
    // 清除同 idx 其他版本的 selected，设置当前为 selected
    storage.db.prepare('UPDATE entry_versions SET selected=0 WHERE task_id=? AND idx=?').run(id, v.idx);
    storage.db.prepare('UPDATE entry_versions SET selected=1 WHERE id=?').run(Number(versionId));
    // 删除另一个版本翻译（非选中的历史版本）
    storage.db.prepare('DELETE FROM entry_versions WHERE task_id=? AND idx=? AND id<>?').run(id, v.idx, Number(versionId));
    return { ok: true };
  });

  // 清除某 idx 的版本选择（导出时默认用最新）
  app.post('/tasks/:id/versions/:idx/clear-selection', async (req: any) => {
    const { id, idx } = req.params;
    storage.db.prepare('UPDATE entry_versions SET selected=0 WHERE task_id=? AND idx=?').run(id, Number(idx));
    return { ok: true };
  });

  app.delete('/tasks/:id', async (req: any) => {
    const id = sanitizeName(req.params?.id);
    const cur = storage.db.prepare('SELECT status FROM tasks WHERE id=?').get(id) as any;
    if (cur?.status === 'pending_delete') return { ok: false, error: 'already pending delete' };
    // 正在导入：先取消后台导入（批次间检查），再立即删除，避免导入继续写入孤儿 ledger/queue
    if (importingTasks.has(id)) {
      cancelledImports.add(id);
      storage.db.prepare('DELETE FROM queue WHERE task_id=?').run(id);
      storage.db.prepare('DELETE FROM ledger WHERE task_id=?').run(id);
      storage.db.prepare('DELETE FROM checkpoint WHERE task_id=?').run(id);
      storage.db.prepare('DELETE FROM entry_versions WHERE task_id=?').run(id);
      storage.db.prepare('DELETE FROM glossary WHERE task_id=?').run(id);
      storage.db.prepare('DELETE FROM tasks WHERE id=?').run(id);
      try { const { cleanupAllTaskFiles } = await import('../../application/task/cleanup.js'); cleanupAllTaskFiles(id); } catch {}
      broadcast({ type: 'task-deleted', id });
      return { ok: true, deleted: true, immediate: true, cancelledImport: true };
    }
    // 未开始翻译（pending 且无已翻译词条）：直接删除，不导出、不延迟
    const translatedCount = (storage.db.prepare("SELECT COUNT(*) AS c FROM ledger WHERE task_id=? AND ok=1 AND target IS NOT NULL AND target != ''").get(id) as any)?.c ?? 0;
    if (cur?.status === 'pending' && translatedCount === 0) {
      storage.db.prepare('DELETE FROM queue WHERE task_id=?').run(id);
      storage.db.prepare('DELETE FROM ledger WHERE task_id=?').run(id);
      storage.db.prepare('DELETE FROM checkpoint WHERE task_id=?').run(id);
      storage.db.prepare('DELETE FROM tasks WHERE id=?').run(id);
      try { const { cleanupAllTaskFiles } = await import('../../application/task/cleanup.js'); cleanupAllTaskFiles(id); } catch {}
      broadcast({ type: 'task-deleted', id });
      return { ok: true, deleted: true, immediate: true };
    }
    const rows = storage.db.prepare('SELECT idx, source, source_hash, target, ok FROM ledger WHERE task_id=? ORDER BY idx').all(id) as any[];
    const resolveTargetDel = (idx: number, fallback: string) => {
      try {
        const sel = storage.db.prepare('SELECT target FROM entry_versions WHERE task_id=? AND idx=? AND selected=1 ORDER BY created_at DESC LIMIT 1').get(id, idx) as any;
        if (sel?.target) return sel.target;
        const latest = storage.db.prepare('SELECT target FROM entry_versions WHERE task_id=? AND idx=? ORDER BY created_at DESC LIMIT 1').get(id, idx) as any;
        if (latest?.target) return latest.target;
      } catch {}
      return fallback;
    };
    const exported = buildExportMap(rows.filter((r: any) => r.target && r.ok).map((r: any) => ({ ...r, target: resolveTargetDel(r.idx, r.target) })));
    try {
      const fs = await import('node:fs');
      fs.mkdirSync('data/output', { recursive: true });
      fs.writeFileSync(`data/output/${id}.json`, JSON.stringify(exported, null, 2));
      // 登记产物记录，便于产物管理页下载/删除与保留期清理
      try {
        const stat = fs.statSync(`data/output/${id}.json`);
        const retentionDays = getRetentionDays(storage, 'artifactRetentionDays', 7);
        const now = Date.now();
        const taskRow = storage.db.prepare('SELECT name, display_name FROM tasks WHERE id=?').get(id) as any;
        storage.db.prepare('INSERT OR REPLACE INTO artifacts (id, task_id, task_name, file_name, file_path, kind, target_lang, size_bytes, source_file_name, created_at, expires_at, deleted_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)')
          .run(`artifact-${id}`, id, taskRow?.name ?? taskRow?.display_name ?? id, `${id}.json`, `data/output/${id}.json`, 'final', 'zh', stat.size, `${id}.json`, now, now + retentionDays * 86400000, null);
      } catch {}
    } catch {}
    // 延迟删除：先导出，标记待删除时间点，由后台清理任务实际删除
    const deleteAfter = Date.now() + 5 * 60 * 1000;
    storage.db.prepare('UPDATE tasks SET status=?, updated_at=?, delete_after=? WHERE id=?').run('pending_delete', Date.now(), deleteAfter, id);
    broadcast({ type: 'task-pending-delete', id, deleteAfter });
    return { ok: true, pendingDelete: true, exported: exported.length, deleteAfter, message: '任务已标记删除，最终产物可在产物管理页下载/删除' };
  });

  for (const action of ['pause', 'resume', 'cancel']) {
    app.post(`/tasks/:id/${action}`, async (req: any) => {
      const id = sanitizeName(req.params?.id);
      const status = action === 'pause' ? 'paused' : action === 'cancel' ? 'cancelled' : 'running';
      if (action === 'pause' || action === 'cancel') taskStopFlags.set(id, status as 'paused' | 'cancelled');
      if (action === 'resume') taskStopFlags.delete(id);
      storage.db.prepare('UPDATE tasks SET status=?, updated_at=? WHERE id=?').run(status, Date.now(), id);
      broadcast({ type: `task-${action}`, id });
      return { ok: true };
    });
  }

  const runningTasks = new Set<string>();
  // 协作式停止标记：pause/cancel 置位后，worker 跑完在手批次、于批次边界退出；行尾不再覆盖为 done/failed
  const taskStopFlags = new Map<string, 'paused' | 'cancelled'>();
  // 运行态统计（供进度/任务列表展示使用条数与在用节点，及备选封顶提示）
  const runStats = new Map<string, { inFlight: number; cap: number; totalSlots: number; byNode: Record<string, number> }>();
  // 全局条数（同时在飞批次数，默认5）：所有翻译节点公用，不是每节点单独配置
  const getEntryConcurrency = (): number => {
    try {
      const r = storage.db.prepare("SELECT value FROM app_settings WHERE key='entryConcurrency'").get() as any;
      const v = Math.floor(Number(r?.value));
      return Number.isFinite(v) && v >= 1 ? Math.min(200, v) : 5;
    } catch { return 5; }
  };

  // ── 异步导入（POST /tasks 快速返回后在后台执行）────────────────────────────
  // 重活（术语提取、逐条入库、写文件、入队）全部移出响应路径；分批事务写入，
  // 批次之间让出事件循环；进度/错误经 broadcast 与 checkpoint 暴露，前端可感知。
  const importingTasks = new Set<string>();
  const cancelledImports = new Set<string>();
  const importWaiters = new Map<string, Array<() => void>>();
  const whenImportSettled = (id: string): Promise<void> =>
    importingTasks.has(id)
      ? new Promise<void>((resolve) => {
          const arr = importWaiters.get(id) ?? [];
          arr.push(resolve);
          importWaiters.set(id, arr);
        })
      : Promise.resolve();
  const settleImport = (id: string) => {
    importingTasks.delete(id);
    const waiters = importWaiters.get(id) ?? [];
    importWaiters.delete(id);
    for (const r of waiters) { try { r(); } catch {} }
  };
  // 崩溃恢复：进程重启时 importingTasks 必为空，DB 中残留的 importing 均为上次未完成的导入
  try { storage.db.prepare("UPDATE tasks SET status='failed', updated_at=? WHERE status='importing'").run(Date.now()); } catch {}
  const yieldToLoop = () => new Promise<void>((resolve) => setImmediate(resolve));
  const IMPORT_BATCH = 500;
  const importDb = storage.db as any;
  const runInTransaction = <T,>(fn: () => T): T => {
    importDb.exec('BEGIN');
    try {
      const r = fn();
      importDb.exec('COMMIT');
      return r;
    } catch (e) {
      try { importDb.exec('ROLLBACK'); } catch {}
      throw e;
    }
  };
  const setImportCheckpoint = (id: string, stage: string, data: any) => {
    try {
      importDb.prepare(
        `INSERT INTO checkpoint (task_id, stage, data, checksum, updated_at) VALUES (?,?,?,?,?)
         ON CONFLICT(task_id) DO UPDATE SET stage=excluded.stage, data=excluded.data, checksum=excluded.checksum, updated_at=excluded.updated_at`,
      ).run(id, stage, JSON.stringify(data), '', Date.now());
    } catch {}
  };
  const broadcastImportProgress = (id: string, stage: string, done: number, total: number) => {
    setImportCheckpoint(id, 'importing', { stage, done, total });
    broadcast({ type: 'task-import-progress', id, stage, done, total });
  };
  const hashOfEntry = (e: any): string =>
    e?.sourceHash ?? (e?.source ? createHash('sha256').update(e.source).digest('hex') : String(e?.idx ?? 0));
  const taskExists = (id: string): boolean => {
    try { return !!importDb.prepare('SELECT 1 FROM tasks WHERE id=?').get(id); } catch { return true; }
  };
  const IMPORT_ABORTED = Symbol('import-aborted');
  const throwIfImportAborted = (id: string) => {
    if (cancelledImports.has(id) || !taskExists(id)) throw IMPORT_ABORTED;
  };
  /**
   * 术语分析状态（/run 门禁与前端确认提示共用）：
   * - 新导入任务以 checkpoint data 为准：stage='done' 且无 termsError → 完成（termSkipped 视为完成，表示主动跳过/无待译文本）；
   * - 存量任务（无 done checkpoint）：任务已 done 或 glossary 已有该任务术语 → 视为分析已跑过（完成），由开始翻译前的确认提示兜底人工核对；
   * - 其余（分析失败 termsError、无任何术语、尚在导入）→ 未完成。
   */
  const getTermAnalysisState = (id: string): { complete: boolean; skipped: boolean; terms: number; error: string | null } => {
    let data: any = null;
    try {
      const r = storage.db.prepare('SELECT data FROM checkpoint WHERE task_id=?').get(id) as any;
      if (r?.data) { try { data = JSON.parse(r.data); } catch {} }
    } catch {}
    if (data?.stage === 'done') {
      if (data.termsError) return { complete: false, skipped: false, terms: Number(data.terms ?? 0) || 0, error: String(data.termsError) };
      return { complete: true, skipped: !!data.termSkipped, terms: Number(data.terms ?? 0) || 0, error: null };
    }
    return { complete: false, skipped: false, terms: 0, error: data?.termsError ? String(data.termsError) : null };
  };
  /**
   * 术语提取管线（导入与「重新术语分析」端点共用）：分片收集频次跨片归并 → 全量阈值过滤/聚类 →
   * 规模化上限 → 复用已有译文/按预算并发抓取译文 → 批量入库 + 全局术语派生。
   * shouldAbort 为真时抛 IMPORT_ABORTED（仅导入路径传入，删除任务等中止信号必须穿透）。
   */
  const runTermExtraction = async (
    id: string,
    sources: string[],
    onProgress?: (done: number, total: number) => void,
    shouldAbort?: () => boolean,
  ): Promise<{ termCount: number; derivedCount: number }> => {
    log.info({ taskId: id, sources: sources.length }, 'term extraction started');
    const { collectCandidateFrequencies, processTermsFromFrequencies, collectLowercaseWords } = await import('../../application/term/term-normalizer.js');
    // 先分片收集未过滤频次并跨片归并，最后按全量文本数统一阈值收尾：
    // 旧实现逐片 processTerms 会丢掉跨片频次（每片 3 次、全量 120 次的术语在每片都被阈值过滤掉）。
    const freqMerged = new Map<string, { term: string; count: number; kind: string }>();
    // 大小写一致性缓存：跨片并集全小写出现过的单词，收尾统一过滤（既大写开头又出现过全小写的词排除）
    const lowercaseWords = new Set<string>();
    const TERM_CHUNK = 200;
    for (let k = 0; k < sources.length; k += TERM_CHUNK) {
      if (shouldAbort?.()) throw IMPORT_ABORTED;
      const slice = sources.slice(k, k + TERM_CHUNK);
      for (const w of collectLowercaseWords(slice)) lowercaseWords.add(w);
      for (const f of collectCandidateFrequencies(slice)) {
        const key = f.term.toLowerCase();
        const existing = freqMerged.get(key);
        if (existing) existing.count += f.count;
        else freqMerged.set(key, { term: f.term, count: f.count, kind: f.kind });
      }
      onProgress?.(Math.min(k + TERM_CHUNK, sources.length), sources.length);
      await yieldToLoop();
    }
    const normalizedTerms = processTermsFromFrequencies([...freqMerged.values()] as any, sources.length, 0, undefined, lowercaseWords);
    // 候选上限规模化（替代旧实现固定 candidates.slice(0, 50)）：50 下限、按文本数 5% 线性增长、上限 500，
    // 避免大文件下绝大多数候选被截断、同时保证入库行数与（可选）自动翻译抓取量有界。
    const TERM_CANDIDATE_CAP_MAX = 500;
    const candidateCap = Math.min(TERM_CANDIDATE_CAP_MAX, Math.max(50, Math.ceil(sources.length / 20)));
    const candidates = [...normalizedTerms].sort((a: any, b: any) => b.count - a.count).slice(0, candidateCap);
    // 术语自动生成译文开关（config/default.json: termAutoTranslate），沿用旧读取顺序
    let autoTranslate = false;
    try { const cfg = (globalThis as any).__config ?? {}; autoTranslate = cfg.termAutoTranslate === true; } catch {}
    try { const cfg = JSON.parse(readFileSync('config/default.json', 'utf-8')); autoTranslate = cfg.termAutoTranslate === true; } catch {}
    const lookupStmt = importDb.prepare("SELECT target FROM glossary WHERE (term=? OR term=?) AND target IS NOT NULL AND target <> '' ORDER BY (task_id IS NULL OR task_id='') DESC, created_at DESC LIMIT 1");
    let hasEnabledNode = false;
    try { hasEnabledNode = (importDb.prepare('SELECT 1 FROM nodes WHERE enabled=1 LIMIT 1').all() as any[]).length > 0; } catch {}
    const fetchTermTarget = async (term: string): Promise<string> => {
      const url = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=zh-CN&dt=t&q=${encodeURIComponent(term)}`;
      const timeout = (AbortSignal as any)?.timeout?.(10000) as AbortSignal | undefined;
      const r = await fetch(url, timeout ? { signal: timeout } : undefined);
      const j = await r.json();
      if (Array.isArray(j) && Array.isArray(j[0])) return j[0].map((x: any) => x[0]).join('');
      return '';
    };
    // 先批量复用已有译文；缺失译文需要自动翻译时以并发上限 5 抓取（旧代码逐个 await，50 个术语可挂数分钟）。
    // 抓取预算 100：上限外术语仅复用已有译文/留空，避免大文件下数百次网络等待拖慢导入完成（后台阶段，非响应路径）。
    const TERM_FETCH_BUDGET = 100;
    const targets = new Map<string, string | null>();
    const needFetch: any[] = [];
    for (const c of candidates) {
      let existing: string | null = null;
      try { const row = lookupStmt.get(c.term, c.normalizedKey) as any; if (row?.target) existing = row.target; } catch {}
      targets.set(c.normalizedKey, existing);
      if (autoTranslate && !existing && hasEnabledNode && needFetch.length < TERM_FETCH_BUDGET) needFetch.push(c);
    }
    for (let k = 0; k < needFetch.length; k += 5) {
      if (shouldAbort?.()) throw IMPORT_ABORTED;
      await Promise.all(needFetch.slice(k, k + 5).map(async (c) => {
        try {
          const t = await fetchTermTarget(c.term);
          if (t) targets.set(c.normalizedKey, t);
        } catch {} // 单个术语翻译失败不阻断导入（与旧行为一致）
      }));
    }
    // 术语批量入库：单条 prepared 语句 + 单事务（旧代码逐条 prepare/INSERT）
    const glossaryStmt = importDb.prepare(`INSERT OR IGNORE INTO glossary (term, kind, target, task_id, retranslate, count, created_at, normalized_key) VALUES (?,?,?,?,?,?,?,?)`);
    runInTransaction(() => {
      for (const c of candidates) {
        glossaryStmt.run(c.term, c.kind, targets.get(c.normalizedKey) ?? null, id, 0, c.count, Date.now(), c.normalizedKey);
      }
    });
    // 全局术语派生：仅派生在本任务文本中实际出现的全局术语（旧 INSERT...SELECT 无条件全量派生，
    // 与本任务无关的全局术语也会被塞进每个任务）。单 token 用词元集合精确匹配，多词/非 ASCII 短语退回全文子串匹配。
    let derivedCount = 0;
    try {
      const globalRows = importDb.prepare(
        "SELECT term, kind, target, normalized_key FROM glossary WHERE task_id IS NULL OR task_id=''",
      ).all() as any[];
      if (globalRows.length) {
        const tokenSet = new Set<string>();
        for (let si = 0; si < sources.length; si++) {
          const m = (sources[si] ?? '').toLowerCase().match(/[a-z0-9][a-z0-9'-]*/g);
          if (m) for (const w of m) tokenSet.add(w);
          if (si % 5000 === 4999) { if (shouldAbort?.()) throw IMPORT_ABORTED; await yieldToLoop(); }
        }
        const haystack = sources.join('\n').toLowerCase();
        const matched: any[] = [];
        for (let gi = 0; gi < globalRows.length; gi++) {
          if (gi > 0 && gi % 200 === 0) { if (shouldAbort?.()) throw IMPORT_ABORTED; await yieldToLoop(); }
          const g = globalRows[gi];
          const needle = String(g.normalized_key || g.term || '').toLowerCase().trim();
          if (!needle) continue;
          const needleWords = needle.split(/\s+/).filter(Boolean);
          const appears = needleWords.length === 1 && /^[\x00-\x7f]+$/.test(needle)
            ? tokenSet.has(needle)
            : haystack.includes(needle);
          if (appears) matched.push(g);
        }
        if (matched.length) {
          const deriveStmt = importDb.prepare(`INSERT OR IGNORE INTO glossary (term, kind, target, task_id, retranslate, count, created_at, normalized_key) VALUES (?,?,?,?,0,1,?,?)`);
          runInTransaction(() => {
            for (const g of matched) {
              const r = deriveStmt.run(g.term, g.kind, g.target, id, Date.now(), g.normalized_key);
              derivedCount += (r as any)?.changes ?? 0;
            }
          });
        }
      }
    } catch (e) { if (e === IMPORT_ABORTED) throw e; }
    log.info({ taskId: id, candidateCount: candidates.length, derived: derivedCount, terms: candidates.map((c: any) => c.term) }, 'term extraction done');
    return { termCount: candidates.length, derivedCount };
  };
  /**
   * 后台导入一个已建任务：术语提取（分片让出事件循环、fetch 并发上限）→
   * 增量复用 → ledger/queue 分批事务写入 → 异步写 pending 文件。
   * 任意失败都会把任务置 failed 并 broadcast task-import-error，不再静默吞错
   * （术语提取本身的局部失败沿用旧行为：仅记日志，不阻断导入）。
   */
  const runTaskImport = async (id: string, name: string, body: any): Promise<void> => {
    let total = 0;
    try {
      throwIfImportAborted(id);
      const rawEntries: any[] = Array.isArray(body?.entries) ? body.entries : [];
      // 过滤空/空白词条，避免空词条进入翻译流程（移入后台，不占响应路径）
      const entries = rawEntries.filter((e: any) => typeof e?.source === 'string' && e.source.trim().length > 0);
      total = entries.length;
      // 归一化工作列表 + 一次性算好 hash（旧代码在增量/已译/待译三处重复算 hash）
      const work: Array<{ idx: number; source: string; sourceHash: string; target?: string }> = [];
      for (let i = 0; i < entries.length; i += IMPORT_BATCH) {
        throwIfImportAborted(id);
        for (let j = i; j < Math.min(i + IMPORT_BATCH, entries.length); j++) {
          const e = entries[j];
          work.push({ idx: e.idx ?? j, source: e.source, sourceHash: hashOfEntry(e), target: e.target || undefined });
        }
        await yieldToLoop();
      }

      // ---------- 术语提取（后台、分页让出事件循环） ----------
      // 跳过语义（保留既有约定，前端 web/app.js 以相同规则镜像计算 skipTerm）：
      //  ① 客户端显式 skipTermAnalysis=true（「已翻译文本场景」勾选）；
      //  ② 全部词条已含 target（已翻译文本导入，无待译源文本可分析）；
      //  ③ 无词条。跳过时不做提取、也不做全局术语派生；termSkipped 写入 checkpoint 并随 task-imported 广播。
      // 术语阶段独立 try/catch：提取/入库失败只记录并广播 task-term-error，不拖垮整个导入（翻译仍可进行）；
      // 导入中止信号（删除任务）必须向上穿透，不能被吞。
      const baseTaskIdEarly = body?.baseTaskId ?? body?.base_task_id;
      const hasBaseTask = !!baseTaskIdEarly && String(baseTaskIdEarly) !== id && taskExists(String(baseTaskIdEarly));
      const skipTerm = body?.skipTermAnalysis === true || hasBaseTask || work.every((e) => !!e.target);
      const termSkipped = skipTerm || work.length === 0;
      if (termSkipped) {
        const reason = hasBaseTask ? 'base-task' : (body?.skipTermAnalysis === true ? 'explicit' : (work.length === 0 ? 'empty' : 'all-target'));
        log.info({ taskId: id, reason, baseTaskId: hasBaseTask ? String(baseTaskIdEarly) : undefined }, 'term extraction skipped');
      }
      let termCount = 0;
      let termError: string | null = null;
      if (!termSkipped) {
        broadcastImportProgress(id, 'terms', 0, total);
        try {
          const { termCount: extractedCount, derivedCount } = await runTermExtraction(
            id,
            work.map((e) => e.source),
            (doneCount, tot) => broadcastImportProgress(id, 'terms', doneCount, tot),
            () => { throwIfImportAborted(id); return false; },
          );
          termCount = extractedCount;
          broadcast({ type: 'task-term-done', id, terms: termCount, derived: derivedCount });
        } catch (e: any) {
          if (e === IMPORT_ABORTED) throw e;
          termError = String(e?.message ?? e);
          log.error({ taskId: id, error: termError }, 'term extraction failed; continuing import without generated terms');
          broadcast({ type: 'task-term-error', id, error: termError });
        }
      } else if (hasBaseTask) {
        // 基于已有翻译任务创建：跳过术语分析（与基任务共用术语），直接继承基任务的术语行（含其全局派生行）
        try {
          importDb.prepare(
            `INSERT OR IGNORE INTO glossary (term, kind, target, task_id, retranslate, count, created_at, normalized_key)
             SELECT term, kind, target, ?, retranslate, count, ?, normalized_key FROM glossary WHERE task_id=?`,
          ).run(id, Date.now(), String(baseTaskIdEarly));
          termCount = (importDb.prepare('SELECT COUNT(*) c FROM glossary WHERE task_id=?').get(id) as any)?.c ?? 0;
        } catch (e: any) {
          log.warn({ taskId: id, error: String(e?.message ?? e) }, 'failed to inherit glossary from base task');
        }
      }

      // ---------- 增量复用（基于已有任务） ----------
      let reusedRows: Array<{ idx: number; sourceHash: string; target?: string; retranslate?: number; retranslated?: number; nodeId?: string | null; attempts?: number; durationMs?: number; baseIdx?: number }> = [];
      let pendingWork = work;
      const baseTaskId = body?.baseTaskId ?? body?.base_task_id;
      if (baseTaskId && work.length) {
        try {
          const oldRows = importDb.prepare('SELECT idx, source_hash, target, ok, retranslate, retranslated, node_id, attempts, duration_ms FROM ledger WHERE task_id=?').all(baseTaskId) as any[];
          const oldEntries = oldRows.map((r: any) => ({ idx: 0, source: '', sourceHash: r.source_hash, target: r.ok ? r.target : undefined, retranslate: r.retranslate ?? 0, retranslated: r.retranslated ?? 0 }));
          const { matchIncremental } = await import('../../application/incremental/matcher.js');
          const res = matchIncremental(oldEntries as any, work.map((e) => ({ idx: e.idx, source: e.source, sourceHash: e.sourceHash })) as any);
          const oldByHash = new Map<string, any>();
          for (const r of oldRows) { if (!oldByHash.has(r.source_hash)) oldByHash.set(r.source_hash, r); }
          reusedRows = res.reused.map((r: any) => { const o = oldByHash.get(r.sourceHash); return { idx: r.idx, sourceHash: r.sourceHash, target: r.target, retranslate: r.retranslate ?? 0, retranslated: r.retranslated ?? 0, nodeId: o?.node_id ?? null, attempts: o?.attempts ?? 0, durationMs: o?.duration_ms ?? 0, baseIdx: o?.idx }; });
          const reusedIdx = new Set(reusedRows.map((r) => r.idx));
          pendingWork = work.filter((e) => !reusedIdx.has(e.idx));
        } catch (e: any) {
          // 增量匹配失败不再静默：记日志，全部词条按待译处理（旧行为是静默跳过复用）
          log.warn({ taskId: id, error: String(e?.message ?? e) }, 'incremental matching failed, importing all entries as pending');
        }
      }

      // ---------- ledger + queue 分批事务写入 ----------
      // 基于已翻译文本场景：已有 target 的词条直接写入台账，不入队
      const importedWork = pendingWork.filter((e) => !!e.target);
      // 纯数字/编号：标记新增状态 no-translation（ledger.channel），target 置原文、ok=1——
      // 导出（target && ok）原样带出、进度计完成、不入队、不消耗翻译节点，单独计数见 checkpoint/广播 noTranslation。
      const noTranslationWork = pendingWork.filter((e) => !e.target && isNoTranslationText(e.source));
      const noTranslationIdx = new Set(noTranslationWork.map((e) => e.idx));
      const pendingEntries = pendingWork.filter((e) => !e.target && !noTranslationIdx.has(e.idx));
      type LedgerRow = { idx: number; sourceHash: string; source: string | null; target: string | null; channel: string; ok: number; retranslate?: number; retranslated?: number; nodeId?: string | null; attempts?: number; durationMs?: number };
      const rows: LedgerRow[] = [];
      const workByIdx = new Map(work.map((e) => [e.idx, e]));
      for (const r of reusedRows) rows.push({ idx: r.idx, sourceHash: r.sourceHash, source: workByIdx.get(r.idx)?.source ?? null, target: r.target ?? null, channel: 'reused', ok: 1, retranslate: r.retranslate ?? 0, retranslated: r.retranslated ?? 0, nodeId: r.nodeId ?? null, attempts: r.attempts ?? 0, durationMs: r.durationMs ?? 0 });
      for (const e of importedWork) rows.push({ idx: e.idx, sourceHash: e.sourceHash, source: e.source ?? null, target: e.target ?? null, channel: 'imported', ok: 1 });
      for (const e of noTranslationWork) rows.push({ idx: e.idx, sourceHash: e.sourceHash, source: e.source ?? null, target: e.source.trim(), channel: 'no-translation', ok: 1 });
      for (const e of pendingEntries) rows.push({ idx: e.idx, sourceHash: e.sourceHash, source: e.source ?? null, target: null, channel: 'pending', ok: 0 });

      broadcastImportProgress(id, 'ledger', 0, total);
      const ledgerStmt = importDb.prepare('INSERT OR REPLACE INTO ledger (task_id, idx, source_hash, source, target, channel, node_id, attempts, ok, error, duration_ms, created_at, retranslate, retranslated) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)');
      const queueStmt = importDb.prepare('INSERT OR IGNORE INTO queue (task_id, idx, source_hash, status, preferred_node, priority, avoid_node) VALUES (?,?,?,?,?,?,?)');
      const now = Date.now();
      for (let i = 0; i < rows.length; i += IMPORT_BATCH) {
        throwIfImportAborted(id);
        const batch = rows.slice(i, i + IMPORT_BATCH);
        runInTransaction(() => {
          for (const r of batch) {
            ledgerStmt.run(id, r.idx, r.sourceHash, r.source, r.target, r.channel, r.nodeId ?? null, r.attempts ?? 0, r.ok, null, r.durationMs ?? 0, now, r.retranslate ?? 0, r.retranslated ?? 0);
            if (r.channel === 'pending') queueStmt.run(id, r.idx, r.sourceHash, 'pending', null, 0, null);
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
              const vers = importDb.prepare('SELECT target, node_id, selected, created_at FROM entry_versions WHERE task_id=? AND idx=?').all(baseTaskId, r.baseIdx) as any[];
              for (const v of vers) verStmt.run(id, r.idx, v.target, v.node_id ?? null, v.selected ?? 0, v.created_at ?? now);
            }
          });
        } catch (e: any) { log.warn({ taskId: id, error: String(e?.message ?? e) }, 'copying entry versions from base task failed'); }
      }

      // ---------- 写 pending 文件（异步 IO，移出响应路径） ----------
      if (pendingEntries.length) {
        throwIfImportAborted(id);
        broadcastImportProgress(id, 'file', rows.length, total);
        try {
          await mkdirAsync('data/tasks', { recursive: true });
          await writeFileAsync(`data/tasks/${id}.json`, JSON.stringify(pendingEntries));
        } catch (e: any) {
          log.warn({ taskId: id, error: String(e?.message ?? e) }, 'writing pending entries file failed');
        }
        await yieldToLoop();
      }
      throwIfImportAborted(id);

      importDb.prepare('UPDATE tasks SET status=?, updated_at=? WHERE id=?').run(pendingEntries.length === 0 ? 'done' : 'pending', Date.now(), id);
      setImportCheckpoint(id, 'imported', { stage: 'done', done: total, total, terms: termCount, termSkipped, ...(termError ? { termsError: termError } : {}), reused: reusedRows.length, imported: importedWork.length, noTranslation: noTranslationWork.length, pending: pendingEntries.length });
      log.info({ taskId: id, total, reused: reusedRows.length, imported: importedWork.length, pending: pendingEntries.length, terms: termCount, termSkipped, noTranslation: noTranslationWork.length, ...(termError ? { termError } : {}) }, 'task import done');
      broadcast({ type: 'task-imported', id, name, total, reused: reusedRows.length, imported: importedWork.length, pending: pendingEntries.length, terms: termCount, termSkipped, noTranslation: noTranslationWork.length, ...(termError ? { termsError: termError } : {}) });
      // 兼容旧前端：既有 task-created 监听在导入真正完成时才触发刷新
      broadcast({ type: 'task-created', id, name });
    } catch (e: any) {
      if (e === IMPORT_ABORTED) {
        log.info({ taskId: id }, 'task import aborted (task deleted or import cancelled)');
        return;
      }
      const message = String(e?.message ?? e);
      log.error({ taskId: id, error: message }, 'task import failed');
      try { importDb.prepare('UPDATE tasks SET status=?, updated_at=? WHERE id=?').run('failed', Date.now(), id); } catch {}
      setImportCheckpoint(id, 'import-error', { stage: 'error', done: total, total, error: message });
      broadcast({ type: 'task-import-error', id, error: message });
    } finally {
      cancelledImports.delete(id);
      settleImport(id);
    }
  };

  app.post('/tasks', async (req: any, reply: any) => {
    const body = req.body as any;
    const serialized = new Date().toISOString().replace(/[-:]/g, '').split('.')[0];
    const sourceFileName = sanitizeName(body?.fileName ?? body?.sourceFileName ?? body?.filename ?? body?.source_file_name ?? '');
    const defaultName = sourceFileName ? `${sourceFileName}-${serialized}` : `task-${serialized}`;
    const name = sanitizeName(body?.name ?? body?.taskName ?? defaultName) || defaultName;
    const id = sanitizeName(body?.id ?? defaultName) || defaultName;
    try {
      storage.db.prepare('INSERT INTO tasks (id, profile, status, created_at, updated_at, name, display_name) VALUES (?,?,?,?,?,?,?)')
        .run(id, body?.profile ?? 'default', 'importing', Date.now(), Date.now(), name, name);
    } catch (e: any) {
      if (String(e?.message ?? '').includes('UNIQUE') || String(e?.message ?? '').includes('constraint')) {
        return reply.code(409).send({ ok: false, error: 'task already exists', id });
      }
      throw e;
    }
    importingTasks.add(id);
    const total = Array.isArray(body?.entries) ? body.entries.length : 0;
    broadcastImportProgress(id, 'started', 0, total);
    // 快速返回任务 id：重活在响应发出后再启动（setImmediate），前端凭 id + WS 进度感知导入状态
    setImmediate(() => { void runTaskImport(id, name, body); });
    log.info({ taskId: id, name, entries: total, baseTaskId: body?.baseTaskId ?? body?.base_task_id ?? null, skipTermAnalysis: body?.skipTermAnalysis === true }, 'task import accepted');
    return { id, name, importing: true };
  });

  // 重新术语分析：对存量任务（旧导入阈值等问题导致术语过少/缺失）按当前提取器重新生成术语，并更新 checkpoint 术语状态
  app.post('/tasks/:id/terms/extract', async (req: any) => {
    const id = sanitizeName(req.params?.id);
    if (importingTasks.has(id)) return { ok: false, error: 'importing', message: '任务正在导入，请等待导入完成后再进行术语分析' };
    if (runningTasks.has(id)) return { ok: false, error: 'already running', message: '任务正在翻译，请先暂停后再重新进行术语分析' };
    const cur = storage.db.prepare('SELECT status FROM tasks WHERE id=?').get(id) as any;
    if (!cur) return { ok: false, error: 'not found' };
    const rows = storage.db.prepare("SELECT source FROM ledger WHERE task_id=? AND source IS NOT NULL AND TRIM(source) <> ''").all(id) as any[];
    const sources = rows.map((r: any) => r.source as string);
    if (!sources.length) return { ok: false, error: 'no-entries', message: '任务没有可分析的源文本，无法进行术语分析' };
    // 先保留既有 checkpoint（done 时含导入计数）；提取过程中的进度广播会临时覆盖，结束后合并写回
    let prevData: any = null;
    try { const r = storage.db.prepare('SELECT data FROM checkpoint WHERE task_id=?').get(id) as any; if (r?.data) prevData = JSON.parse(r.data); } catch {}
    try {
      broadcastImportProgress(id, 'terms', 0, sources.length);
      const { termCount, derivedCount } = await runTermExtraction(id, sources, (doneCount, tot) => broadcastImportProgress(id, 'terms', doneCount, tot));
      const data: any = prevData && prevData.stage === 'done' ? { ...prevData } : { stage: 'done', done: sources.length, total: sources.length };
      data.stage = 'done';
      data.terms = termCount;
      data.termSkipped = false;
      delete data.termsError;
      setImportCheckpoint(id, 'imported', data);
      log.info({ taskId: id, terms: termCount, derived: derivedCount }, 'term re-extraction done');
      broadcast({ type: 'task-term-done', id, terms: termCount, derived: derivedCount });
      return { ok: true, terms: termCount, derived: derivedCount };
    } catch (e: any) {
      const message = String(e?.message ?? e);
      log.error({ taskId: id, error: message }, 'term re-extraction failed');
      broadcast({ type: 'task-term-error', id, error: message });
      return { ok: false, error: 'term-extract-failed', message };
    }
  });

  app.post('/tasks/:id/run', async (req: any) => {
    const id = sanitizeName(req.params?.id);
    const body = req.body as any;
    const targetLang = body?.targetLang ?? 'zh-CN';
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
    try { applyProxySettingsSnapshot(); } catch (e: any) { log.warn({ taskId: id, error: String(e?.message ?? e) }, 'apply proxy settings snapshot failed'); }
    taskStopFlags.delete(id);
    storage.db.prepare('UPDATE tasks SET status=?, updated_at=? WHERE id=?').run('running', Date.now(), id);
    log.info({ taskId: id, targetLang }, 'task started');
    broadcast({ type: 'task-started', id });
    // 异步执行，不阻塞响应
    (async () => {
      try {
        // 从 SQLite ledger 读取条目源文本（entries 不再存 JSON 文件）
        const ledgerRows = storage.db.prepare('SELECT idx, source FROM ledger WHERE task_id=?').all(id) as any[];
        const byIdxMap = new Map<number, any>();
        for (const r of ledgerRows) {
          if (!byIdxMap.has(r.idx) || (r.source && r.source.trim())) {
            byIdxMap.set(r.idx, { idx: r.idx, source: r.source ?? '' });
          }
        }
        const byIdx = byIdxMap;
        const q = createQueueService(storage.db);
        // 调度器：从数据库读取已启用节点，按优先级/失败率选择；失败则记录并冷却
        const sched = new Scheduler(DEFAULT_SCHEDULER_CONFIG);
        const adapterMap = new Map<string, any>([
          ['google-free', new GoogleFreeNode()],
          ['google-internal', new GoogleInternalNode()],
          ['alibaba', new AlibabaNode()],
          ['bilibili', new BilibiliNode()],
          ['bing', new BingNode()],
          ['lara', new LaraNode()],
          ['lingvanex', new LingvanexNode()],
          ['mymemory', new MyMemoryNode()],
          ['local-llama', new LocalLlamaNode()],
        ]);
        const dbNodes = storage.db.prepare('SELECT id, enabled, priority, max_chars, batch, adult, failure_count FROM nodes').all() as any[];
        const schedNodes = dbNodes
          .filter(n => !!n.enabled)
          .map(n => ({ id: n.id, enabled: true, maxChars: n.max_chars, maxConcurrent: Math.max(1, Number(n.max_concurrent ?? 5) || 5), batch: !!n.batch, adult: !!n.adult, failureRate: (n.failure_count ?? 0) / 10, priority: n.priority ?? 0 }));
        sched.setNodes(schedNodes);
        // 批量合并翻译：累积条目至节点 maxChars 的 ~80%，合并为一次请求
        const TARGET_RATIO = 0.8;
        const processOne = async (batch: { idx: number; sourceHash: string; preferredNode: string | null; avoidNode?: string | null; text: string; proxyArg?: { host: string; port: number; protocol?: string } | null; usedProxy?: string | null }[]) => {
          if (batch.length === 0) return;
          const firstText = batch[0]!.text;
          const item = { idx: batch[0]!.idx, kind: 'plain' as const, text: firstText };
          const failedSources = new Set<string>();
          let avoidNodeId = batch[0]!.avoidNode ?? null;
          if (!avoidNodeId) {
            try {
              const hasVer = storage.db.prepare('SELECT 1 FROM entry_versions WHERE task_id=? AND idx=? LIMIT 1').get(id, batch[0]!.idx);
              if (hasVer) {
                const vr = storage.db.prepare('SELECT node_id FROM entry_versions WHERE task_id=? AND idx=? ORDER BY created_at DESC LIMIT 1').get(id, batch[0]!.idx) as any;
                avoidNodeId = vr?.node_id ?? null;
              } else {
                const lr = storage.db.prepare('SELECT node_id, retranslate FROM ledger WHERE task_id=? AND idx=?').get(id, batch[0]!.idx) as any;
                if (lr?.retranslate) avoidNodeId = lr?.node_id ?? null;
              }
            } catch {}
          }
          let nodeId = batch[0]!.preferredNode || '';
          if (!nodeId) {
            const picked = sched.pickNode(item, failedSources, avoidNodeId ?? undefined);
            nodeId = picked?.id ?? 'google-free';
          }
           const combinedText = batch.map(b => b.text).join('\n');
           log.debug({ taskId: id, batchSize: batch.length, nodeId, chars: combinedText.length }, 'translating batch');
           const t0 = Date.now();
            let results: { ok: boolean; text: string; error?: string }[] = [];
            let nodeSwitches = 0;
            let usedProxy: string | null = null;
            const MAX_SWITCHES = Math.max(3, schedNodes.length);
            let entrySuccess = false;
            const failedAttempts: Array<{ nodeId: string; failureType: string; lastError: string | null }> = [];
            const fixedProxyArg = batch[0]!.proxyArg ?? undefined;
            const fixedUsedProxy = batch[0]!.usedProxy ?? null;
            while (true) {
              const node = schedNodes.find(n => n.id === nodeId) as any;
              const adapter = (adapterMap.get(nodeId) ?? new GoogleFreeNode()) as any;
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
                      results.push({ ok: rr.ok, text: rr.text ?? '', error: rr.error });
                    }
                  }
                  const allFailed = results.every(x => !x.ok);
                  failureType = classifyTranslationFailure({ ok: r.ok, text: r.text ?? '', error: r.error }, undefined, combinedText);
                  lastError = r.error ?? null;
                  if (r.ok && !allFailed) { batchSuccess = true; break; }
                  break;
                } else {
                  let allFailed = true;
                  results = [];
                  let firstFail: { ok: boolean; text: string; error?: string; source?: string } | undefined;
                  for (const b of batch) {
                    const r = await adapter.translate({ text: b.text, targetLang, proxy: proxyArg });
                    results.push({ ok: r.ok, text: r.text ?? '', error: r.error });
                    if (r.ok) allFailed = false;
                    if (!r.ok && !firstFail) firstFail = { ok: r.ok, text: r.text ?? '', error: r.error, source: b.text };
                  }
                  failureType = firstFail ? classifyTranslationFailure({ ok: false, text: firstFail.text ?? '', error: firstFail.error } as any, undefined, (firstFail as any)?.source) : 'unknown';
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
            const b = batch[i]!;
            const rr = results[i] ?? { ok: false, text: '', error: 'no result' };
            // 是否为重译（已有历史版本）
            let isRetranslation = false;
            try { const v = storage.db.prepare('SELECT 1 FROM entry_versions WHERE task_id=? AND idx=? LIMIT 1').get(id, b.idx); if (v) isRetranslation = true; } catch {}
            let retranslate = false;
             let retranslateReason = 'none';
            // 术语门禁（含保留原文/固定译文）对重译结果同样生效：不通过则标记需重译
            let termGateOk = true;
            try {
              const rows = storage.db.prepare("SELECT term, kind, target FROM glossary WHERE task_id = '' OR task_id=?").all(id) as any[];
              if (rows.length > 0) {
                const terms = rows.map((x: any) => ({ term: x.term, translation: x.target ?? x.term, kind: x.kind }));
                const { checkTermGate } = await import('../../application/term/term-service.js');
                const gate = checkTermGate(b.text, rr.text ?? '', terms as any);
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
                try { const old = storage.db.prepare('SELECT target FROM ledger WHERE task_id=? AND idx=?').get(id, b.idx) as any; if (old?.target) targetToSave = old.target; } catch {}
              }
              // 若此前存在历史版本，则本次为重译
              appendLedger(storage.db, { taskId: id, idx: b.idx, sourceHash: b.sourceHash, source: b.text, target: targetToSave, channel: 'free', nodeId, attempts: 1, ok: rr.ok, error: rr.ok ? rr.error : `${classifyTranslationFailure({ ok: rr.ok, text: rr.text ?? '', error: rr.error } as any, undefined, b.text)}${rr.error ? ': ' + rr.error : ''}`, durationMs: Date.now()-t0, retranslate, retranslated: isRetranslation && rr.ok && (rr.text ?? "").trim().length > 0, retranslateReason });
               if (rr.ok && (rr.text ?? '').trim().length > 0) { try { storage.db.prepare('INSERT INTO entry_versions (task_id, idx, target, node_id, selected, created_at) VALUES (?,?,?,?,?,?)').run(id, b.idx, rr.text ?? '', nodeId, 0, Date.now()); } catch {} }
            // 重译自动采纳：若译文与上一版本完全相同，直接选中并跳过手动选择
            let __identicalAccepted = false;
            let autoNoTrans = false;
            if (rr.ok && isRetranslation && termGateOk && !autoNoTrans && (rr.text ?? "").trim().length > 0) {
              try {
                const prevVersions = storage.db.prepare('SELECT target FROM entry_versions WHERE task_id=? AND idx=?').all(id, b.idx) as any[];
                const isIdentical = prevVersions.some((v: any) => v.target === (rr.text ?? ''));
                if (isIdentical) {
                  const newVer = storage.db.prepare('SELECT id FROM entry_versions WHERE task_id=? AND idx=? ORDER BY created_at DESC LIMIT 1').get(id, b.idx) as any;
                  if (newVer) {
                    storage.db.prepare('UPDATE ledger SET target=?, retranslate=0, retranslated=1 WHERE task_id=? AND idx=?').run(rr.text ?? '', id, b.idx);
                    storage.db.prepare('UPDATE entry_versions SET selected=0 WHERE task_id=? AND idx=?').run(id, b.idx);
                    storage.db.prepare('UPDATE entry_versions SET selected=1 WHERE id=?').run(newVer.id);
                    storage.db.prepare('DELETE FROM entry_versions WHERE task_id=? AND idx=? AND id<>?').run(id, b.idx, newVer.id);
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
                  const newVer = storage.db.prepare('SELECT id FROM entry_versions WHERE task_id=? AND idx=? ORDER BY created_at DESC LIMIT 1').get(id, b.idx) as any;
                  if (newVer) {
                    storage.db.prepare('UPDATE ledger SET target=?, retranslate=0, retranslated=1 WHERE task_id=? AND idx=?').run(rr.text ?? '', id, b.idx);
                    storage.db.prepare('UPDATE entry_versions SET selected=0 WHERE task_id=? AND idx=?').run(id, b.idx);
                    storage.db.prepare('UPDATE entry_versions SET selected=1 WHERE id=?').run(newVer.id);
                    storage.db.prepare('DELETE FROM entry_versions WHERE task_id=? AND idx=? AND id<>?').run(id, b.idx, newVer.id);
                  }
                }
              } catch {}
            }
            // 保留原文词条：重译前后版本都不含保留词 -> 自动标记无需翻译
            try {
              if (rr.ok && isRetranslation && !termGateOk) {
                const grow = storage.db.prepare("SELECT term, kind FROM glossary WHERE (task_id = '' OR task_id=?) AND kind='keep'").all(id) as any[];
                const keepHit = grow.filter((g: any) => String(b.text).includes(String(g.term)));
                if (keepHit.length) {
                  const prevTargets = (storage.db.prepare('SELECT target FROM entry_versions WHERE task_id=? AND idx=?').all(id, b.idx) as any[]).filter((v: any) => String(v.target ?? '') !== String(rr.text ?? '')).map((v: any) => String(v.target ?? ''));
                  const newText = String(rr.text ?? '');
                  const anyVersionHasKeep = keepHit.some((g: any) => prevTargets.some((t: string) => t.includes(String(g.term))) || newText.includes(String(g.term)));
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
          try { const done = (storage.db.prepare("SELECT COUNT(*) c FROM ledger WHERE task_id=? AND ok=1 AND target IS NOT NULL AND target != ''").get(id) as any)?.c ?? 0; const total = (storage.db.prepare('SELECT COUNT(DISTINCT idx) c FROM ledger WHERE task_id=?').get(id) as any)?.c ?? 0; broadcast({ type: 'task-progress', id, done, total }); } catch {}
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
          const rows = storage.db.prepare("SELECT idx, source_hash, preferred_node, avoid_node FROM queue WHERE task_id=? AND status='pending' ORDER BY priority DESC, idx").all(id) as any[];
          if (rows.length === 0) return [];
          const firstEntry = byIdx.get(rows[0].idx) ?? { source: '' };
          const firstItem = { idx: rows[0].idx, kind: 'plain' as const, text: firstEntry.source ?? '' };
          // 重译避开上次节点：与 processOne 旧逻辑一致（有历史版本避开最新版本节点，否则 ledger 重译标记避开上次节点）
          let avoidNodeId: string | null = rows[0].avoid_node ?? null;
          if (!avoidNodeId) {
            try {
              const hasVer = storage.db.prepare('SELECT 1 FROM entry_versions WHERE task_id=? AND idx=? LIMIT 1').get(id, rows[0].idx);
              if (hasVer) {
                const vr = storage.db.prepare('SELECT node_id FROM entry_versions WHERE task_id=? AND idx=? ORDER BY created_at DESC LIMIT 1').get(id, rows[0].idx) as any;
                avoidNodeId = vr?.node_id ?? null;
              } else {
                const lr = storage.db.prepare('SELECT node_id, retranslate FROM ledger WHERE task_id=? AND idx=?').get(id, rows[0].idx) as any;
                if (lr?.retranslate) avoidNodeId = lr?.node_id ?? null;
              }
            } catch {}
          }
          // 先选代理节点：本批共用这一个代理，之后再按优先级选翻译节点；失败只换翻译节点
          const pickedProxy = proxyPool?.enabled ? proxyPool.pick() : undefined;
          const batchProxyArg = pickedProxy ? { host: pickedProxy.host, port: pickedProxy.port, protocol: pickedProxy.protocol } : null;
          const batchUsedProxy = pickedProxy ? `${pickedProxy.protocol ?? 'http'}://${pickedProxy.host}:${pickedProxy.port}` : null;
          let nodeId = rows[0].preferred_node || '';
          if (!nodeId) {
            const picked = sched.pickNode(firstItem, new Set<string>(), avoidNodeId ?? undefined);
            if (!picked) return [];
            nodeId = picked.id;
          }
          const node = schedNodes.find(n => n.id === nodeId) as any;
          const maxChars = node?.maxChars ?? 5000;
          const target = Math.floor(maxChars * TARGET_RATIO);
          const batch: { idx: number; sourceHash: string; preferredNode: string | null; avoidNode?: string | null; text: string; proxyArg?: { host: string; port: number; protocol?: string } | null; usedProxy?: string | null }[] = [];
          let chars = 0;
          for (const r of rows) {
            const e = byIdx.get(r.idx) ?? { source: '' };
            const text = e.source ?? '';
            if (batch.length > 0 && chars + text.length > target) break;
            storage.db.prepare("UPDATE queue SET status='claimed' WHERE task_id=? AND idx=?").run(id, r.idx);
            batch.push({ idx: r.idx, sourceHash: r.source_hash, preferredNode: r.preferred_node ?? nodeId, avoidNode: r.avoid_node ?? null, text, proxyArg: batchProxyArg, usedProxy: batchUsedProxy });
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
            const nid = String(batch[0]!.preferredNode ?? '');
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
          const rows = storage.db.prepare('SELECT idx, source, target, ok FROM ledger WHERE task_id=? ORDER BY idx').all(id) as any[];
          mkdirSync('data/output', { recursive: true });
          writeFileSync(`data/output/${id}.json`, JSON.stringify(buildExportMap(rows), null, 2));
          try {
            const stat = statSync(`data/output/${id}.json`);
            const retentionDays = getRetentionDays(storage, 'artifactRetentionDays', 7);
            const now = Date.now();
            const taskRow = storage.db.prepare('SELECT name, display_name FROM tasks WHERE id=?').get(id) as any;
            storage.db.prepare('INSERT OR REPLACE INTO artifacts (id, task_id, task_name, file_name, file_path, kind, target_lang, size_bytes, source_file_name, created_at, expires_at, deleted_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)')
              .run(`artifact-${id}`, id, taskRow?.name ?? taskRow?.display_name ?? id, `${id}.json`, `data/output/${id}.json`, 'final', 'zh', stat.size, `${id}.json`, now, now + retentionDays * 86400000, null);
          } catch {}
        } catch {}
        // 完成后清理进程临时文件
        try {
          const { cleanupTaskFiles } = await import('../../application/task/cleanup.js');
          cleanupTaskFiles(id, true); // 保留导出文件，仅清理 pending entries 临时文件
        } catch {}
        const failedCnt = (storage.db.prepare("SELECT COUNT(*) c FROM queue WHERE task_id=? AND status='failed'").get(id) as any)?.c ?? 0;
        if (failedCnt > 0) {
          storage.db.prepare('UPDATE tasks SET status=?, updated_at=? WHERE id=?').run('failed', Date.now(), id);
          broadcast({ type: 'task-failed', id, error: `${failedCnt} entries failed` });
        } else {
          storage.db.prepare('UPDATE tasks SET status=?, updated_at=? WHERE id=?').run('done', Date.now(), id);
          broadcast({ type: 'task-done', id });
        }
        }
      } catch (e: any) {
        storage.db.prepare('UPDATE tasks SET status=?, updated_at=? WHERE id=?').run('failed', Date.now(), id);
        broadcast({ type: 'task-failed', id, error: String(e?.message ?? e) });
      } finally {
        runningTasks.delete(id);
      }
    })();
    return { ok: true, id };
  });

  // 大文件导入：从服务器本地文件创建任务（JSON 数组或纯文本按行切分）

  registerNodesRoutes({ app, storage, sanitizeName });

  // 批量删除低频候选术语：仅 kind=candidate 且 count<=maxCount，按 scope（global/任务id/all）限定。
  // 注册在 /glossary/:term 之前，避免参数路由捕获 batch-delete。
  app.post('/glossary/batch-delete', async (req: any) => {
    const body = req.body as any;
    const maxCount = Number(body?.maxCount ?? body?.max_count);
    if (!Number.isFinite(maxCount) || maxCount < 0) return { ok: false, error: 'maxCount 无效' };
    const scope = body?.scope ?? body?.taskId ?? body?.task_id;
    const where: string[] = ["kind='candidate'", 'COALESCE(count,1)<=?', "(source IS NULL OR source<>'manual')"];
    const params: any[] = [Math.floor(maxCount)];
    if (scope === 'global' || scope === '') where.push("(task_id IS NULL OR task_id='')");
    else if (scope && scope !== 'all') { where.push('task_id=?'); params.push(String(scope)); }
    const info = storage.db.prepare(`DELETE FROM glossary WHERE ${where.join(' AND ')}`).run(...params) as any;
    const deleted = info?.changes ?? 0;
    if (deleted) log.info({ deleted, maxCount, scope: scope ?? 'all' }, 'glossary batch delete by count');
    return { ok: true, deleted, maxCount };
  });

  app.post('/glossary/:term', async (req: any) => {
    const { term } = req.params;
    const body = req.body as any;
    const taskId = body?.taskId ?? body?.task_id ?? null;
    const taskIdNorm = taskId ? String(taskId) : '';
    const g = storage.db.prepare('SELECT kind, target FROM glossary WHERE term=? AND task_id=?').get(term, taskIdNorm) as any;
    const kind = body?.kind ?? g?.kind ?? 'candidate';
    const target = body?.target !== undefined ? body.target : (g?.target ?? null);
    // 保留原文类型不保存译文（选择保留原文时删除对应译文）
    const finalTarget = kind === 'keep' ? null : target;
    const sourceIn = body?.source === 'manual' ? 'manual' : 'extracted';
    storage.db.prepare(`INSERT INTO glossary (term, kind, target, task_id, retranslate, count, created_at, source) VALUES (?,?,?,?,?,?,?,?)
      ON CONFLICT(term, task_id) DO UPDATE SET kind=excluded.kind, target=excluded.target, retranslate=excluded.retranslate, count=excluded.count, source=CASE WHEN excluded.source='manual' THEN 'manual' ELSE glossary.source END`).run(term, kind, finalTarget, taskIdNorm, body?.retranslate ? 1 : 0, body?.count ?? 1, Date.now(), sourceIn);
    return { ok: true };
  });
  app.post('/glossary/:term/translate', async (req: any) => {
    const { term } = req.params;
    const body = req.body as any;
    const taskId = body?.taskId ?? body?.task_id ?? null;
    const nodeId = body?.nodeId ?? body?.node_id ?? null;
    const taskIdNormTr = taskId ? String(taskId) : '';
    const g = storage.db.prepare('SELECT kind, target FROM glossary WHERE term=? AND task_id=?').get(term, taskIdNormTr) as any;
    const kind = g?.kind ?? 'candidate';
    const target = g?.target ?? term;
    // 找出包含该术语的词条
    const tasks = taskId ? [taskId] : (storage.db.prepare('SELECT id FROM tasks').all() as any[]).map((x:any)=>x.id);
    let count = 0;
    for (const tid of tasks) {
      const rows = storage.db.prepare('SELECT idx, source, target, ok FROM ledger WHERE task_id=?').all(tid) as any[];
      for (const r of rows) {
        if (!r.source || !r.source.includes(term)) continue;
        // 标记需重译
        storage.db.prepare('UPDATE ledger SET retranslate=1, retranslated=0 WHERE task_id=? AND idx=?').run(tid, r.idx);
        // 重新入队（若未在队列）
        try { storage.db.prepare('INSERT OR IGNORE INTO queue (task_id, idx, source_hash, status, preferred_node, priority) VALUES (?,?,?,?,?,?)').run(tid, r.idx, createHash('sha256').update(r.source).digest('hex'), 'pending', nodeId, 1); } catch {}
        // 若已存在队列行，重置为 pending 并提升优先级、更新节点
        try { storage.db.prepare("UPDATE queue SET status='pending', preferred_node=?, priority=1 WHERE task_id=? AND idx=?").run(nodeId, tid, r.idx); } catch {}
        count++;
      }
      // 将任务状态置为 pending，便于重新运行
      try { storage.db.prepare("UPDATE tasks SET status='pending', updated_at=? WHERE id=? AND status IN ('done','running','pending_delete')").run(Date.now(), tid); } catch {}
    }
    broadcast({ type: 'glossary-translated', term, kind, target, count });
    return { ok: true, term, kind, target, affected: count };
  });

  app.post('/glossary/:term/translate-single', async (req: any) => {
    const { term } = req.params;
    const body = req.body as any;
    const nodeId = body?.nodeId ?? body?.node_id ?? null;
    const adapterMap = new Map<string, any>([
      ['google-free', new (await import('../../infrastructure/nodes/free/google-node.js')).GoogleFreeNode()],
    ]);
    // lazy import all adapters like run loop
    try {
      const { GoogleFreeNode } = await import('../../infrastructure/nodes/free/google-node.js');
      const { GoogleInternalNode } = await import('../../infrastructure/nodes/free/google-internal-node.js');
      const { MyMemoryNode } = await import('../../infrastructure/nodes/free/mymemory-node.js');
      const { BingNode } = await import('../../infrastructure/nodes/free/bing-node.js');
      const { AlibabaNode } = await import('../../infrastructure/nodes/free/alibaba-node.js');
      const { LaraNode } = await import('../../infrastructure/nodes/free/lara-node.js');
      const { LingvanexNode } = await import('../../infrastructure/nodes/free/lingvanex-node.js');
      const { BilibiliNode } = await import('../../infrastructure/nodes/free/bilibili-node.js');
      const { LocalLlamaNode } = await import('../../infrastructure/nodes/local/llama-node.js');
      adapterMap.set('google-free', new GoogleFreeNode());
      adapterMap.set('google-internal', new GoogleInternalNode());
      adapterMap.set('mymemory', new MyMemoryNode());
      adapterMap.set('bing', new BingNode());
      adapterMap.set('alibaba', new AlibabaNode());
      adapterMap.set('lara', new LaraNode());
      adapterMap.set('lingvanex', new LingvanexNode());
      adapterMap.set('bilibili', new BilibiliNode());
      adapterMap.set('local-llama', new LocalLlamaNode());
    } catch {}
    const wanted = nodeId ? String(nodeId) : '';
    if (!wanted) {
      // 未指定节点：用全部已启用节点各译一次，收集候选供用户选择（不落库）
      let enabledIds: string[] = [];
      try {
        enabledIds = (storage.db.prepare('SELECT id FROM nodes WHERE enabled=1').all() as any[]).map((x: any) => String(x.id));
      } catch {}
      const ordered = enabledIds.filter((id) => adapterMap.has(id));
      const idsToTry = ordered.length ? ordered : [...adapterMap.keys()];
      const candidates: { nodeId: string; translated: string }[] = [];
      const seenText = new Set<string>();
      for (const nid of idsToTry) {
        const ad = adapterMap.get(nid);
        if (!ad) continue;
        try {
          const r = await ad.translate({ text: term, targetLang: 'zh-CN' });
          if (!r.ok) continue;
          const txt = (r.text ?? '').trim() || term;
          if (seenText.has(txt)) continue;
          seenText.add(txt);
          candidates.push({ nodeId: nid, translated: txt });
        } catch {}
      }
      if (!candidates.length) return { ok: false, error: 'no enabled node' };
      return { ok: true, needsSelection: true, candidates };
    }
    const adapter = adapterMap.get(wanted) ?? adapterMap.get('google-free');
    try {
      const r = await adapter.translate({ text: term, targetLang: 'zh-CN' });
      if (!r.ok) return { ok: false, error: r.error ?? 'translate failed' };
      const translated = (r.text ?? '').trim() || term;
      // 回填译文到所有范围（全局 + 各任务）的该术语行，不修改类型
      storage.db.prepare(`UPDATE glossary SET target=?, retranslate=0 WHERE term=?`).run(translated, term);
      // 若不存在任何行，则插入全局行
      const exists = storage.db.prepare('SELECT 1 FROM glossary WHERE term=? LIMIT 1').get(term);
      if (!exists) {
        storage.db.prepare(`INSERT INTO glossary (term, kind, target, task_id, retranslate, count, created_at, source) VALUES (?,?,?,?,?,?,?,?)`)
          .run(term, 'fixed', translated, '', 0, 1, Date.now(), 'extracted');
      }
      return { ok: true, translated, nodeId: wanted };
    } catch (e: any) {
      return { ok: false, error: String(e?.message ?? e) };
    }
  });

  app.post('/glossary/translate-all', async (req: any) => {
    const body = req.body as any;
    const nodeId = body?.nodeId ?? body?.node_id ?? null;
    const taskId = body?.taskId ?? body?.task_id ?? null;
    const scopeNorm = taskId ? String(taskId) : '';
    const rows = taskId
      ? storage.db.prepare('SELECT term, kind FROM glossary WHERE task_id=?').all(scopeNorm) as any[]
      : storage.db.prepare('SELECT term, kind FROM glossary').all() as any[];
    const adapterMap = new Map<string, any>();
    try {
      const { GoogleFreeNode } = await import('../../infrastructure/nodes/free/google-node.js');
      const { GoogleInternalNode } = await import('../../infrastructure/nodes/free/google-internal-node.js');
      const { MyMemoryNode } = await import('../../infrastructure/nodes/free/mymemory-node.js');
      const { BingNode } = await import('../../infrastructure/nodes/free/bing-node.js');
      const { AlibabaNode } = await import('../../infrastructure/nodes/free/alibaba-node.js');
      const { LaraNode } = await import('../../infrastructure/nodes/free/lara-node.js');
      const { LingvanexNode } = await import('../../infrastructure/nodes/free/lingvanex-node.js');
      const { BilibiliNode } = await import('../../infrastructure/nodes/free/bilibili-node.js');
      const { LocalLlamaNode } = await import('../../infrastructure/nodes/local/llama-node.js');
      adapterMap.set('google-free', new GoogleFreeNode());
      adapterMap.set('google-internal', new GoogleInternalNode());
      adapterMap.set('mymemory', new MyMemoryNode());
      adapterMap.set('bing', new BingNode());
      adapterMap.set('alibaba', new AlibabaNode());
      adapterMap.set('lara', new LaraNode());
      adapterMap.set('lingvanex', new LingvanexNode());
      adapterMap.set('bilibili', new BilibiliNode());
      adapterMap.set('local-llama', new LocalLlamaNode());
    } catch {}
    // 一键翻译使用默认调度策略（优先级/失败率轮换选节点，失败换下一个节点），不使用专属节点
    const sched = new Scheduler(DEFAULT_SCHEDULER_CONFIG);
    try {
      const dbNodes = storage.db.prepare('SELECT id, enabled, priority, max_chars, batch, adult, failure_count FROM nodes').all() as any[];
      const schedNodes = dbNodes
        .filter((n: any) => !!n.enabled)
        .map((n: any) => ({ id: n.id, enabled: true, maxChars: n.max_chars, maxConcurrent: 5, batch: !!n.batch, adult: !!n.adult, failureRate: (n.failure_count ?? 0) / 10, priority: n.priority ?? 0 }));
      sched.setNodes(schedNodes as any);
    } catch {}
    let okCount = 0, failCount = 0;
    const results: any[] = [];
    for (const r of rows) {
      try {
        let tr: any = null;
        const failedSet = new Set<string>();
        const maxAttempts = Math.max(1, adapterMap.size);
        for (let attempt = 0; attempt < maxAttempts; attempt++) {
          let pickedId = '';
          try { pickedId = sched.pickNode({ idx: 0, kind: 'plain', text: r.term } as any, failedSet)?.id ?? ''; } catch {}
          const ad = adapterMap.get(pickedId) ?? adapterMap.get('google-free');
          if (!ad) break;
          tr = await ad.translate({ text: r.term, targetLang: 'zh-CN' });
          if (tr && tr.ok) break;
          if (pickedId) failedSet.add(pickedId);
          if (!pickedId) break;
        }
        if (!tr) tr = { ok: false, error: 'no adapter' };
        if (tr.ok) {
          const translated = (tr.text ?? '').trim() || r.term;
          storage.db.prepare(`UPDATE glossary SET target=?, retranslate=0 WHERE term=? AND task_id=?`).run(translated, r.term, scopeNorm);
          okCount++;
          results.push({ term: r.term, ok: true, translated });
        } else {
          failCount++;
          results.push({ term: r.term, ok: false, error: tr.error });
        }
      } catch (e: any) {
        failCount++;
        results.push({ term: r.term, ok: false, error: String(e?.message ?? e) });
      }
    }
    return { ok: true, total: rows.length, okCount, failCount, results };
  });

  app.delete('/glossary/:term', async (req: any) => {
    const { term } = req.params;
    const taskId = (req.query?.taskId ?? req.body?.taskId ?? '') as string;
    const retranslateAffected = req.query?.retranslateAffected === '1' || (req.body && req.body.retranslateAffected === true);
    try {
      if (taskId) storage.db.prepare('DELETE FROM glossary WHERE term=? AND task_id=?').run(term, taskId);
      else storage.db.prepare('DELETE FROM glossary WHERE term=? AND (task_id IS NULL OR task_id=\'\')').run(term);
      if (retranslateAffected) {
        // 异步标记受影响词条：SQL 侧 LIKE 过滤 + 分片让出事件循环，避免大 ledger 全表同步扫描阻塞删除响应（此前删除卡顿主因）
        void (async () => {
          try {
            const like = '%' + String(term).replace(/([%_\\])/g, '\\$1') + '%';
            const targets = taskId
              ? storage.db.prepare("SELECT task_id, idx FROM ledger WHERE task_id=? AND source LIKE ? ESCAPE '\\'").all(taskId, like) as any[]
              : storage.db.prepare("SELECT task_id, idx FROM ledger WHERE source LIKE ? ESCAPE '\\'").all(like) as any[];
            let marked = 0;
            const upd = storage.db.prepare('UPDATE ledger SET retranslate=1, retranslated=0 WHERE task_id=? AND idx=?');
            for (let i = 0; i < targets.length; i += 500) {
              const batch = targets.slice(i, i + 500);
              runInTransaction(() => { for (const r of batch) { upd.run(r.task_id, r.idx); marked++; } });
              await yieldToLoop();
            }
            log.info({ term, marked }, 'async glossary retranslate marking done');
            broadcast({ type: 'glossary-retranslate-done', term, count: marked });
          } catch (e: any) {
            log.warn({ term, error: String(e?.message ?? e) }, 'async glossary retranslate marking failed');
          }
        })();
        return { ok: true, async: true };
      }
      return { ok: true };
    } catch (e: any) { return { ok: false, error: String(e?.message ?? e) }; }
  });
  app.post('/glossary/:term/retranslate-affected', async (req: any) => {
    const { term } = req.params;
    const taskId = (req.query?.taskId ?? req.body?.taskId ?? '') as string;
    try {
      const rows = taskId
        ? storage.db.prepare('SELECT task_id, idx, source, target, channel FROM ledger WHERE task_id=?').all(taskId) as any[]
        : storage.db.prepare('SELECT task_id, idx, source, target, channel FROM ledger').all() as any[];
      let n = 0;
      for (const r of rows) {
        if (r.channel === 'no-translation') continue;
        if (r.target && String(r.target).includes(term)) continue;
        if (r.source && String(r.source).includes(term)) {
          storage.db.prepare('UPDATE ledger SET retranslate=1, retranslated=0 WHERE task_id=? AND idx=?').run(r.task_id, r.idx);
          n++;
        }
      }
      return { ok: true, affected: n };
    } catch (e: any) { return { ok: false, error: String(e?.message ?? e) }; }
  });
  registerLedgerRoutes({ app, storage });


  registerOpsRoutes({ app, storage, sanitizeName, safeOutputPath, setSetting, getRetentionDays, getEntryConcurrency });



  app.get('/glossary', async (req: any) => {
    try {
      const q = (req?.query ?? {}) as Record<string, unknown>;
      const scope = q.scope === undefined ? 'all' : String(q.scope);
      const kind = q.kind === undefined ? 'all' : String(q.kind);
      const pageSize = Math.min(200, Math.max(1, Number.parseInt(String(q.pageSize ?? '10'), 10) || 10));
      const page = Math.max(1, Number.parseInt(String(q.page), 10) || 1);
      const where: string[] = [];
      const params: any[] = [];
      if (scope === 'global') where.push("(task_id IS NULL OR task_id='')");
      else if (scope !== 'all' && scope !== '') { where.push('task_id=?'); params.push(scope); }
      if (kind !== 'all' && kind !== '') { where.push('kind=?'); params.push(kind); }
      const whereSql = where.length ? ` WHERE ${where.join(' AND ')}` : '';
      // 全部范围按术语去重：同一术语在多个任务各有一行时只展示一行（全局行优先，其次频次最高任务行，count 求和）；
      // 同时过滤已删除任务残留的孤儿术语行（task_id 指向不存在任务）
      if (scope === 'all' || scope === '') {
        const orphanCond = "(task_id IS NULL OR task_id='' OR EXISTS (SELECT 1 FROM tasks t WHERE t.id = glossary.task_id))";
        const effWhere = whereSql ? `${whereSql} AND ${orphanCond}` : ` WHERE ${orphanCond}`;
        const allRows = storage.db.prepare(`SELECT * FROM glossary${effWhere}`).all(...params) as any[];
        const byTerm = new Map<string, any>();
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
        const total = deduped.length;
        return { rows: deduped.slice((page - 1) * pageSize, page * pageSize), total, page, pageSize, totalPages: Math.max(1, Math.ceil(total / pageSize)) };
      }
      const total = (storage.db.prepare(`SELECT COUNT(*) c FROM glossary${whereSql}`).get(...params) as any)?.c ?? 0;
      const rows = storage.db.prepare(`SELECT * FROM glossary${whereSql} ORDER BY COALESCE(count,1) DESC, term ASC, task_id ASC LIMIT ? OFFSET ?`).all(...params, pageSize, (page - 1) * pageSize);
      return { rows, total, page, pageSize, totalPages: Math.max(1, Math.ceil(total / pageSize)) };
    } catch { return { rows: [], total: 0, page: 1, pageSize: 10, totalPages: 1 }; }
  });

  return { broadcast, importingTasks, whenImportSettled };
}
