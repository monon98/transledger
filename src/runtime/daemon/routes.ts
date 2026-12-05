/**
 * 守护进程 HTTP/WebSocket 路由注册：任务、节点、术语、审计、日志、调试、鉴权、代理相关路由。
 */

import Fastify from 'fastify';
import { readFileSync, writeFileSync, existsSync, mkdirSync, appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { createProxyPool } from '../../application/proxy/proxy-pool.js';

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

  // 代理池（多 IP）：Clash 订阅导入、健康检查、轮换选取（持久化到 data/proxy.json）
  const proxyFile = join(process.cwd(), 'data', 'proxy.json');
  const proxyPool = createProxyPool(process.env.PROXY_ENABLED === 'true');
  // 启动时恢复已保存的代理配置
  try {
    if (existsSync(proxyFile)) {
      const saved = JSON.parse(readFileSync(proxyFile, 'utf8'));
      proxyPool.enabled = !!saved.enabled;
      if (Array.isArray(saved.endpoints)) {
        for (const e of saved.endpoints) proxyPool.endpoints.push(e);
      }
      if (Array.isArray(saved.subscriptions)) {
        for (const u of saved.subscriptions) proxyPool.addSubscription(u);
      } else if (saved.subscriptionUrl) {
        proxyPool.addSubscription(saved.subscriptionUrl);
      }
    }
  } catch {}
  const saveProxy = () => {
    try {
      mkdirSync(join(process.cwd(), 'data'), { recursive: true });
      writeFileSync(proxyFile, JSON.stringify({ enabled: proxyPool.enabled, endpoints: proxyPool.endpoints, subscriptions: proxyPool.subscriptions }, null, 2));
    } catch {}
  };
  const proxyLog = (msg: string) => { try { appendFileSync(join(process.cwd(), 'data', 'daemon.log'), `[${new Date().toISOString()}] [proxy] ${msg}\n`); } catch {} };
  // 备选池定时 ping（每 2 分钟）
  setInterval(async () => {
    try {
      await proxyPool.healthCheck();
      saveProxy();
      const healthy = proxyPool.endpoints.filter(e => e.healthy).length;
      const active = proxyPool.endpoints.filter(e => e.active).length;
      proxyLog(`auto-ping: ${healthy}/${proxyPool.endpoints.length} healthy, active ${active}/10`);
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
  app.get('/proxy', async () => ({ enabled: proxyPool.enabled, endpoints: proxyPool.endpoints, subscriptions: proxyPool.subscriptions }));
  app.post('/proxy/enabled', async (req: any) => {
    const body = req.body as any;
    proxyPool.enabled = !!body?.enabled;
    saveProxy();
    proxyLog(`proxy ${proxyPool.enabled ? 'enabled' : 'disabled'}`);
    return { enabled: proxyPool.enabled };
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

  app.get('/tasks', async () => storage.db.prepare('SELECT * FROM tasks').all());

  app.get('/tasks/:id/progress', async (req: any) => {
    const { id } = req.params;
    try { return storage.db.prepare('SELECT stage, data FROM checkpoint WHERE task_id=?').get(id) ?? { stage: 'none', data: null }; }
    catch { return { stage: 'none', data: null }; }
  });

  app.delete('/tasks/:id', async (req: any) => {
    const { id } = req.params;
    const rows = storage.db.prepare('SELECT idx, source_hash, target, ok FROM ledger WHERE task_id=?').all(id) as any[];
    const exported = rows.filter((r: any) => r.target && r.ok);
    try {
      const fs = await import('node:fs');
      fs.mkdirSync('data/output', { recursive: true });
      fs.writeFileSync(`data/output/${id}.json`, JSON.stringify(exported, null, 2));
    } catch {}
    storage.db.prepare('DELETE FROM tasks WHERE id=?').run(id);
    storage.db.prepare('DELETE FROM queue WHERE task_id=?').run(id);
    storage.db.prepare('DELETE FROM ledger WHERE task_id=?').run(id);
    storage.db.prepare('DELETE FROM checkpoint WHERE task_id=?').run(id);
    broadcast({ type: 'task-deleted', id });
    return { ok: true, exported: exported.length };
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

  app.post('/tasks', async (req: any) => {
    const body = req.body as any;
    const id = `task-${Date.now()}`;
    storage.db.prepare('INSERT INTO tasks (id, profile, status, created_at, updated_at) VALUES (?,?,?,?,?)')
      .run(id, body?.profile ?? 'default', 'pending', Date.now(), Date.now());
    broadcast({ type: 'task-created', id });
    return { id };
  });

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
    if (body?.maxChars !== undefined) { fields.push('max_chars=?'); vals.push(body.maxChars); }
    if (body?.batch !== undefined) { fields.push('batch=?'); vals.push(body.batch ? 1 : 0); }
    if (body?.adult !== undefined) { fields.push('adult=?'); vals.push(body.adult ? 1 : 0); }
    if (body?.enabled !== undefined) { fields.push('enabled=?'); vals.push(body.enabled ? 1 : 0); }
    if (fields.length) {
      vals.push(id);
      storage.db.prepare(`UPDATE nodes SET ${fields.join(',')} WHERE id=?`).run(...vals);
    }
    return { ok: true };
  });

  app.post('/glossary/:term', async (req: any) => {
    const { term } = req.params;
    const body = req.body as any;
    storage.db.prepare(`INSERT INTO glossary (term, kind, target, retranslate, created_at) VALUES (?,?,?,?,?)
      ON CONFLICT(term) DO UPDATE SET kind=excluded.kind, target=excluded.target, retranslate=excluded.retranslate`).run(term, body?.kind ?? 'candidate', body?.target ?? null, body?.retranslate ? 1 : 0, Date.now());
    return { ok: true };
  });

  app.get('/audit', async () => storage.db.prepare('SELECT * FROM audit_log ORDER BY ts DESC LIMIT 100').all());

  app.get('/logs', async () => {
    try {
      const fs = await import('node:fs');
      const content = fs.readFileSync(process.env.LOG_PATH ?? 'data/daemon.log', 'utf8');
      return content.split('\n').slice(-100);
    } catch { return []; }
  });

  app.get('/glossary', async () => { try { return storage.db.prepare('SELECT * FROM glossary').all(); } catch { return []; } });

  app.post('/debug', async (req: any) => {
    const body = req.body as any;
    process.env.DEBUG_MODE = body?.enabled ? 'true' : 'false';
    return { enabled: body?.enabled ?? false };
  });

  return { broadcast };
}
