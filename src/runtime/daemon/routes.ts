/**
 * 守护进程 HTTP/WebSocket 路由注册：任务、节点、术语、审计、日志、调试、鉴权、代理相关路由。
 */

import Fastify from 'fastify';
import { childLogger } from '../../infrastructure/logging/logger.js';
const log = childLogger('daemon');
import { readFileSync, writeFileSync, existsSync, mkdirSync, appendFileSync } from 'node:fs';
import { mkdir as mkdirAsync, writeFile as writeFileAsync } from 'node:fs/promises';
import { join, resolve, sep, isAbsolute } from 'node:path';
import { createProxyPool } from '../../application/proxy/proxy-pool.js';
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
export function registerRoutes(app: any, storage: any): RouteContext {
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
  const getRetentionDays = (storage: any, key: string, def: number) => {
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

  // 代理池（多 IP）：Clash 订阅导入、健康检查、轮换选取（持久化到 SQLite：proxy_endpoints / proxy_subscriptions / proxy_settings）
  const proxyPool = createProxyPool(process.env.PROXY_ENABLED === 'true');
  // 代理池配置一次性下发：保存只写待应用快照，下次开始翻译（/run）时统一应用到池，运行中再改保存不影响当前运行。
  let pendingProxySettings: { refreshIntervalMs: number; autoRefresh: boolean; pingIntervalMs: number; maxProxyRetries: number; thresholds: { pingDegraded: number; pingUnhealthy: number; pingRemove: number; subscriptionFailRemove: number }; maxParallel: number; maxActive: number } | null = null;
  function effectiveProxySettings() {
    const p = pendingProxySettings;
    return {
      refreshIntervalMs: p?.refreshIntervalMs ?? proxyPool.refreshIntervalMs,
      autoRefresh: p?.autoRefresh ?? proxyPool.autoRefresh,
      pingIntervalMs: p?.pingIntervalMs ?? proxyPool.pingIntervalMs,
      maxProxyRetries: p?.maxProxyRetries ?? proxyPool.maxProxyRetries,
      thresholds: p?.thresholds ?? proxyPool.thresholds,
      maxParallel: p?.maxParallel ?? proxyPool.maxParallel,
      maxActive: p?.maxActive ?? proxyPool.maxActive,
    };
  }
  function ensurePendingProxySettings() {
    if (!pendingProxySettings) {
      pendingProxySettings = {
        refreshIntervalMs: proxyPool.refreshIntervalMs,
        autoRefresh: proxyPool.autoRefresh,
        pingIntervalMs: proxyPool.pingIntervalMs,
        maxProxyRetries: proxyPool.maxProxyRetries,
        thresholds: { ...proxyPool.thresholds },
        maxParallel: proxyPool.maxParallel,
        maxActive: proxyPool.maxActive,
      };
    }
    return pendingProxySettings;
  }
  function applyProxySettingsSnapshot() {
    if (!pendingProxySettings) return;
    const p = pendingProxySettings;
    proxyPool.refreshIntervalMs = p.refreshIntervalMs;
    proxyPool.autoRefresh = p.autoRefresh;
    proxyPool.pingIntervalMs = p.pingIntervalMs;
    proxyPool.maxProxyRetries = p.maxProxyRetries;
    proxyPool.thresholds = { ...p.thresholds };
    proxyPool.maxParallel = p.maxParallel;
    proxyPool.maxActive = p.maxActive;
    proxyPool.maxActive = proxyPool.maxActive; // 触发 setter 按新上限裁剪激活池
    pendingProxySettings = null;
    try { saveProxy(); } catch {}
    try { appendFileSync(join(process.cwd(), 'data', 'daemon.log'), `[${new Date().toISOString()}] [proxy] settings applied at run start: ${JSON.stringify(p)}\n`); } catch {}
  }
  // 启动时从数据库恢复已保存的代理配置
  try {
    const enabledRow = storage.db.prepare("SELECT value FROM proxy_settings WHERE key='enabled'").get() as any;
    if (enabledRow) proxyPool.enabled = enabledRow.value === '1';
    const mpRow = storage.db.prepare("SELECT value FROM proxy_settings WHERE key='max_parallel'").get() as any;
    if (mpRow) proxyPool.maxParallel = Number(mpRow.value) || 5;
    const maRow = storage.db.prepare("SELECT value FROM proxy_settings WHERE key='max_active'").get() as any;
    if (maRow) proxyPool.maxActive = Number(maRow.value) || 10;
    const rifRow = storage.db.prepare("SELECT value FROM proxy_settings WHERE key='refresh_interval_ms'").get() as any;
    if (rifRow) proxyPool.refreshIntervalMs = Number(rifRow.value) || 86400000;
    const arRow = storage.db.prepare("SELECT value FROM proxy_settings WHERE key='auto_refresh'").get() as any;
    if (arRow) proxyPool.autoRefresh = arRow.value === '1';
    const pifRow = storage.db.prepare("SELECT value FROM proxy_settings WHERE key='ping_interval_ms'").get() as any;
    if (pifRow) proxyPool.pingIntervalMs = Number(pifRow.value) || 600000;
    const mprRow = storage.db.prepare("SELECT value FROM proxy_settings WHERE key='max_proxy_retries'").get() as any;
    if (mprRow) proxyPool.maxProxyRetries = Number(mprRow.value) || 3;
    const pdRow = storage.db.prepare("SELECT value FROM proxy_settings WHERE key='ping_degraded_threshold'").get() as any;
    if (pdRow) proxyPool.thresholds.pingDegraded = Number(pdRow.value) || 3;
    const puRow = storage.db.prepare("SELECT value FROM proxy_settings WHERE key='ping_unhealthy_threshold'").get() as any;
    if (puRow) proxyPool.thresholds.pingUnhealthy = Number(puRow.value) || 6;
    const prRow = storage.db.prepare("SELECT value FROM proxy_settings WHERE key='ping_remove_threshold'").get() as any;
    if (prRow) proxyPool.thresholds.pingRemove = Number(prRow.value) || 9;
    const sfrRow = storage.db.prepare("SELECT value FROM proxy_settings WHERE key='subscription_fail_remove_threshold'").get() as any;
    if (sfrRow) proxyPool.thresholds.subscriptionFailRemove = Number(sfrRow.value) || 5;
    const rows = storage.db.prepare('SELECT * FROM proxy_endpoints').all() as any[];
    for (const r of rows) proxyPool.endpoints.push({
      id: r.id, host: r.host, port: r.port, protocol: r.protocol,
      healthy: !!r.healthy, latency: r.latency, lastCheck: r.last_check,
      lastSuccessAt: r.last_success_at ?? 0, pingFailCount: r.ping_fail_count ?? 0,
      failCount: r.fail_count, priority: r.priority ?? 100, active: !!r.active,
      upstreamSubscription: r.upstream_subscription ?? null,
    });
    // 端点加载完成后重新应用上限，裁剪超限的激活节点
    proxyPool.maxActive = proxyPool.maxActive;
    const subs = storage.db.prepare('SELECT * FROM proxy_subscriptions').all() as any[];
    for (const s of subs) {
      proxyPool.addSubscription(s.url, s.id ?? undefined);
      const sub = proxyPool.subscriptions.find(x => x.url === s.url);
      if (sub) {
        if (s.id) sub.id = s.id;
        sub.failCount = s.fail_count ?? 0;
        sub.lastRefreshAt = s.last_refresh_at ?? 0;
        sub.lastError = s.last_error ?? null;
        sub.status = s.status ?? 'active';
        sub.removedAt = s.removed_at ?? null;
      }
    }
    for (const e of proxyPool.endpoints) {
      if (e.upstreamSubscription) {
        const sub = proxyPool.subscriptions.find(x => x.url === e.upstreamSubscription || x.id === e.upstreamSubscription);
        if (sub) e.upstreamSubscription = sub.id;
      }
    }
    // 一次性迁移：旧 proxy.json → 数据库
    try {
      const proxyFile = join(process.cwd(), 'data', 'proxy.json');
      if (proxyPool.endpoints.length === 0 && proxyPool.subscriptions.length === 0 && existsSync(proxyFile)) {
        const saved = JSON.parse(readFileSync(proxyFile, 'utf8'));
        if (saved && typeof saved === 'object') {
          if (Array.isArray(saved.endpoints)) for (const e of saved.endpoints) proxyPool.endpoints.push(e);
          if (Array.isArray(saved.subscriptions)) for (const u of saved.subscriptions) proxyPool.addSubscription(typeof u === 'string' ? u : (u?.url ?? String(u)));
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
      const insEp = db.prepare('INSERT INTO proxy_endpoints (id,host,port,protocol,healthy,latency,last_check,fail_count,active,upstream_subscription,ping_fail_count,priority,last_success_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)');
      for (const e of proxyPool.endpoints) insEp.run(e.id, e.host, e.port, e.protocol, e.healthy ? 1 : 0, e.latency, e.lastCheck, e.failCount, e.active ? 1 : 0, e.upstreamSubscription, e.pingFailCount, e.priority, e.lastSuccessAt);
      const insSub = db.prepare('INSERT INTO proxy_subscriptions (id,url,fail_count,last_refresh_at,last_error,status,removed_at) VALUES (?,?,?,?,?,?,?)');
      for (const s of proxyPool.subscriptions) insSub.run(s.id, s.url, s.failCount, s.lastRefreshAt, s.lastError, s.status, s.removedAt);
      // settings 写有效值（待应用快照优先）：ping/refresh 定时路径也会调 saveProxy，若写回池现值会把待应用草稿冲回旧值
      const eff = effectiveProxySettings();
      const settings: [string,string][] = [
        ['enabled', proxyPool.enabled ? '1' : '0'],
        ['max_parallel', String(eff.maxParallel)],
        ['max_active', String(eff.maxActive)],
        ['refresh_interval_ms', String(eff.refreshIntervalMs)],
        ['auto_refresh', eff.autoRefresh ? '1' : '0'],
        ['ping_interval_ms', String(eff.pingIntervalMs)],
        ['max_proxy_retries', String(eff.maxProxyRetries)],
        ['ping_degraded_threshold', String(eff.thresholds.pingDegraded)],
        ['ping_unhealthy_threshold', String(eff.thresholds.pingUnhealthy)],
        ['ping_remove_threshold', String(eff.thresholds.pingRemove)],
        ['subscription_fail_remove_threshold', String(eff.thresholds.subscriptionFailRemove)],
      ];
      const insSet = db.prepare("INSERT INTO proxy_settings (key,value) VALUES (?,?)");
      for (const [k,v] of settings) insSet.run(k,v);
    } catch {}
  };
  const proxyLog = (msg: string) => { try { appendFileSync(join(process.cwd(), 'data', 'daemon.log'), `[${new Date().toISOString()}] [proxy] ${msg}\n`); } catch {} };
  // 备选池定时 ping（按 pingIntervalMs），仅在代理启用时执行
  const runPingLoop = async () => {
    if (proxyPool.enabled) {
      try {
        const before = proxyPool.endpoints.length;
        await proxyPool.healthCheck();
        for (const id of (proxyPool.removedEndpoints ?? [])) {
          try { storage.db.prepare('INSERT INTO audit_log (id,task_id,actor,action,target,result,ts,meta) VALUES (?,?,?,?,?,?,?,?)').run(`ep-removed-${Date.now()}-${Math.random().toString(36).slice(2)}`, null, 'system', 'endpoint_removed_ping_failed', id, 'removed', Date.now(), '{}'); } catch {}
        }
        if (proxyPool.removedEndpoints) proxyPool.removedEndpoints.length = 0;
        saveProxy();
        const healthy = proxyPool.endpoints.filter(e => e.healthy).length;
        const active = proxyPool.endpoints.filter(e => e.active).length;
        proxyLog(`auto-ping: ${healthy}/${proxyPool.endpoints.length} healthy, active ${active}/${proxyPool.maxActive}`);
      } catch (e: any) {
        proxyLog(`auto-ping failed: ${e?.message ?? e}`);
      }
    }
    setTimeout(runPingLoop, proxyPool.pingIntervalMs);
  };
  setTimeout(runPingLoop, proxyPool.pingIntervalMs);
  // 订阅定时刷新（按 refreshIntervalMs），仅在代理启用时执行
  const runRefreshLoop = async () => {
    if (proxyPool.enabled && proxyPool.autoRefresh) {
      try {
        const beforeUrls = new Set(proxyPool.subscriptionUrls);
        const beforeMeta = new Map(proxyPool.subscriptions.map((s: any) => [s.url, { failCount: s.failCount, lastError: s.lastError, lastRefreshAt: s.lastRefreshAt, status: s.status }]));
        const n = await proxyPool.refreshAll();
        const removed = [...beforeUrls].filter(u => !proxyPool.subscriptionUrls.includes(u));
        for (const u of removed) {
          proxyLog(`subscription auto-removed (refresh failures): ${u}`);
          const meta = beforeMeta.get(u) ?? {};
          try { storage.db.prepare('INSERT INTO audit_log (id,task_id,actor,action,target,result,ts,meta) VALUES (?,?,?,?,?,?,?,?)').run(`sub-auto-${Date.now()}-${Math.random().toString(36).slice(2)}`, null, 'system', 'subscription_auto_removed', u, 'removed', Date.now(), JSON.stringify({ failCount: (meta as any).failCount ?? null, lastError: (meta as any).lastError ?? null, lastRefreshAt: (meta as any).lastRefreshAt ?? null, status: (meta as any).status ?? null })); } catch {}
        }
        saveProxy();
        proxyLog(`auto-refresh: imported ${n} (total ${proxyPool.endpoints.length}, subs ${proxyPool.subscriptions.length})`);
      } catch (e: any) {
        proxyLog(`auto-refresh failed: ${e?.message ?? e}`);
      }
    }
    setTimeout(runRefreshLoop, proxyPool.refreshIntervalMs);
  };
  setTimeout(runRefreshLoop, proxyPool.refreshIntervalMs);
  const fetchSubscription = async (url: string) => {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const text = await res.text();
    proxyPool.addSubscription(url);
    const sub = proxyPool.subscriptions.find((s: any) => s.url === url);
    const n = proxyPool.importFromClashYaml(text, sub?.id ?? url);
    saveProxy();
    return n;
  };
  const sortSubs = (subs: any[]) => subs.map((s: any) => ({
    id: s.id,
    url: s.url,
    endpointCount: proxyPool.endpoints.filter(e => e.upstreamSubscription === s.id || e.upstreamSubscription === s.url).length,
    failCount: s.failCount,
    lastRefreshAt: s.lastRefreshAt,
    lastError: s.lastError,
    status: s.status,
    removedAt: s.removedAt,
  }));
  const sortEndpoints = () => proxyPool.endpoints.slice().sort((a: any, b: any) => {
    if (a.healthy !== b.healthy) return a.healthy ? -1 : 1;
    if (a.priority !== b.priority) return b.priority - a.priority;
    const la = a.latency < 0 ? 99999 : a.latency;
    const lb = b.latency < 0 ? 99999 : b.latency;
    return la - lb;
  });
  app.get('/proxy', async () => ({
    enabled: proxyPool.enabled,
    maxParallel: proxyPool.maxParallel,
    maxActive: proxyPool.maxActive,
    refreshIntervalMs: proxyPool.refreshIntervalMs,
    autoRefresh: effectiveProxySettings().autoRefresh,
    pingIntervalMs: proxyPool.pingIntervalMs,
    thresholds: proxyPool.thresholds,
    endpoints: sortEndpoints(),
    subscriptions: sortSubs(proxyPool.subscriptions),
    subscriptionUrls: proxyPool.subscriptionUrls,
  }));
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
    const pendingMp = ensurePendingProxySettings();
    pendingMp.maxParallel = v;
    saveProxy();
    proxyLog(`proxy maxParallel saved (pending apply at next run): ${pendingMp.maxParallel}`);
    return { ok: true, applied: false, maxParallel: pendingMp.maxParallel };
  });
  app.post('/proxy/max-active', async (req: any) => {
    const body = req.body as any;
    const v = Number(body?.maxActive);
    if (!Number.isFinite(v) || v < 1) return { error: 'invalid maxActive' };
    const pendingMa = ensurePendingProxySettings();
    pendingMa.maxActive = v;
    saveProxy();
    proxyLog(`proxy maxActive saved (pending apply at next run): ${pendingMa.maxActive}`);
    return { ok: true, applied: false, maxActive: pendingMa.maxActive };
  });
  app.post('/proxy/import', async (req: any) => {
    const body = req.body as any;
    const subUrl = body?.subscriptionUrl ?? null;
    if (subUrl) proxyPool.addSubscription(subUrl);
    const sub = subUrl ? proxyPool.subscriptions.find((s: any) => s.url === subUrl) : null;
    const n = proxyPool.importFromClashYaml(body?.yaml ?? '', sub?.id ?? subUrl);
    saveProxy();
    proxyLog(`imported ${n} endpoints from YAML (total ${proxyPool.endpoints.length})`);
    return { imported: n, total: proxyPool.endpoints.length, subscription: subUrl ? { id: sub?.id ?? null, url: subUrl, endpointCount: proxyPool.endpoints.filter((e: any) => e.upstreamSubscription === (sub?.id ?? subUrl)).length } : null };
  });
  app.post('/proxy/import-url', async (req: any) => {
    const body = req.body as any;
    const url = body?.url;
    if (!url) return { error: 'url required' };
    try {
      const n = await fetchSubscription(url);
      proxyLog(`imported ${n} endpoints from URL ${url} (total ${proxyPool.endpoints.length})`);
      const sub = proxyPool.subscriptions.find((s: any) => s.url === url);
      const sid = sub?.id ?? url;
      const epCount = proxyPool.endpoints.filter((e: any) => e.upstreamSubscription === sid || e.upstreamSubscription === url).length;
      return { imported: n, updated: Math.max(0, epCount - n), total: proxyPool.endpoints.length, subscription: sub ? { id: sub.id, url: sub.url, endpointCount: epCount, failCount: sub.failCount, lastRefreshAt: sub.lastRefreshAt, lastError: sub.lastError, status: sub.status } : null };
    } catch (e: any) {
      proxyLog(`import-url failed: ${e?.message ?? e}`);
      return { error: String(e?.message ?? e) };
    }
  });
  app.post('/proxy/remove-subscription', async (req: any) => {
    const body = req.body as any;
    const url = body?.url;
    if (!url) return { error: 'url required' };
    const __sub = proxyPool.subscriptions.find((s: any) => s.url === url || s.id === url);
    const __sid = __sub?.id ?? url;
    const affectedEndpointsList = proxyPool.endpoints.filter((e: any) => e.upstreamSubscription === __sid);
    const affected = affectedEndpointsList.length;
    const removeEndpoints = !!body?.removeEndpoints;
    proxyPool.removeSubscription(__sid);
    if (removeEndpoints) {
      for (const e of affectedEndpointsList) proxyPool.deleteEndpoint(e.id);
    }
    saveProxy();
    proxyLog(`removed subscription ${url} (affected endpoints ${affected})`);
    try { storage.db.prepare('INSERT INTO audit_log (id,task_id,actor,action,target,result,ts,meta) VALUES (?,?,?,?,?,?,?,?)').run(`sub-remove-${Date.now()}`, null, 'user', 'subscription_removed', url, 'ok', Date.now(), JSON.stringify({ affectedEndpoints: affected, removeEndpoints })); } catch {}
    return { removedSubscription: url, affectedEndpoints: affected, removedEndpoints: removeEndpoints ? affected : 0, subscriptions: sortSubs(proxyPool.subscriptions) };
  });
  app.post('/proxy/refresh', async (req: any) => {
    const body = req.body as any;
    const url = body?.url;
    try {
      let imported = 0;
      const beforeUrls = new Set(proxyPool.subscriptionUrls);
      // capture subscription metadata before refresh/auto-remove (F5)
      const beforeMeta = new Map(proxyPool.subscriptions.map((s: any) => [s.url, { failCount: s.failCount, lastError: s.lastError, lastRefreshAt: s.lastRefreshAt, status: s.status }]));
      if (url) {
        imported = await proxyPool.refreshSubscription(url);
      } else {
        if (proxyPool.subscriptions.length === 0) return { error: 'no subscription url saved' };
        imported = await proxyPool.refreshAll();
      }
      const removed = [...beforeUrls].filter(u => !proxyPool.subscriptionUrls.includes(u));
      for (const u of removed) {
        proxyLog(`subscription auto-removed (refresh failures): ${u}`);
        const meta = beforeMeta.get(u) ?? {};
        try { storage.db.prepare('INSERT INTO audit_log (id,task_id,actor,action,target,result,ts,meta) VALUES (?,?,?,?,?,?,?,?)').run(`sub-auto-${Date.now()}-${Math.random().toString(36).slice(2)}`, null, 'system', 'subscription_auto_removed', u, 'removed', Date.now(), JSON.stringify({ failCount: (meta as any).failCount ?? null, lastError: (meta as any).lastError ?? null, lastRefreshAt: (meta as any).lastRefreshAt ?? null, status: (meta as any).status ?? null })) } catch {}
      }
      const __sub = url ? proxyPool.subscriptions.find((s: any) => s.url === url || s.id === url) : null;
      const __sid = __sub?.id ?? url;
      const updated = url
        ? Math.max(0, proxyPool.endpoints.filter((e: any) => e.upstreamSubscription === __sid).length - imported)
        : Math.max(0, proxyPool.endpoints.filter((e: any) => e.upstreamSubscription !== null).length - imported);
      saveProxy();
      proxyLog(`refreshed ${url ?? 'all'}: imported ${imported} (total ${proxyPool.endpoints.length})`);
      return { imported, updated, removedSubscriptions: removed, total: proxyPool.endpoints.length };
    } catch (e: any) {
      proxyLog(`refresh failed: ${e?.message ?? e}`);
      return { error: String(e?.message ?? e) };
    }
  });
  app.post('/proxy/refresh-subscription', async (req: any) => {
    const body = req.body as any;
    const url = body?.url;
    if (!url) return { error: 'url required' };
    try {
      const beforeUrls = new Set(proxyPool.subscriptionUrls);
      const n = await proxyPool.refreshSubscription(url);
      const removed = [...beforeUrls].filter(u => !proxyPool.subscriptionUrls.includes(u));
      saveProxy();
      return { url, imported: n, removed: removed.length > 0, removedSubscriptions: removed, total: proxyPool.endpoints.length };
    } catch (e: any) {
      return { error: String(e?.message ?? e) };
    }
  });
  app.post('/proxy/settings', async (req: any) => {
    const body = req.body as any;
    const pending = ensurePendingProxySettings();
    if (body?.refreshIntervalMs !== undefined) {
      const v = Number(body.refreshIntervalMs);
      if (!Number.isFinite(v) || v < 60000 || v > 86400000) return { error: 'invalid refreshIntervalMs' };
      pending.refreshIntervalMs = v;
    }
    if (body?.autoRefresh !== undefined) {
      pending.autoRefresh = !!body.autoRefresh;
    }
    if (body?.pingIntervalMs !== undefined) {
      const v = Number(body.pingIntervalMs);
      if (!Number.isFinite(v) || v < 10000) return { error: 'invalid pingIntervalMs' };
      pending.pingIntervalMs = v;
    }
    if (body?.maxProxyRetries !== undefined) {
      const v = Number(body.maxProxyRetries);
      if (!Number.isFinite(v) || v < 0) return { error: 'invalid maxProxyRetries' };
      pending.maxProxyRetries = v;
    }
    if (body?.thresholds && typeof body.thresholds === 'object') {
      const t = body.thresholds;
      if (t.pingDegraded !== undefined) pending.thresholds.pingDegraded = Number(t.pingDegraded);
      if (t.pingUnhealthy !== undefined) pending.thresholds.pingUnhealthy = Number(t.pingUnhealthy);
      if (t.pingRemove !== undefined) pending.thresholds.pingRemove = Number(t.pingRemove);
      if (t.subscriptionFailRemove !== undefined) pending.thresholds.subscriptionFailRemove = Number(t.subscriptionFailRemove);
    }
    if (body?.maxParallel !== undefined) {
      const v = Number(body.maxParallel);
      if (Number.isFinite(v) && v >= 1) pending.maxParallel = v;
    }
    if (body?.maxActive !== undefined) {
      const v = Number(body.maxActive);
      if (Number.isFinite(v) && v >= 1) pending.maxActive = v;
    }
    saveProxy();
    proxyLog('proxy settings saved (pending apply at next run)');
    return { ok: true, applied: false, settings: effectiveProxySettings() };
  });
  app.get('/proxy/settings', async () => {
    const eff = effectiveProxySettings();
    return {
      refreshIntervalMs: eff.refreshIntervalMs,
      autoRefresh: eff.autoRefresh,
      pingIntervalMs: eff.pingIntervalMs,
      maxProxyRetries: eff.maxProxyRetries,
      thresholds: eff.thresholds,
      maxParallel: eff.maxParallel,
      maxActive: eff.maxActive,
      enabled: proxyPool.enabled,
      pending: !!pendingProxySettings,
    };
  });
  app.post('/proxy/health', async () => {
    await proxyPool.healthCheck();
    for (const id of (proxyPool.removedEndpoints ?? [])) {
      try { storage.db.prepare('INSERT INTO audit_log (id,task_id,actor,action,target,result,ts,meta) VALUES (?,?,?,?,?,?,?,?)').run(`ep-removed-${Date.now()}-${Math.random().toString(36).slice(2)}`, null, 'system', 'endpoint_removed_ping_failed', id, 'removed', Date.now(), '{}'); } catch {}
    }
    if (proxyPool.removedEndpoints) proxyPool.removedEndpoints.length = 0;
    saveProxy();
    const healthy = proxyPool.endpoints.filter(e => e.healthy).length;
    proxyLog(`health check: ${healthy}/${proxyPool.endpoints.length} healthy`);
    return { endpoints: sortEndpoints() };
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
      const st = runStats.get(t.id);
      return { ...t, progress: total ? `${done}/${total}` : '0/0', noTranslation, ...(st ? { inFlight: st.inFlight, cap: st.cap, totalSlots: st.totalSlots, activeNodes: Object.keys(st.byNode).filter((k) => (st.byNode[k] ?? 0) > 0) } : {}) };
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
            // 仅首次翻译自动标记需重译；重译轮次不再自动标记，避免死循环
            if (!isRetranslation) {
              try {
                const rows = storage.db.prepare("SELECT term, kind, target FROM glossary WHERE task_id = '' OR task_id=?").all(id) as any[];
                if (rows.length > 0) {
                  const terms = rows.map((x: any) => ({ term: x.term, translation: x.target ?? x.term, kind: x.kind }));
                  const { checkTermGate } = await import('../../application/term/term-service.js');
                  const gate = checkTermGate(b.text, rr.text ?? '', terms as any);
                  if (!gate.ok) { retranslate = true; retranslateReason = 'term'; }
                }
              } catch {}
              try {
                const { structureChecks, semanticChecks } = await import('../../application/quality/qa-gate.js');
                const checks = [...structureChecks(b.text, rr.text ?? ''), ...semanticChecks(b.text, rr.text ?? '')];
                if (checks.some(c => !c.passed)) { retranslate = true; retranslateReason = retranslateReason === 'none' ? 'qa' : 'term+qa'; }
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
              appendLedger(storage.db, { taskId: id, idx: b.idx, sourceHash: b.sourceHash, source: b.text, target: targetToSave, channel: 'free', nodeId, attempts: 1, ok: rr.ok, error: rr.ok ? rr.error : `${classifyTranslationFailure({ ok: rr.ok, text: rr.text ?? '', error: rr.error } as any, undefined, b.text)}${rr.error ? ': ' + rr.error : ''}`, durationMs: Date.now()-t0, retranslate, retranslated: isRetranslation && rr.ok && (rr.text ?? "").trim().length > 0, retranslateReason });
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

  app.get('/nodes', async () => storage.db.prepare('SELECT * FROM nodes ORDER BY priority DESC, id ASC').all());

  app.post('/nodes/:id/enabled', async (req: any) => {
    const id = sanitizeName(req.params?.id);
    const body = req.body as any;
    storage.db.prepare('UPDATE nodes SET enabled=? WHERE id=?').run(body?.enabled ? 1 : 0, id);
    return { ok: true };
  });

  app.post('/nodes/:id', async (req: any) => {
    const id = sanitizeName(req.params?.id);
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

  // 批量删除低频候选术语：仅 kind=candidate 且 count<=maxCount，按 scope（global/任务id/all）限定。
  // 注册在 /glossary/:term 之前，避免参数路由捕获 batch-delete。
  app.post('/glossary/batch-delete', async (req: any) => {
    const body = req.body as any;
    const maxCount = Number(body?.maxCount ?? body?.max_count);
    if (!Number.isFinite(maxCount) || maxCount < 0) return { ok: false, error: 'maxCount 无效' };
    const scope = body?.scope ?? body?.taskId ?? body?.task_id;
    const where: string[] = ["kind='candidate'", 'COALESCE(count,1)<=?'];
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
      if (body?.keepOriginal) {
        // 保持原文：target=原文、通道 no-translation、ok=1，清重译标记并删除队列行（不再送翻译节点）
        const row = storage.db.prepare('SELECT source FROM ledger WHERE task_id=? AND idx=?').get(taskId, Number(idx)) as any;
        if (!row) return { error: 'entry not found' };
        storage.db.prepare("UPDATE ledger SET target=source, channel='no-translation', ok=1, retranslate=0, retranslated=0 WHERE task_id=? AND idx=?").run(taskId, Number(idx));
        try { storage.db.prepare('DELETE FROM queue WHERE task_id=? AND idx=?').run(taskId, Number(idx)); } catch {}
        return { ok: true, keepOriginal: true };
      }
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

  // 产物管理路由
  app.get('/artifacts', async (req: any) => {
    const taskId = sanitizeName(req.query?.taskId ?? req.query?.task_id);
    const page = Number(req.query?.page ?? 1) || 1;
    const pageSize = Number(req.query?.pageSize ?? req.query?.page_size ?? req.query?.limit ?? 50) || 50;
    const limit = Number(req.query?.limit ?? pageSize) || pageSize;
    const offset = Number(req.query?.offset ?? ((page - 1) * pageSize)) || 0;
    const now = Date.now();
    // 仅展示 DB 已登记且未删除、未过期的产物
    const rows = storage.db.prepare('SELECT * FROM artifacts WHERE deleted_at IS NULL AND expires_at > ?').all(now) as any[];
    let files: any[] = rows.map((rec: any) => {
      if (taskId && rec.task_id && sanitizeName(rec.task_id) !== taskId) return null;
      const fp = safeOutputPath(rec.file_path ?? rec.file_name);
      return {
        id: sanitizeName(rec.id),
        taskId: rec.task_id ?? null,
        taskName: rec.task_name ?? null,
        fileName: sanitizeName(rec.file_name),
        sizeBytes: rec.size_bytes ?? 0,
        targetLang: rec.target_lang ?? null,
        createdAt: rec.created_at,
        expiresAt: rec.expires_at,
        downloadUrl: `/artifacts/${encodeURIComponent(sanitizeName(rec.id))}/download`,
        deletedAt: rec.deleted_at ?? null,
        _path: fp,
      };
    }).filter(Boolean) as any[];
    if (taskId) {
      files = files.filter(f => f.taskId === taskId || String(f.fileName).startsWith(taskId));
    }
    const total = files.length;
    const paged = files.slice(offset, offset + limit).map(({ _path, ...rest }: any) => rest);
    return { items: paged, total, page, pageSize };
  });

  app.get('/artifacts/:id', async (req: any, reply: any) => {
    const dec = sanitizeName(decodeURIComponent(req.params.id));
    let rec: any = null;
    try { rec = storage.db.prepare('SELECT * FROM artifacts WHERE id=? OR file_name=?').get(dec, dec) as any; } catch {}
    if (!rec || rec.deleted_at) { reply.code(404); return { error: 'not found' }; }
    const fileName = sanitizeName(rec.file_name ?? dec);
    const fp = safeOutputPath(rec.file_path ?? fileName);
    if (!fp) { reply.code(400); return { error: 'invalid path' }; }
    const fs = await import('node:fs');
    if (!fs.existsSync(fp)) { reply.code(404); return { error: 'not found' }; }
    const stat = fs.statSync(fp);
    const retentionDays = getRetentionDays(storage, 'artifactRetentionDays', 7);
    const createdAt = rec.created_at ?? stat.mtimeMs;
    if (rec.expires_at && rec.expires_at <= Date.now()) { reply.code(410); return { error: 'expired' }; }
    return {
      id: sanitizeName(rec.id ?? fileName),
      taskId: rec.task_id ?? null,
      taskName: rec.task_name ?? null,
      fileName,
      sizeBytes: rec.size_bytes ?? stat.size,
      targetLang: rec.target_lang ?? null,
      createdAt,
      expiresAt: rec.expires_at ?? (createdAt + retentionDays * 86400000),
      downloadUrl: `/artifacts/${encodeURIComponent(sanitizeName(rec.id ?? fileName))}/download`,
      deletedAt: rec.deleted_at ?? null,
    };
  });

  app.get('/artifacts/:id/download', async (req: any, reply: any) => {
    const dec = sanitizeName(decodeURIComponent(req.params.id));
    let rec: any = null;
    try { rec = storage.db.prepare('SELECT * FROM artifacts WHERE id=? OR file_name=?').get(dec, dec) as any; } catch {}
    if (!rec || rec.deleted_at || (rec.expires_at && rec.expires_at <= Date.now())) { reply.code(404); return { error: 'not found' }; }
    const fileName = sanitizeName(rec.file_name ?? dec);
    const fp = safeOutputPath(rec.file_path ?? fileName);
    if (!fp) { reply.code(400); return { error: 'invalid path' }; }
    const fs = await import('node:fs');
    if (!fs.existsSync(fp)) { reply.code(404); return { error: 'not found' }; }
    const buf = fs.readFileSync(fp);
     const ext = String(fileName).toLowerCase().split('.').pop() || '';
     const contentType = ext === 'json' ? 'application/json; charset=utf-8' : ext === 'txt' ? 'text/plain; charset=utf-8' : 'application/octet-stream';
     reply.header('Content-Type', contentType);
    reply.header('Content-Disposition', `attachment; filename="${fileName}"`);
    return buf;
  });

  app.post('/artifacts', async (req: any, reply: any) => {
    const body = req.body as any;
    const sourceFileName = sanitizeName(body?.sourceFileName ?? body?.source_file_name ?? body?.fileName ?? body?.filename ?? 'artifact');
    const lang = sanitizeName(body?.lang ?? body?.suffix ?? 'zh') || 'zh';
    const fileName = sanitizeName(body?.fileName ?? body?.file_name ?? `${sourceFileName}.${lang}`);
    const requestedPath = body?.filePath ?? body?.file_path ?? `data/output/${fileName}`;
    const filePath = safeOutputPath(requestedPath) ?? `data/output/${fileName}`;
    if (!safeOutputPath(filePath)) { reply.code(400); return { error: 'invalid path' }; }
    const taskId = body?.taskId ?? body?.task_id ?? null;
    const taskName = body?.taskName ?? body?.task_name ?? null;
    const targetLang = body?.targetLang ?? body?.target_lang ?? null;
    const now = Date.now();
    const retentionDays = getRetentionDays(storage, 'artifactRetentionDays', 7);
    let sizeBytes = body?.sizeBytes ?? body?.size_bytes;
    if (sizeBytes == null) {
      try { const fs = await import('node:fs'); sizeBytes = fs.statSync(filePath).size; } catch { sizeBytes = 0; }
    }
    const id = sanitizeName(body?.id ?? `artifact-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    storage.db.prepare('INSERT OR REPLACE INTO artifacts (id, task_id, task_name, file_name, file_path, kind, target_lang, size_bytes, source_file_name, created_at, expires_at, deleted_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)')
      .run(id, taskId, taskName, fileName, filePath, body?.kind ?? 'final', targetLang, sizeBytes ?? 0, sourceFileName, now, now + retentionDays * 86400000, null);
    return { ok: true, id, fileName, expiresAt: now + retentionDays * 86400000 };
  });

  app.delete('/artifacts/:id', async (req: any) => {
    const dec = sanitizeName(decodeURIComponent(req.params.id));
    let rec: any = null;
    try { rec = storage.db.prepare('SELECT * FROM artifacts WHERE id=? OR file_name=?').get(dec, dec) as any; } catch {}
    const fileName = rec ? sanitizeName(rec.file_name ?? dec) : dec;
    const fp = rec ? safeOutputPath(rec.file_path ?? fileName) : safeOutputPath(fileName);
    if (fp) {
      const fs = await import('node:fs');
      try { if (fs.existsSync(fp)) fs.unlinkSync(fp); } catch {}
    }
    try { storage.db.prepare('UPDATE artifacts SET deleted_at=? WHERE id=? OR file_name=?').run(Date.now(), dec, dec); } catch {}
    try { storage.db.prepare('DELETE FROM artifacts WHERE id=? OR file_name=?').run(dec, dec); } catch {}
    return { ok: true };
  });

  // 保留期设置
  app.get('/settings/artifacts', async () => ({ retentionDays: getRetentionDays(storage, 'artifactRetentionDays', 7) }));
  app.post('/settings/artifacts', async (req: any) => {
    const body = req.body as any;
    const n = Number(body?.retentionDays ?? body?.retention_days);
    if (Number.isFinite(n) && n > 0) setSetting('artifactRetentionDays', String(Math.floor(n)));
    return { retentionDays: getRetentionDays(storage, 'artifactRetentionDays', 7) };
  });
  app.get('/settings/entry-concurrency', async () => ({ value: getEntryConcurrency() }));
  app.post('/settings/entry-concurrency', async (req: any) => {
    const v = Math.max(1, Math.min(200, Math.floor(Number(req.body?.value)) || 5));
    try { storage.db.prepare("INSERT INTO app_settings (key, value, updated_at) VALUES ('entryConcurrency', ?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at").run(String(v), Date.now()); } catch {}
    return { ok: true, value: v };
  });
  app.get('/settings/logs', async () => ({ retentionDays: getRetentionDays(storage, 'logRetentionDays', 30) }));
  app.post('/settings/logs', async (req: any) => {
    const body = req.body as any;
    const n = Number(body?.retentionDays ?? body?.retention_days);
    if (Number.isFinite(n) && n > 0) setSetting('logRetentionDays', String(Math.floor(n)));
    return { retentionDays: getRetentionDays(storage, 'logRetentionDays', 30) };
  });

  // 日志：支持 date 查询与分批
  app.post('/logs/refresh', async () => {
    try {
      const fs = await import('node:fs');
      const content = fs.readFileSync(process.env.LOG_PATH ?? 'data/daemon.log', 'utf8');
      const lines = content.split('\n');
      return { ok: true, count: lines.length };
    } catch { return { ok: true, count: 0 }; }
  });

  app.get('/logs', async (req: any) => {
    const date = req.query?.date;
    const hasPaging = req.query?.limit !== undefined || req.query?.offset !== undefined || date !== undefined || req.query?.q !== undefined || req.query?.level !== undefined;
    const limit = Number(req.query?.limit ?? 100) || 100;
    const offset = Number(req.query?.offset ?? 0) || 0;
    try {
      const fs = await import('node:fs');
      const content = fs.readFileSync(process.env.LOG_PATH ?? 'data/daemon.log', 'utf8');
      let lines = content.split('\n');
      if (date) {
        // 纯文本行含 ISO 日期字符串；pino JSON 行只有 epoch 毫秒 time 字段——两种都匹配当日（本地时区）
        const dayStart = new Date(`${date}T00:00:00`).getTime();
        const dayEndDate = new Date(dayStart);
        dayEndDate.setDate(dayEndDate.getDate() + 1);
        const dayEnd = dayEndDate.getTime();
        lines = lines.filter(l => {
          if (l.includes(String(date))) return true;
          const m = l.match(/"time":(\d{10,})/);
          if (!m) return false;
          const t = Number(m[1]);
          return Number.isFinite(t) && t >= dayStart && t < dayEnd;
        });
      }
      const q = req.query?.q ? String(req.query.q).toLowerCase() : '';
      if (q) lines = lines.filter(l => l.toLowerCase().includes(q));
      const levelRaw = req.query?.level ? String(req.query.level).toLowerCase() : '';
      if (levelRaw && levelRaw !== 'all') {
        // pino 级别：trace10 debug20 info30 warn40 error50 fatal60；level 参数表示最低级别（及以上）
        const levelMap: Record<string, number> = { trace: 10, debug: 20, info: 30, warn: 40, error: 50, fatal: 60 };
        const minLevel = levelMap[levelRaw] ?? (Number.isFinite(Number(levelRaw)) ? Number(levelRaw) : NaN);
        if (Number.isFinite(minLevel)) {
          lines = lines.filter(l => {
            const m = l.match(/"level":(\d{1,3})/);
            return !!m && Number(m[1]) >= minLevel;
          });
        }
      }
      const total = lines.length;
      const page = lines.slice(offset, offset + limit);
      if (!hasPaging) {
        return lines.slice(-100);
      }
      return { date: date ?? null, lines: page, total, offset, limit };
    } catch {
      if (!hasPaging) return [];
      return { date: date ?? null, lines: [], total: 0, offset, limit };
    }
  });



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
