/**
 * 守护进程路由（代理域）：代理池初始化/持久化/定时 ping 与刷新、代理相关 HTTP 路由。
 * 由 routes.ts 的 registerRoutes 调用，行为与原内嵌实现保持一致。
 */

import type { FastifyInstance } from 'fastify';
import { existsSync, readFileSync } from 'node:fs';
import { logger } from '../../infrastructure/logging/logger.js';
import { join } from 'node:path';
import { createProxyPool } from '../../application/proxy/proxy-pool.js';
import type { ProxyEndpoint, ProxyPool, ProxySubscription } from '../../application/proxy/proxy-pool.js';
import type { Storage } from '../../infrastructure/storage/storage.js';
import { env } from '../../infrastructure/config/env.js';

export interface ProxyRouteDeps {
  app: FastifyInstance;
  storage: Storage;
}

export interface ProxyRoutesContext {
  proxyPool: ProxyPool;
  applyProxySettingsSnapshot: () => void;
}

export function registerProxyRoutes({ app, storage }: ProxyRouteDeps): ProxyRoutesContext {
  // 代理池（多 IP）：Clash 订阅导入、健康检查、轮换选取（持久化到 SQLite：proxy_endpoints / proxy_subscriptions / proxy_settings）
  const proxyPool = createProxyPool(env.PROXY_ENABLED);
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
    try { logger.info({ scope: 'proxy' }, `settings applied at run start: ${JSON.stringify(p)}`); } catch {}
  }
  // 启动时从数据库恢复已保存的代理配置
  try {
    const enabledRow = storage.db.prepare("SELECT value FROM proxy_settings WHERE key='enabled'").get() as { value?: unknown };
    if (enabledRow) proxyPool.enabled = enabledRow.value === '1';
    const mpRow = storage.db.prepare("SELECT value FROM proxy_settings WHERE key='max_parallel'").get() as { value?: unknown };
    if (mpRow) proxyPool.maxParallel = Number(mpRow.value) || 5;
    const maRow = storage.db.prepare("SELECT value FROM proxy_settings WHERE key='max_active'").get() as { value?: unknown };
    if (maRow) proxyPool.maxActive = Number(maRow.value) || 10;
    const rifRow = storage.db.prepare("SELECT value FROM proxy_settings WHERE key='refresh_interval_ms'").get() as { value?: unknown };
    if (rifRow) proxyPool.refreshIntervalMs = Number(rifRow.value) || 86400000;
    const arRow = storage.db.prepare("SELECT value FROM proxy_settings WHERE key='auto_refresh'").get() as { value?: unknown };
    if (arRow) proxyPool.autoRefresh = arRow.value === '1';
    const pifRow = storage.db.prepare("SELECT value FROM proxy_settings WHERE key='ping_interval_ms'").get() as { value?: unknown };
    if (pifRow) proxyPool.pingIntervalMs = Number(pifRow.value) || 600000;
    const mprRow = storage.db.prepare("SELECT value FROM proxy_settings WHERE key='max_proxy_retries'").get() as { value?: unknown };
    if (mprRow) proxyPool.maxProxyRetries = Number(mprRow.value) || 3;
    const pdRow = storage.db.prepare("SELECT value FROM proxy_settings WHERE key='ping_degraded_threshold'").get() as { value?: unknown };
    if (pdRow) proxyPool.thresholds.pingDegraded = Number(pdRow.value) || 3;
    const puRow = storage.db.prepare("SELECT value FROM proxy_settings WHERE key='ping_unhealthy_threshold'").get() as { value?: unknown };
    if (puRow) proxyPool.thresholds.pingUnhealthy = Number(puRow.value) || 6;
    const prRow = storage.db.prepare("SELECT value FROM proxy_settings WHERE key='ping_remove_threshold'").get() as { value?: unknown };
    if (prRow) proxyPool.thresholds.pingRemove = Number(prRow.value) || 9;
    const sfrRow = storage.db.prepare("SELECT value FROM proxy_settings WHERE key='subscription_fail_remove_threshold'").get() as { value?: unknown };
    if (sfrRow) proxyPool.thresholds.subscriptionFailRemove = Number(sfrRow.value) || 5;
    const rows = storage.db.prepare('SELECT * FROM proxy_endpoints').all() as unknown as {
      id: string; host: string; port: number; protocol: 'http' | 'socks5'; healthy: number; latency: number;
      last_check: number; last_success_at?: number; ping_fail_count?: number; fail_count: number; priority?: number; active: number; upstream_subscription?: string | null;
    }[];
    for (const r of rows) proxyPool.endpoints.push({
      id: r.id, host: r.host, port: r.port, protocol: r.protocol,
      healthy: !!r.healthy, latency: r.latency, lastCheck: r.last_check,
      lastSuccessAt: r.last_success_at ?? 0, pingFailCount: r.ping_fail_count ?? 0,
      failCount: r.fail_count, priority: r.priority ?? 100, active: !!r.active,
      upstreamSubscription: r.upstream_subscription ?? null,
    });
    // 端点加载完成后重新应用上限，裁剪超限的激活节点
    proxyPool.maxActive = proxyPool.maxActive;
    const subs = storage.db.prepare('SELECT * FROM proxy_subscriptions').all() as unknown as {
      id?: string; url: string; fail_count?: number; last_refresh_at?: number; last_error?: string | null; status?: ProxySubscription['status']; removed_at?: number | null;
    }[];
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
  const proxyLog = (msg: string) => { try { logger.info({ scope: 'proxy' }, msg); } catch {} };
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
      } catch (e) {
        proxyLog(`auto-ping failed: ${e instanceof Error ? e.message : String(e)}`);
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
        const beforeMeta = new Map(proxyPool.subscriptions.map((s) => [s.url, { failCount: s.failCount, lastError: s.lastError, lastRefreshAt: s.lastRefreshAt, status: s.status }]));
        const n = await proxyPool.refreshAll();
        const removed = [...beforeUrls].filter(u => !proxyPool.subscriptionUrls.includes(u));
        for (const u of removed) {
          proxyLog(`subscription auto-removed (refresh failures): ${u}`);
          const meta = beforeMeta.get(u) ?? { failCount: null, lastError: null, lastRefreshAt: null, status: null };
          try { storage.db.prepare('INSERT INTO audit_log (id,task_id,actor,action,target,result,ts,meta) VALUES (?,?,?,?,?,?,?,?)').run(`sub-auto-${Date.now()}-${Math.random().toString(36).slice(2)}`, null, 'system', 'subscription_auto_removed', u, 'removed', Date.now(), JSON.stringify({ failCount: meta.failCount ?? null, lastError: meta.lastError ?? null, lastRefreshAt: meta.lastRefreshAt ?? null, status: meta.status ?? null })); } catch {}
        }
        saveProxy();
        proxyLog(`auto-refresh: imported ${n} (total ${proxyPool.endpoints.length}, subs ${proxyPool.subscriptions.length})`);
      } catch (e) {
        proxyLog(`auto-refresh failed: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    setTimeout(runRefreshLoop, proxyPool.refreshIntervalMs);
  };
  setTimeout(runRefreshLoop, proxyPool.refreshIntervalMs);
  const fetchSubscription = async (url: string) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 30000);
    let res: Response;
    try { res = await fetch(url, { signal: controller.signal }); }
    finally { clearTimeout(timer); }
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const text = await res.text();
    proxyPool.addSubscription(url);
    const sub = proxyPool.subscriptions.find((s) => s.url === url);
    const n = proxyPool.importFromClashYaml(text, sub?.id ?? url);
    saveProxy();
    return n;
  };
  const sortSubs = (subs: ProxySubscription[]) => subs.map((s) => ({
    id: s.id,
    url: s.url,
    endpointCount: proxyPool.endpoints.filter(e => e.upstreamSubscription === s.id || e.upstreamSubscription === s.url).length,
    failCount: s.failCount,
    lastRefreshAt: s.lastRefreshAt,
    lastError: s.lastError,
    status: s.status,
    removedAt: s.removedAt,
  }));
  const sortEndpoints = () => proxyPool.endpoints.slice().sort((a: ProxyEndpoint, b: ProxyEndpoint) => {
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
  app.post('/proxy/enabled', async (req) => {
    const body = (req.body ?? null) as { enabled?: unknown } | null;
    proxyPool.enabled = !!body?.enabled;
    saveProxy();
    proxyLog(`proxy ${proxyPool.enabled ? 'enabled' : 'disabled'}`);
    return { enabled: proxyPool.enabled };
  });
  app.post('/proxy/max-parallel', async (req) => {
    const body = (req.body ?? null) as { maxParallel?: unknown } | null;
    const v = Number(body?.maxParallel);
    if (!Number.isFinite(v) || v < 1) return { error: 'invalid maxParallel' };
    const pendingMp = ensurePendingProxySettings();
    pendingMp.maxParallel = v;
    saveProxy();
    proxyLog(`proxy maxParallel saved (pending apply at next run): ${pendingMp.maxParallel}`);
    return { ok: true, applied: false, maxParallel: pendingMp.maxParallel };
  });
  app.post('/proxy/max-active', async (req) => {
    const body = (req.body ?? null) as { maxActive?: unknown } | null;
    const v = Number(body?.maxActive);
    if (!Number.isFinite(v) || v < 1) return { error: 'invalid maxActive' };
    const pendingMa = ensurePendingProxySettings();
    pendingMa.maxActive = v;
    saveProxy();
    proxyLog(`proxy maxActive saved (pending apply at next run): ${pendingMa.maxActive}`);
    return { ok: true, applied: false, maxActive: pendingMa.maxActive };
  });
  app.post('/proxy/import', async (req) => {
    const body = (req.body ?? null) as { subscriptionUrl?: unknown; yaml?: unknown } | null;
    const subUrl = body?.subscriptionUrl ?? null;
    if (typeof subUrl === 'string' && subUrl) proxyPool.addSubscription(subUrl);
    const sub = (typeof subUrl === 'string' && subUrl) ? proxyPool.subscriptions.find((s) => s.url === subUrl) : null;
    const n = proxyPool.importFromClashYaml(String(body?.yaml ?? ''), sub?.id ?? (typeof subUrl === 'string' ? subUrl : null));
    saveProxy();
    proxyLog(`imported ${n} endpoints from YAML (total ${proxyPool.endpoints.length})`);
    return { imported: n, total: proxyPool.endpoints.length, subscription: subUrl ? { id: sub?.id ?? null, url: subUrl, endpointCount: proxyPool.endpoints.filter((e) => e.upstreamSubscription === (sub?.id ?? subUrl)).length } : null };
  });
  app.post('/proxy/import-url', async (req) => {
    const body = (req.body ?? null) as { url?: unknown } | null;
    const url = typeof body?.url === 'string' ? body.url : null;
    if (!url) return { error: 'url required' };
    try {
      const n = await fetchSubscription(url);
      proxyLog(`imported ${n} endpoints from URL ${url} (total ${proxyPool.endpoints.length})`);
      const sub = proxyPool.subscriptions.find((s) => s.url === url);
      const sid = sub?.id ?? url;
      const epCount = proxyPool.endpoints.filter((e) => e.upstreamSubscription === sid || e.upstreamSubscription === url).length;
      return { imported: n, updated: Math.max(0, epCount - n), total: proxyPool.endpoints.length, subscription: sub ? { id: sub.id, url: sub.url, endpointCount: epCount, failCount: sub.failCount, lastRefreshAt: sub.lastRefreshAt, lastError: sub.lastError, status: sub.status } : null };
    } catch (e) {
      const em = e instanceof Error ? e.message : String(e);
      proxyLog(`import-url failed: ${em}`);
      return { error: em };
    }
  });
  app.post('/proxy/remove-subscription', async (req) => {
    const body = (req.body ?? null) as { url?: unknown; removeEndpoints?: unknown } | null;
    const url = typeof body?.url === 'string' ? body.url : null;
    if (!url) return { error: 'url required' };
    const __sub = proxyPool.subscriptions.find((s) => s.url === url || s.id === url);
    const __sid = (__sub?.id ?? (url as string));
    const affectedEndpointsList = proxyPool.endpoints.filter((e) => e.upstreamSubscription === __sid);
    const affected = affectedEndpointsList.length;
    const removeEndpoints = !!body?.removeEndpoints;
    proxyPool.removeSubscription(__sid as string);
    if (removeEndpoints) {
      for (const e of affectedEndpointsList) proxyPool.deleteEndpoint(e.id);
    }
    saveProxy();
    proxyLog(`removed subscription ${url} (affected endpoints ${affected})`);
    try { storage.db.prepare('INSERT INTO audit_log (id,task_id,actor,action,target,result,ts,meta) VALUES (?,?,?,?,?,?,?,?)').run(`sub-remove-${Date.now()}`, null, 'user', 'subscription_removed', url, 'ok', Date.now(), JSON.stringify({ affectedEndpoints: affected, removeEndpoints })); } catch {}
    return { removedSubscription: url, affectedEndpoints: affected, removedEndpoints: removeEndpoints ? affected : 0, subscriptions: sortSubs(proxyPool.subscriptions) };
  });
  app.post('/proxy/refresh', async (req) => {
    const body = (req.body ?? null) as { url?: unknown } | null;
    const url = typeof body?.url === 'string' ? body.url : null;
    try {
      let imported = 0;
      const beforeUrls = new Set(proxyPool.subscriptionUrls);
      // capture subscription metadata before refresh/auto-remove (F5)
      const beforeMeta = new Map(proxyPool.subscriptions.map((s) => [s.url, { failCount: s.failCount, lastError: s.lastError, lastRefreshAt: s.lastRefreshAt, status: s.status }]));
      if (url) {
        imported = await proxyPool.refreshSubscription(url);
      } else {
        if (proxyPool.subscriptions.length === 0) return { error: 'no subscription url saved' };
        imported = await proxyPool.refreshAll();
      }
      const removed = [...beforeUrls].filter(u => !proxyPool.subscriptionUrls.includes(u));
      for (const u of removed) {
        proxyLog(`subscription auto-removed (refresh failures): ${u}`);
        const meta = beforeMeta.get(u) ?? { failCount: null, lastError: null, lastRefreshAt: null, status: null };
        try { storage.db.prepare('INSERT INTO audit_log (id,task_id,actor,action,target,result,ts,meta) VALUES (?,?,?,?,?,?,?,?)').run(`sub-auto-${Date.now()}-${Math.random().toString(36).slice(2)}`, null, 'system', 'subscription_auto_removed', u, 'removed', Date.now(), JSON.stringify({ failCount: meta.failCount ?? null, lastError: meta.lastError ?? null, lastRefreshAt: meta.lastRefreshAt ?? null, status: meta.status ?? null })) } catch {}
      }
      const __sub = url ? proxyPool.subscriptions.find((s) => s.url === url || s.id === url) : null;
      const __sid = __sub?.id ?? (url as unknown as string | null);
      const updated = url
        ? Math.max(0, proxyPool.endpoints.filter((e) => e.upstreamSubscription === __sid).length - imported)
        : Math.max(0, proxyPool.endpoints.filter((e) => e.upstreamSubscription !== null).length - imported);
      saveProxy();
      proxyLog(`refreshed ${url ?? 'all'}: imported ${imported} (total ${proxyPool.endpoints.length})`);
      return { imported, updated, removedSubscriptions: removed, total: proxyPool.endpoints.length };
    } catch (e) {
      const em = e instanceof Error ? e.message : String(e);
      proxyLog(`refresh failed: ${em}`);
      return { error: em };
    }
  });
  app.post('/proxy/refresh-subscription', async (req) => {
    const body = (req.body ?? null) as { url?: unknown } | null;
    const url = typeof body?.url === 'string' ? body.url : null;
    if (!url) return { error: 'url required' };
    try {
      const beforeUrls = new Set(proxyPool.subscriptionUrls);
      const n = await proxyPool.refreshSubscription(url);
      const removed = [...beforeUrls].filter(u => !proxyPool.subscriptionUrls.includes(u));
      saveProxy();
      return { url, imported: n, removed: removed.length > 0, removedSubscriptions: removed, total: proxyPool.endpoints.length };
    } catch (e) {
      return { error: e instanceof Error ? e.message : String(e) };
    }
  });
  app.post('/proxy/settings', async (req) => {
    const body = (req.body ?? null) as {
      refreshIntervalMs?: unknown; autoRefresh?: unknown; pingIntervalMs?: unknown; maxProxyRetries?: unknown;
      thresholds?: { pingDegraded?: unknown; pingUnhealthy?: unknown; pingRemove?: unknown; subscriptionFailRemove?: unknown };
      maxParallel?: unknown; maxActive?: unknown;
    } | null;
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
  app.post('/proxy/delete-endpoint', async (req) => {
    const body = (req.body ?? null) as { id?: unknown } | null;
    if (!body?.id) return { error: 'id required' };
    proxyPool.deleteEndpoint(String(body.id));
    saveProxy();
    proxyLog(`deleted endpoint ${body.id}`);
    return { total: proxyPool.endpoints.length };
  });
  app.post('/proxy/set-active', async (req) => {
    const body = (req.body ?? null) as { id?: unknown; active?: unknown } | null;
    if (!body?.id) return { error: 'id required' };
    const ok = proxyPool.setActive(String(body.id), !!body.active);
    if (!ok) return { error: 'active pool full (max 10)' };
    saveProxy();
    proxyLog(`endpoint ${body.id} active=${!!body.active}`);
    return { ok: true };
  });
  app.post('/proxy/pick', async () => {
    const ep = proxyPool.pick();
    return { endpoint: ep ?? null };
  });
  return { proxyPool, applyProxySettingsSnapshot };
}
