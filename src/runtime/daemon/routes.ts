/**
 * 守护进程 HTTP/WebSocket 路由注册：任务、节点、术语、审计、日志、调试、鉴权、代理相关路由。
 */

import Fastify from 'fastify';
import { childLogger } from '../../infrastructure/logging/logger.js';
const log = childLogger('daemon');
import { readFileSync, writeFileSync, existsSync, mkdirSync, appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { createProxyPool } from '../../application/proxy/proxy-pool.js';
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
import { createHash } from 'node:crypto';

export interface RouteContext {
  broadcast: (msg: any) => void;
}

/**
 * 注册所有业务路由。
 * @param app Fastify 实例。
 * @param storage 存储层实例。
 * @returns 路由上下文（含 broadcast）。
 */
export function registerRoutes(app: any, storage: any): RouteContext {
  const wsClients = new Set<any>();
  const broadcast = (msg: any) => {
    const data = JSON.stringify(msg);
    for (const s of wsClients) { try { s.send(data); } catch {} }
  };

  // 代理池（多 IP）：Clash 订阅导入、健康检查、轮换选取（持久化到 SQLite：proxy_endpoints / proxy_subscriptions / proxy_settings）
  const proxyPool = createProxyPool(process.env.PROXY_ENABLED === 'true');
  // 启动时从数据库恢复已保存的代理配置
  try {
    const enabledRow = storage.db.prepare("SELECT value FROM proxy_settings WHERE key='enabled'").get() as any;
    if (enabledRow) proxyPool.enabled = enabledRow.value === '1';
    const mpRow = storage.db.prepare("SELECT value FROM proxy_settings WHERE key='max_parallel'").get() as any;
    if (mpRow) proxyPool.maxParallel = Number(mpRow.value) || 3;
    const maRow = storage.db.prepare("SELECT value FROM proxy_settings WHERE key='max_active'").get() as any;
    if (maRow) proxyPool.maxActive = Number(maRow.value) || 10;
    const rows = storage.db.prepare('SELECT * FROM proxy_endpoints').all() as any[];
    for (const r of rows) proxyPool.endpoints.push({
      id: r.id, host: r.host, port: r.port, protocol: r.protocol,
      healthy: !!r.healthy, latency: r.latency, lastCheck: r.last_check,
      failCount: r.fail_count, active: !!r.active,
    });
    // 端点加载完成后重新应用上限，裁剪超限的激活节点
    proxyPool.maxActive = proxyPool.maxActive;
    const subs = storage.db.prepare('SELECT url FROM proxy_subscriptions').all() as any[];
    for (const s of subs) proxyPool.addSubscription(s.url);
    // 一次性迁移：旧 proxy.json → 数据库
    try {
      const proxyFile = join(process.cwd(), 'data', 'proxy.json');
      if (proxyPool.endpoints.length === 0 && proxyPool.subscriptions.length === 0 && existsSync(proxyFile)) {
        const saved = JSON.parse(readFileSync(proxyFile, 'utf8'));
        if (saved && typeof saved === 'object') {
          if (Array.isArray(saved.endpoints)) for (const e of saved.endpoints) proxyPool.endpoints.push(e);
          if (Array.isArray(saved.subscriptions)) for (const u of saved.subscriptions) proxyPool.addSubscription(u);
          else if (saved.subscriptionUrl) proxyPool.addSubscription(saved.subscriptionUrl);
          if (saved.enabled !== undefined) proxyPool.enabled = !!saved.enabled;
          saveProxy();
        }
      }
    } catch {}
  } catch {}
  function saveProxy() {
    try {
      const db = storage.db;
      db.exec('DELETE FROM proxy_endpoints; DELETE FROM proxy_subscriptions; DELETE FROM proxy_settings;');
      const insEp = db.prepare('INSERT INTO proxy_endpoints (id,host,port,protocol,healthy,latency,last_check,fail_count,active) VALUES (?,?,?,?,?,?,?,?,?)');
      for (const e of proxyPool.endpoints) insEp.run(e.id, e.host, e.port, e.protocol, e.healthy ? 1 : 0, e.latency, e.lastCheck, e.failCount, e.active ? 1 : 0);
      const insSub = db.prepare('INSERT INTO proxy_subscriptions (url) VALUES (?)');
      for (const u of proxyPool.subscriptions) insSub.run(u);
      db.prepare("INSERT INTO proxy_settings (key,value) VALUES ('enabled',?)").run(proxyPool.enabled ? '1' : '0');
       db.prepare("INSERT INTO proxy_settings (key,value) VALUES ('max_parallel',?)").run(String(proxyPool.maxParallel));
       db.prepare("INSERT INTO proxy_settings (key,value) VALUES ('max_active',?)").run(String(proxyPool.maxActive));
    } catch {}
  };
  const proxyLog = (msg: string) => { try { appendFileSync(join(process.cwd(), 'data', 'daemon.log'), `[${new Date().toISOString()}] [proxy] ${msg}\n`); } catch {} };
  // 备选池定时 ping（每 2 分钟），仅在代理启用时执行
  setInterval(async () => {
    if (!proxyPool.enabled) return;
    try {
      await proxyPool.healthCheck();
      saveProxy();
      const healthy = proxyPool.endpoints.filter(e => e.healthy).length;
      const active = proxyPool.endpoints.filter(e => e.active).length;
      proxyLog(`auto-ping: ${healthy}/${proxyPool.endpoints.length} healthy, active ${active}/${proxyPool.maxActive}`);
    } catch (e: any) {
      proxyLog(`auto-ping failed: ${e?.message ?? e}`);
    }
  }, 2 * 60 * 1000);
  const fetchSubscription = async (url: string) => {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const text = await res.text();
    const n = proxyPool.importFromClashYaml(text);
    proxyPool.addSubscription(url);
    saveProxy();
    return n;
  };
  app.get('/proxy', async () => ({ enabled: proxyPool.enabled, maxParallel: proxyPool.maxParallel, endpoints: proxyPool.endpoints, subscriptions: proxyPool.subscriptions }));
  app.post('/proxy/enabled', async (req: any) => {
    const body = req.body as any;
    proxyPool.enabled = !!body?.enabled;
    saveProxy();
    proxyLog(`proxy ${proxyPool.enabled ? 'enabled' : 'disabled'}`);
    return { enabled: proxyPool.enabled };
  });
  app.post('/proxy/max-parallel', async (req: any) => {
    const body = req.body as any;
    const v = Number(body?.maxParallel);
    if (!Number.isFinite(v) || v < 1) return { error: 'invalid maxParallel' };
    proxyPool.maxParallel = v;
    saveProxy();
    proxyLog(`proxy maxParallel set to ${proxyPool.maxParallel}`);
    return { maxParallel: proxyPool.maxParallel };
  });
  app.post('/proxy/max-active', async (req: any) => {
    const body = req.body as any;
    const v = Number(body?.maxActive);
    if (!Number.isFinite(v) || v < 1) return { error: 'invalid maxActive' };
    proxyPool.maxActive = v;
    // 立即动态调整备选池
    try { await proxyPool.healthCheck(); } catch {}
    saveProxy();
    proxyLog(`proxy maxActive set to ${proxyPool.maxActive}`);
    return { maxActive: proxyPool.maxActive };
  });
  app.post('/proxy/import', async (req: any) => {
    const body = req.body as any;
    const n = proxyPool.importFromClashYaml(body?.yaml ?? '');
    saveProxy();
    proxyLog(`imported ${n} endpoints from YAML (total ${proxyPool.endpoints.length})`);
    return { imported: n, total: proxyPool.endpoints.length };
  });
  app.post('/proxy/import-url', async (req: any) => {
    const body = req.body as any;
    const url = body?.url;
    if (!url) return { error: 'url required' };
    try {
      const n = await fetchSubscription(url);
      proxyLog(`imported ${n} endpoints from URL ${url} (total ${proxyPool.endpoints.length})`);
      return { imported: n, total: proxyPool.endpoints.length };
    } catch (e: any) {
      proxyLog(`import-url failed: ${e?.message ?? e}`);
      return { error: String(e?.message ?? e) };
    }
  });
  app.post('/proxy/remove-subscription', async (req: any) => {
    const body = req.body as any;
    const url = body?.url;
    if (!url) return { error: 'url required' };
    proxyPool.removeSubscription(url);
    saveProxy();
    proxyLog(`removed subscription ${url}`);
    return { subscriptions: proxyPool.subscriptions };
  });
  app.post('/proxy/refresh', async () => {
    if (proxyPool.subscriptions.length === 0) return { error: 'no subscription url saved' };
    try {
      const n = await proxyPool.refreshAll();
      proxyLog(`refreshed all subscriptions: imported ${n} (total ${proxyPool.endpoints.length})`);
      return { imported: n, total: proxyPool.endpoints.length };
    } catch (e: any) {
      proxyLog(`refresh failed: ${e?.message ?? e}`);
      return { error: String(e?.message ?? e) };
    }
  });
  app.post('/proxy/health', async () => {
    await proxyPool.healthCheck();
    saveProxy();
    const healthy = proxyPool.endpoints.filter(e => e.healthy).length;
    proxyLog(`health check: ${healthy}/${proxyPool.endpoints.length} healthy`);
    return { endpoints: proxyPool.endpoints };
  });
  app.post('/proxy/delete-endpoint', async (req: any) => {
    const body = req.body as any;
    if (!body?.id) return { error: 'id required' };
    proxyPool.deleteEndpoint(body.id);
    saveProxy();
    proxyLog(`deleted endpoint ${body.id}`);
    return { total: proxyPool.endpoints.length };
  });
  app.post('/proxy/set-active', async (req: any) => {
    const body = req.body as any;
    if (!body?.id) return { error: 'id required' };
    const ok = proxyPool.setActive(body.id, !!body.active);
    if (!ok) return { error: 'active pool full (max 10)' };
    saveProxy();
    proxyLog(`endpoint ${body.id} active=${!!body.active}`);
    return { ok: true };
  });
  app.post('/proxy/pick', async () => {
    const ep = proxyPool.pick();
    return { endpoint: ep ?? null };
  });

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

  app.get('/tasks', async () => {
    const tasks = storage.db.prepare('SELECT * FROM tasks').all() as any[];
    return tasks.map((t: any) => {
      const total = (storage.db.prepare('SELECT COUNT(*) AS c FROM ledger WHERE task_id=?').get(t.id) as any)?.c ?? 0;
      const done = (storage.db.prepare("SELECT COUNT(*) AS c FROM ledger WHERE task_id=? AND ok=1 AND target IS NOT NULL AND target != ''").get(t.id) as any)?.c ?? 0;
      return { ...t, progress: total ? `${done}/${total}` : '0/0' };
    });
  });

  app.get('/tasks/:id/export', async (req: any, reply: any) => {
    const { id } = req.params;
    const rows = storage.db.prepare('SELECT idx, source_hash, target, ok, channel FROM ledger WHERE task_id=? ORDER BY idx').all(id) as any[];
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
    const exported = rows.filter((r: any) => r.target && r.ok).map((r: any) => ({ ...r, target: resolveTarget(r.idx, r.target) }));
    try {
      mkdirSync('data/output', { recursive: true });
      writeFileSync(`data/output/${id}.json`, JSON.stringify(exported, null, 2));
    } catch {}
    try {
      reply.header('Content-Type', 'application/json');
      reply.header('Content-Disposition', `attachment; filename="${id}.json"`);
    } catch {}
    return exported;
  });

  app.get('/tasks/:id/progress', async (req: any) => {
    const { id } = req.params;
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
    return { stage, data, done, total };
  });

  app.post('/tasks/:id/retry-failed', async (req: any) => {
    const { id } = req.params;
    const cur = storage.db.prepare('SELECT status FROM tasks WHERE id=?').get(id) as any;
    if (!cur) return { ok: false, error: 'not found' };
    if (runningTasks.has(id)) return { ok: false, error: 'already running' };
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
    const { id } = req.params;
    const cur = storage.db.prepare('SELECT status FROM tasks WHERE id=?').get(id) as any;
    if (!cur) return { ok: false, error: 'not found' };
    if (runningTasks.has(id)) return { ok: false, error: 'already running' };
    const rows = storage.db.prepare("SELECT idx, target, node_id FROM ledger WHERE task_id=? AND retranslate=1").all(id) as any[];
    const idxs = rows.map((r: any) => r.idx);
    if (idxs.length === 0) return { ok: true, count: 0, message: 'no marked entries' };
    for (const r of rows) {
      // 旧译文已在上一轮运行中保存为版本，此处不再重复保存，避免冗余版本
      // 保留 source 字段，仅重置 target，避免原文丢失
      storage.db.prepare("UPDATE queue SET status='pending', failed_source=NULL WHERE task_id=? AND idx=?").run(id, r.idx);
      // 保留原译文，仅重置重译标记；新译文成功后由 run loop 覆盖
      try { storage.db.prepare('UPDATE ledger SET retranslate=1, retranslated=0 WHERE task_id=? AND idx=?').run(id, r.idx); } catch {}
    }
    storage.db.prepare('UPDATE tasks SET status=?, updated_at=? WHERE id=?').run('pending', Date.now(), id);
    broadcast({ type: 'task-retranslate', id, count: idxs.length });
    return { ok: true, count: idxs.length };
  });

  // 版本管理：列出任务各词条的翻译版本（前后对比）
  app.get('/tasks/:id/versions', async (req: any) => {
    const { id } = req.params;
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
        retranslated: !!r.retranslated || vs.length >= 2,
        versions: vs,
        selectedVersionId: selected ? selected.id : null,
        selectedTarget: selected ? selected.target : r.target,
      };
    });
    // 重译词条管理：仅返回需重译或已有重译版本（>=2）的词条
    if (managed) {
      entries = entries.filter((e: any) => e.retranslate || (Array.isArray(e.versions) && e.versions.length >= 2));
    }
    return { entries };
  });

  // 选择某个版本：替换当前译文、删除其他版本、去掉需重译标识
  app.post('/tasks/:id/versions/:versionId/select', async (req: any) => {
    const { id, versionId } = req.params;
    const v = storage.db.prepare('SELECT idx, target FROM entry_versions WHERE id=? AND task_id=?').get(Number(versionId), id) as any;
    if (!v) return { ok: false, error: 'version not found' };
    // 替换当前译文为选中版本，并去掉需重译标识；保留已重译标记
    storage.db.prepare('UPDATE ledger SET target=?, retranslate=0, retranslated=1 WHERE task_id=? AND idx=?').run(v.target, id, v.idx);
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
    const { id } = req.params;
    const cur = storage.db.prepare('SELECT status FROM tasks WHERE id=?').get(id) as any;
    if (cur?.status === 'pending_delete') return { ok: false, error: 'already pending delete' };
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
    const rows = storage.db.prepare('SELECT idx, source_hash, target, ok FROM ledger WHERE task_id=?').all(id) as any[];
    const resolveTargetDel = (idx: number, fallback: string) => {
      try {
        const sel = storage.db.prepare('SELECT target FROM entry_versions WHERE task_id=? AND idx=? AND selected=1 ORDER BY created_at DESC LIMIT 1').get(id, idx) as any;
        if (sel?.target) return sel.target;
        const latest = storage.db.prepare('SELECT target FROM entry_versions WHERE task_id=? AND idx=? ORDER BY created_at DESC LIMIT 1').get(id, idx) as any;
        if (latest?.target) return latest.target;
      } catch {}
      return fallback;
    };
    const exported = rows.filter((r: any) => r.target && r.ok).map((r: any) => ({ ...r, target: resolveTargetDel(r.idx, r.target) }));
    try {
      const fs = await import('node:fs');
      fs.mkdirSync('data/output', { recursive: true });
      fs.writeFileSync(`data/output/${id}.json`, JSON.stringify(exported, null, 2));
    } catch {}
    // 延迟删除：先导出，标记待删除时间点，由后台清理任务实际删除
    const deleteAfter = Date.now() + 5 * 60 * 1000;
    storage.db.prepare('UPDATE tasks SET status=?, updated_at=?, delete_after=? WHERE id=?').run('pending_delete', Date.now(), deleteAfter, id);
    broadcast({ type: 'task-pending-delete', id, deleteAfter });
    return { ok: true, exported: exported.length, deleteAfter };
  });

  for (const action of ['pause', 'resume', 'cancel']) {
    app.post(`/tasks/:id/${action}`, async (req: any) => {
      const { id } = req.params;
      const status = action === 'pause' ? 'paused' : action === 'cancel' ? 'cancelled' : 'running';
      storage.db.prepare('UPDATE tasks SET status=?, updated_at=? WHERE id=?').run(status, Date.now(), id);
      broadcast({ type: `task-${action}`, id });
      return { ok: true };
    });
  }

  const runningTasks = new Set<string>();
  app.post('/tasks', async (req: any) => {
    const body = req.body as any;
    const id = `task-${Date.now()}`;
    storage.db.prepare('INSERT INTO tasks (id, profile, status, created_at, updated_at) VALUES (?,?,?,?,?)')
      .run(id, body?.profile ?? 'default', 'pending', Date.now(), Date.now());
    const rawEntries = Array.isArray(body?.entries) ? body.entries : [];
    // 过滤空/空白词条，避免空词条进入翻译流程
    let entries = rawEntries.filter((e: any) => typeof e?.source === 'string' && e.source.trim().length > 0);
    // 基于已翻译文本场景：词条已含 target，跳过术语分析
    const skipTerm = body?.skipTermAnalysis === true || entries.every((e: any) => !!e?.target);
    if (!skipTerm) {
      try {
        const { processTerms } = await import('../../application/term/term-normalizer.js');
        const candidates = processTerms(entries.map((e: any) => e.source), 0);
        // 术语自动生成译文开关（config/default.json: termAutoTranslate）
        let __autoTranslate = false;
        try { const cfg = (globalThis as any).__config ?? {}; __autoTranslate = cfg.termAutoTranslate === true; } catch {}
        // 从配置文件读取
        try { const fs = await import('node:fs'); const cfg = JSON.parse(fs.readFileSync('config/default.json','utf-8')); __autoTranslate = cfg.termAutoTranslate === true; } catch {}
        for (const c of candidates.slice(0, 50)) {
          // 复用已有术语译文（按归一化键匹配）
          let __et: string | null = null;
          try { const __r = storage.db.prepare("SELECT target FROM glossary WHERE (term=? OR term=?) AND target IS NOT NULL AND target <> '' ORDER BY (task_id IS NULL OR task_id='') DESC, created_at DESC LIMIT 1").get(c.term, c.normalizedKey) as any; if (__r?.target) __et = __r.target; } catch {}
          // 术语自动生成译文：开关开启且无译文时，调用翻译节点生成
          if (__autoTranslate && !__et) {
            try {
              const nodes = storage.db.prepare('SELECT * FROM nodes WHERE enabled=1 LIMIT 1').all() as any[];
              if (nodes.length) {
                const n = nodes[0];
                // 简单调用：直接用 fetch 翻译（复用 google-free 逻辑）
                const url = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=zh-CN&dt=t&q=${encodeURIComponent(c.term)}`;
                const r = await fetch(url);
                const j = await r.json();
                if (Array.isArray(j) && Array.isArray(j[0])) {
                  __et = j[0].map((x: any) => x[0]).join('');
                }
              }
            } catch {}
          }
          storage.db.prepare(`INSERT OR IGNORE INTO glossary (term, kind, target, task_id, retranslate, count, created_at, normalized_key) VALUES (?,?,?,?,?,?,?,?)`)
            .run(c.term, c.kind, __et, id, 0, c.count, Date.now(), c.normalizedKey);
        }
        log.info({ taskId: id, candidateCount: candidates.length, terms: candidates.map((c: any) => c.term) }, 'term extraction done');
      } catch (e: any) {
        log.warn({ taskId: id, error: String(e?.message ?? e) }, 'term extraction failed');
      }
    }
    // 增量：基于已有任务复用已翻译词条
    const baseTaskId = body?.baseTaskId ?? body?.base_task_id;
    if (baseTaskId && entries.length) {
      try {
        const oldRows = storage.db.prepare('SELECT idx, source_hash, target, ok FROM ledger WHERE task_id=?').all(baseTaskId) as any[];
        const oldEntries = oldRows.map((r: any) => ({ idx: r.idx, source: '', sourceHash: r.source_hash, target: r.ok ? r.target : undefined }));
        const newEntries = entries.map((e: any, i: number) => ({ idx: e.idx ?? i, source: e.source, sourceHash: e.sourceHash ?? createHash('sha256').update(e.source).digest('hex'), target: undefined }));
        // 动态导入 matcher
        const { matchIncremental } = await import('../../application/incremental/matcher.js');
        const res = matchIncremental(oldEntries as any, newEntries as any);
        // 复用的词条直接写入新任务台账
        for (const r of res.reused) {
          storage.db.prepare('INSERT OR REPLACE INTO ledger (task_id, idx, source_hash, source, target, channel, node_id, attempts, ok, error, duration_ms, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)')
            .run(id, r.idx, r.sourceHash, null, r.target ?? null, 'reused', null, 0, 1, null, 0, Date.now());
        }
        entries = res.toTranslate.map((e: any) => ({ ...e, source: newEntries.find((n: any) => n.idx === e.idx)?.source ?? e.source }));
      } catch {}
    }
    // 基于已翻译文本场景：已有 target 的词条直接写入台账，不入队
    const importedEntries = entries.filter((e: any) => !!e?.target);
    const pendingEntries = entries.filter((e: any) => !e?.target);
    for (const e of importedEntries) {
      const h = e.sourceHash ?? (e.source ? createHash('sha256').update(e.source).digest('hex') : String(e.idx ?? 0));
      try {
        storage.db.prepare('INSERT OR REPLACE INTO ledger (task_id, idx, source_hash, source, target, channel, node_id, attempts, ok, error, duration_ms, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)')
          .run(id, e.idx ?? 0, h, e.source ?? null, e.target, 'imported', null, 0, 1, null, 0, Date.now());
      } catch {}
    }
    if (pendingEntries.length === 0) {
      storage.db.prepare('UPDATE tasks SET status=?, updated_at=? WHERE id=?').run('done', Date.now(), id);
    }
    if (pendingEntries.length) {
      try {
        mkdirSync('data/tasks', { recursive: true });
        writeFileSync(`data/tasks/${id}.json`, JSON.stringify(pendingEntries));
      } catch {}
      // 同时将待翻译词条写入 ledger（source 非空），保证 run 循环能从 DB 读取源文本
      for (const e of pendingEntries) {
        const h = e.sourceHash ?? (e.source ? createHash('sha256').update(e.source).digest('hex') : String(e.idx ?? 0));
        try {
          storage.db.prepare('INSERT OR REPLACE INTO ledger (task_id, idx, source_hash, source, target, channel, node_id, attempts, ok, error, duration_ms, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)')
            .run(id, e.idx ?? 0, h, e.source ?? null, null, 'pending', null, 0, 0, null, 0, Date.now());
        } catch {}
      }
      const q = createQueueService(storage.db);
      q.enqueueAll(id, pendingEntries.map((e: any) => ({ idx: e.idx ?? 0, sourceHash: e.sourceHash ?? (e.source ? createHash('sha256').update(e.source).digest('hex') : String(e.idx ?? 0)) })));
    }
    broadcast({ type: 'task-created', id });
    return { id };
  });

  app.post('/tasks/:id/run', async (req: any) => {
    const { id } = req.params;
    const body = req.body as any;
    const targetLang = body?.targetLang ?? 'zh-CN';
    if (runningTasks.has(id)) return { ok: false, error: 'already running' };
    runningTasks.add(id);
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
          .map(n => ({ id: n.id, enabled: true, maxChars: n.max_chars, batch: !!n.batch, adult: !!n.adult, failureRate: (n.failure_count ?? 0) / 10, priority: n.priority ?? 0 }));
        sched.setNodes(schedNodes);
        // 批量合并翻译：累积条目至节点 maxChars 的 ~80%，合并为一次请求
        const TARGET_RATIO = 0.8;
        const processOne = async (batch: { idx: number; sourceHash: string; preferredNode: string | null; text: string }[]) => {
          if (batch.length === 0) return;
          const firstText = batch[0]!.text;
          const item = { idx: batch[0]!.idx, kind: 'plain' as const, text: firstText };
          const failedSources = new Set<string>();
          let nodeId = batch[0]!.preferredNode || '';
          if (!nodeId) {
            const picked = sched.pickNode(item, failedSources);
            nodeId = picked?.id ?? 'google-free';
          }
           const combinedText = batch.map(b => b.text).join('\n');
           log.debug({ taskId: id, batchSize: batch.length, nodeId, chars: combinedText.length }, 'translating batch');
           const t0 = Date.now();
           let results: { ok: boolean; text: string; error?: string }[] = [];
           let attempts = 0;
           while (attempts < 3) {
             attempts++;
             const node = schedNodes.find(n => n.id === nodeId) as any;
             const adapter = (adapterMap.get(nodeId) ?? new GoogleFreeNode()) as any;
             const supportsBatch = !!node?.batch && batch.length > 1;
             results = [];
             if (supportsBatch) {
               const r = await adapter.translate({ text: combinedText, targetLang });
               const parts = (r.text ?? '').split('\n');
               if (parts.length === batch.length) {
                 results = parts.map((p: string) => ({ ok: r.ok && (p ?? '').trim().length > 0, text: p, error: r.error }));
               } else {
                 for (const b of batch) {
                   const rr = await adapter.translate({ text: b.text, targetLang });
                   results.push({ ok: rr.ok, text: rr.text ?? '', error: rr.error });
                 }
               }
               if (!r.ok && results.every(x => !x.ok)) {
                 try { storage.db.prepare('UPDATE nodes SET failure_count = failure_count + 1 WHERE id=?').run(nodeId); } catch {}
                 sched.recordFailure(nodeId, r.error ?? 'empty');
                 failedSources.add(nodeId);
                 const next = sched.pickNode(item, failedSources);
                 if (next) { nodeId = next.id; continue; }
                 else break;
               } else {
                 try { storage.db.prepare('UPDATE nodes SET failure_count = 0 WHERE id=?').run(nodeId); } catch {}
                 sched.recordSuccess(nodeId);
                 break;
               }
             } else {
               let allFailed = true;
               for (const b of batch) {
                 const r = await adapter.translate({ text: b.text, targetLang });
                 results.push({ ok: r.ok, text: r.text ?? '', error: r.error });
                 if (r.ok) allFailed = false;
                 if (!r.ok) { try { storage.db.prepare('UPDATE nodes SET failure_count = failure_count + 1 WHERE id=?').run(nodeId); } catch {} }
                 else { try { storage.db.prepare('UPDATE nodes SET failure_count = 0 WHERE id=?').run(nodeId); } catch {} }
               }
               if (allFailed) {
                 sched.recordFailure(nodeId, results[0]?.error ?? 'empty');
                 failedSources.add(nodeId);
                 const next = sched.pickNode(item, failedSources);
                 if (next) { nodeId = next.id; continue; }
                 else break;
               } else {
                 sched.recordSuccess(nodeId);
                 break;
               }
             }
           }
          log.info({ taskId: id, batchSize: batch.length, nodeId, ok: results.every(x=>x.ok), durationMs: Date.now()-t0 }, 'batch translated');
          // 写入台账
          for (let i = 0; i < batch.length; i++) {
            const b = batch[i]!;
            const rr = results[i] ?? { ok: false, text: '', error: 'no result' };
            // 是否为重译（已有历史版本）
            let isRetranslation = false;
            try { const v = storage.db.prepare('SELECT 1 FROM entry_versions WHERE task_id=? AND idx=? LIMIT 1').get(id, b.idx); if (v) isRetranslation = true; } catch {}
            let retranslate = false;
            // 仅首次翻译自动标记需重译；重译轮次不再自动标记，避免死循环
            if (!isRetranslation) {
              try {
                const rows = storage.db.prepare("SELECT term, kind, target FROM glossary WHERE task_id = '' OR task_id=?").all(id) as any[];
                const terms = rows.map((x: any) => ({ term: x.term, translation: x.target ?? x.term, kind: x.kind }));
                const { checkTermGate } = await import('../../application/term/term-service.js');
                const gate = checkTermGate(b.text, rr.text ?? '', terms as any);
                if (!gate.ok) retranslate = true;
              } catch {}
              try {
                const { structureChecks, semanticChecks } = await import('../../application/quality/qa-gate.js');
                const checks = [...structureChecks(b.text, rr.text ?? ''), ...semanticChecks(b.text, rr.text ?? '')];
                if (checks.some(c => !c.passed)) retranslate = true;
              } catch {}
            }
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
              appendLedger(storage.db, { taskId: id, idx: b.idx, sourceHash: b.sourceHash, source: b.text, target: targetToSave, channel: 'free', nodeId, attempts: 1, ok: rr.ok, error: rr.error, durationMs: Date.now()-t0, retranslate, retranslated: isRetranslation && rr.ok && (rr.text ?? "").trim().length > 0 });
               if (rr.ok && (rr.text ?? '').trim().length > 0) { try { storage.db.prepare('INSERT INTO entry_versions (task_id, idx, target, node_id, selected, created_at) VALUES (?,?,?,?,?,?)').run(id, b.idx, rr.text ?? '', nodeId, 0, Date.now()); } catch {} }
            // 重译自动采纳：若译文与上一版本完全相同，直接选中并跳过手动选择
            let __identicalAccepted = false;
            if (rr.ok && isRetranslation && (rr.text ?? "").trim().length > 0) {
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
                if (checks.every(c => c.passed)) {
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
            } catch {}
          }
          try { const done = (storage.db.prepare("SELECT COUNT(*) c FROM ledger WHERE task_id=? AND ok=1 AND target IS NOT NULL AND target != ''").get(id) as any)?.c ?? 0; const total = (storage.db.prepare('SELECT COUNT(DISTINCT idx) c FROM ledger WHERE task_id=?').get(id) as any)?.c ?? 0; broadcast({ type: 'task-progress', id, done, total }); } catch {}
        };

        // 并发处理：maxParallel 个 worker
        const concurrency = Math.max(1, proxyPool?.maxParallel ?? 3);
        const claimBatch = () => {
          const rows = storage.db.prepare("SELECT idx, source_hash, preferred_node FROM queue WHERE task_id=? AND status='pending' ORDER BY priority DESC, idx").all(id) as any[];
          if (rows.length === 0) return [];
          // 选取第一个节点决定 maxChars
          const firstEntry = byIdx.get(rows[0].idx) ?? { source: '' };
          const firstItem = { idx: rows[0].idx, kind: 'plain' as const, text: firstEntry.source ?? '' };
          const failedSources = new Set<string>();
          let nodeId = rows[0].preferred_node || '';
          if (!nodeId) { const picked = sched.pickNode(firstItem, failedSources); nodeId = picked?.id ?? 'google-free'; }
          const node = schedNodes.find(n => n.id === nodeId) as any;
          const maxChars = node?.maxChars ?? 5000;
          const target = Math.floor(maxChars * TARGET_RATIO);
          const batch: { idx: number; sourceHash: string; preferredNode: string | null; text: string }[] = [];
          let chars = 0;
          for (const r of rows) {
            const e = byIdx.get(r.idx) ?? { source: '' };
            const text = e.source ?? '';
            if (batch.length > 0 && chars + text.length > target) break;
            // mark claimed
            storage.db.prepare("UPDATE queue SET status='claimed' WHERE task_id=? AND idx=?").run(id, r.idx);
            batch.push({ idx: r.idx, sourceHash: r.source_hash, preferredNode: r.preferred_node ?? null, text });
            chars += text.length;
            if (chars >= target) break;
            if (batch.length >= 20) break;
          }
          return batch;
        };

        const workers = Array.from({ length: concurrency }, async () => {
          while (true) {
            const batch = claimBatch();
            if (batch.length === 0) break;
            try { await processOne(batch); }
            catch (e) { log.error({ taskId: id, error: String(e) }, 'batch failed'); }
          }
        });
        await Promise.all(workers);
        // 完成后生成最终输出文件
        try {
          const rows = storage.db.prepare('SELECT idx, target, ok FROM ledger WHERE task_id=? ORDER BY idx').all(id) as any[];
          mkdirSync('data/output', { recursive: true });
          writeFileSync(`data/output/${id}.json`, JSON.stringify(rows.filter((r: any) => r.target && r.ok), null, 2));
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

  app.get('/nodes', async () => storage.db.prepare('SELECT * FROM nodes').all());

  app.post('/nodes/:id/enabled', async (req: any) => {
    const { id } = req.params;
    const body = req.body as any;
    storage.db.prepare('UPDATE nodes SET enabled=? WHERE id=?').run(body?.enabled ? 1 : 0, id);
    return { ok: true };
  });

  app.post('/nodes/:id', async (req: any) => {
    const { id } = req.params;
    const body = req.body as any;
    const fields: string[] = [];
    const vals: any[] = [];
    if (body?.enabled !== undefined) { fields.push('enabled=?'); vals.push(body.enabled ? 1 : 0); }
    if (body?.priority !== undefined) { fields.push('priority=?'); vals.push(body.priority); }
    if (fields.length) {
      vals.push(id);
      storage.db.prepare(`UPDATE nodes SET ${fields.join(',')} WHERE id=?`).run(...vals);
    }
    return { ok: true };
  });

  app.post('/glossary/:term', async (req: any) => {
    const { term } = req.params;
    const body = req.body as any;
    const taskId = body?.taskId ?? body?.task_id ?? null;
    const taskIdNorm = taskId ? String(taskId) : '';
    const g = storage.db.prepare('SELECT kind, target FROM glossary WHERE term=? AND task_id=?').get(term, taskIdNorm) as any;
    const kind = body?.kind ?? g?.kind ?? 'candidate';
    const target = body?.target !== undefined ? body.target : (g?.target ?? null);
    storage.db.prepare(`INSERT INTO glossary (term, kind, target, task_id, retranslate, count, created_at) VALUES (?,?,?,?,?,?,?)
      ON CONFLICT(term, task_id) DO UPDATE SET kind=excluded.kind, target=excluded.target, retranslate=excluded.retranslate, count=excluded.count`).run(term, kind, target, taskIdNorm, body?.retranslate ? 1 : 0, body?.count ?? 1, Date.now());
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
    const adapter = adapterMap.get(nodeId || 'google-free') ?? adapterMap.get('google-free');
    try {
      const r = await adapter.translate({ text: term, targetLang: 'zh-CN' });
      if (!r.ok) return { ok: false, error: r.error ?? 'translate failed' };
      const translated = (r.text ?? '').trim() || term;
      // 回填译文到所有范围（全局 + 各任务）的该术语行，不修改类型
      storage.db.prepare(`UPDATE glossary SET target=?, retranslate=0 WHERE term=?`).run(translated, term);
      // 若不存在任何行，则插入全局行
      const exists = storage.db.prepare('SELECT 1 FROM glossary WHERE term=? LIMIT 1').get(term);
      if (!exists) {
        storage.db.prepare(`INSERT INTO glossary (term, kind, target, task_id, retranslate, count, created_at) VALUES (?,?,?,?,?,?,?)`)
          .run(term, 'fixed', translated, '', 0, 1, Date.now());
      }
      return { ok: true, translated };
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
    const adapter = adapterMap.get(nodeId || 'google-free') ?? adapterMap.get('google-free');
    let okCount = 0, failCount = 0;
    const results: any[] = [];
    for (const r of rows) {
      try {
        const tr = await adapter.translate({ text: r.term, targetLang: 'zh-CN' });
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
        const rows = taskId
          ? storage.db.prepare('SELECT task_id, idx, source FROM ledger WHERE task_id=?').all(taskId) as any[]
          : storage.db.prepare('SELECT task_id, idx, source FROM ledger').all() as any[];
        for (const r of rows) {
          if (r.source && String(r.source).includes(term)) {
            storage.db.prepare('UPDATE ledger SET retranslate=1, retranslated=0 WHERE task_id=? AND idx=?').run(r.task_id, r.idx);
          }
        }
      }
      return { ok: true };
    } catch (e: any) { return { ok: false, error: String(e?.message ?? e) }; }
  });
  app.post('/glossary/:term/retranslate-affected', async (req: any) => {
    const { term } = req.params;
    const taskId = (req.query?.taskId ?? req.body?.taskId ?? '') as string;
    try {
      const rows = taskId
        ? storage.db.prepare('SELECT task_id, idx, source FROM ledger WHERE task_id=?').all(taskId) as any[]
        : storage.db.prepare('SELECT task_id, idx, source FROM ledger').all() as any[];
      let n = 0;
      for (const r of rows) {
        if (r.source && String(r.source).includes(term)) {
          storage.db.prepare('UPDATE ledger SET retranslate=1, retranslated=0 WHERE task_id=? AND idx=?').run(r.task_id, r.idx);
          n++;
        }
      }
      return { ok: true, affected: n };
    } catch (e: any) { return { ok: false, error: String(e?.message ?? e) }; }
  });
  app.get('/ledger', async (req: any) => {
    const taskId = req.query?.taskId ?? req.query?.task_id;
    try {
      if (taskId) return storage.db.prepare('SELECT * FROM ledger WHERE task_id=? ORDER BY idx').all(taskId);
      return storage.db.prepare('SELECT * FROM ledger ORDER BY task_id, idx LIMIT 500').all();
    } catch { return []; }
  });
  app.post('/ledger/:taskId/:idx/retranslate', async (req: any) => {
    const { taskId, idx } = req.params;
    const body = req.body as any;
    try {
      storage.db.prepare('UPDATE ledger SET retranslate=? WHERE task_id=? AND idx=?').run(body?.retranslate ? 1 : 0, taskId, Number(idx));
      return { ok: true };
    } catch (e: any) { return { error: String(e?.message ?? e) }; }
  });

  app.get('/audit', async () => storage.db.prepare('SELECT * FROM audit_log ORDER BY ts DESC LIMIT 100').all());
  app.get('/audit/export', async (req: any, reply: any) => {
    const rows = storage.db.prepare('SELECT * FROM audit_log ORDER BY ts DESC').all() as any[];
    const csv = ['id,ts,action,detail', ...rows.map((r: any) => `${r.id},${r.ts},"${r.action}","${String(r.detail ?? '').replace(/"/g, '""')}"`)].join('\\n');
    reply.header('Content-Type', 'text/csv');
    reply.header('Content-Disposition', 'attachment; filename="audit.csv"');
    return csv;
  });

  app.get('/logs', async () => {
    try {
      const fs = await import('node:fs');
      const content = fs.readFileSync(process.env.LOG_PATH ?? 'data/daemon.log', 'utf8');
      return content.split('\n').slice(-100);
    } catch { return []; }
  });

  app.get('/glossary', async () => { try { return storage.db.prepare('SELECT * FROM glossary').all(); } catch { return []; } });

  return { broadcast };
}
