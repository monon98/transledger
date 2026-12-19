/**
 * 守护进程路由（代理域）：代理池初始化/持久化/定时 ping 与刷新、代理相关 HTTP 路由。
 * 由 routes.ts 的 registerRoutes 调用，行为与原内嵌实现保持一致。
 */

import type { FastifyInstance } from 'fastify';
import { existsSync, readFileSync } from 'node:fs';
import { logger } from '../../../infrastructure/logging/logger.js';
import { join } from 'node:path';
import { createProxyPool } from '../../../application/proxy/proxy-pool.js';
import type { ProxyEndpoint, ProxyPool, ProxySubscription } from '../../../application/proxy/proxy-pool.js';
import type { Storage } from '../../../infrastructure/storage/storage.js';
import { env } from '../../../config/env.js';
import { getProxySetting, setProxySetting } from '../../../infrastructure/storage/repositories/settings.js';
import { clearProxyTables, insertProxyEndpoint, insertProxySubscription, listProxyEndpoints, listProxySubscriptions } from '../../../infrastructure/storage/repositories/proxy.js';
import { insertAudit } from '../../../infrastructure/storage/repositories/audit.js';
import { logSwallowed } from '../../../infrastructure/logging/logger.js';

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
  let pendingProxySettings: { refreshIntervalMs: number; autoRefresh: boolean; pingIntervalMs: number; maxProxyRetries: number; thresholds: { pingDegraded: number; pingUnhealthy: number; pingRemove: number; subscriptionFailRemove: number }; maxParallel: number; maxActive: number; pickStrategy: string } | null = null;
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
      pickStrategy: p?.pickStrategy ?? proxyPool.pickStrategy,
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
        pickStrategy: proxyPool.pickStrategy,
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
    proxyPool.setPickStrategy(p.pickStrategy);
    proxyPool.maxActive = proxyPool.maxActive; // eslint-disable-line no-self-assign -- 触发 setter 按新上限裁剪激活池
    pendingProxySettings = null;
    try { saveProxy(); } catch (e) { logSwallowed('proxy-routes.ts', e); }
    try { logger.info({ scope: 'proxy' }, `settings applied at run start: ${JSON.stringify(p)}`); } catch (e) { logSwallowed('proxy-routes.ts', e); }
  }
  // 启动时从数据库恢复已保存的代理配置
  try {
    const enabledVal = getProxySetting(storage.db, 'enabled');
    if (enabledVal !== undefined) proxyPool.enabled = enabledVal === '1';
    const mpVal = getProxySetting(storage.db, 'max_parallel');
    if (mpVal !== undefined) proxyPool.maxParallel = Number(mpVal) || 5;
    const maVal = getProxySetting(storage.db, 'max_active');
    if (maVal !== undefined) proxyPool.maxActive = Number(maVal) || 10;
    const psVal = getProxySetting(storage.db, 'pick_strategy');
    if (psVal !== undefined) proxyPool.setPickStrategy(psVal);
    const rifVal = getProxySetting(storage.db, 'refresh_interval_ms');
    if (rifVal !== undefined) proxyPool.refreshIntervalMs = Number(rifVal) || 86400000;
    const arVal = getProxySetting(storage.db, 'auto_refresh');
    if (arVal !== undefined) proxyPool.autoRefresh = arVal === '1';
    const pifVal = getProxySetting(storage.db, 'ping_interval_ms');
    if (pifVal !== undefined) proxyPool.pingIntervalMs = Number(pifVal) || 600000;
    const mprVal = getProxySetting(storage.db, 'max_proxy_retries');
    if (mprVal !== undefined) proxyPool.maxProxyRetries = Number(mprVal) || 3;
    const pdVal = getProxySetting(storage.db, 'ping_degraded_threshold');
    if (pdVal !== undefined) proxyPool.thresholds.pingDegraded = Number(pdVal) || 3;
    const puVal = getProxySetting(storage.db, 'ping_unhealthy_threshold');
    if (puVal !== undefined) proxyPool.thresholds.pingUnhealthy = Number(puVal) || 6;
    const prVal = getProxySetting(storage.db, 'ping_remove_threshold');
    if (prVal !== undefined) proxyPool.thresholds.pingRemove = Number(prVal) || 9;
    const sfrVal = getProxySetting(storage.db, 'subscription_fail_remove_threshold');
    if (sfrVal !== undefined) proxyPool.thresholds.subscriptionFailRemove = Number(sfrVal) || 5;
    const rows = listProxyEndpoints(storage.db);
    for (const r of rows) proxyPool.endpoints.push({
      id: r.id, host: r.host, port: r.port, protocol: r.protocol,
      healthy: !!r.healthy, latency: r.latency, lastCheck: r.last_check,
      lastSuccessAt: r.last_success_at ?? 0, pingFailCount: r.ping_fail_count ?? 0,
      failCount: r.fail_count, priority: r.priority ?? 100, active: !!r.active,
      upstreamSubscription: r.upstream_subscription ?? null,
      ...(r.username ? { username: r.username } : {}),
      ...(r.password ? { password: r.password } : {}),
    });
    // 端点加载完成后重新应用上限，裁剪超限的激活节点（经 setter 触发裁剪；用局部变量避免自赋值写法）
    const currentMaxActive = proxyPool.maxActive;
    proxyPool.maxActive = currentMaxActive;
    const subs = listProxySubscriptions(storage.db);
    for (const s of subs) {
      proxyPool.addSubscription(s.url, s.id ?? undefined);
      const sub = proxyPool.subscriptions.find(x => x.url === s.url);
      if (sub) {
        if (s.id) sub.id = s.id;
        sub.failCount = s.fail_count ?? 0;
        sub.lastRefreshAt = s.last_refresh_at ?? 0;
        sub.lastError = s.last_error ?? null;
        sub.status = (s.status ?? 'active') as typeof sub.status;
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
    } catch (e) { logSwallowed('proxy-routes.ts', e); }
  } catch (e) { logSwallowed('proxy-routes.ts', e); }
  function saveProxy() {
    try {
      const db = storage.db;
      clearProxyTables(db);
      for (const e of proxyPool.endpoints) insertProxyEndpoint(db, { id: e.id, host: e.host, port: e.port, protocol: e.protocol, healthy: e.healthy ? 1 : 0, latency: e.latency, lastCheck: e.lastCheck, failCount: e.failCount, active: e.active ? 1 : 0, upstreamSubscription: e.upstreamSubscription, pingFailCount: e.pingFailCount, priority: e.priority, lastSuccessAt: e.lastSuccessAt, username: e.username ?? null, password: e.password ?? null });
      for (const s of proxyPool.subscriptions) insertProxySubscription(db, { id: s.id, url: s.url, failCount: s.failCount, lastRefreshAt: s.lastRefreshAt, lastError: s.lastError, status: s.status, removedAt: s.removedAt });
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
        ['pick_strategy', eff.pickStrategy],
      ];
      for (const [k,v] of settings) setProxySetting(db, k, v);
    } catch (e) { logSwallowed('proxy-routes.ts', e); }
  };
  const proxyLog = (msg: string) => { try { logger.info({ scope: 'proxy' }, msg); } catch (e) { logSwallowed('proxy-routes.ts', e); } };
  // 备选池定时 ping（按 pingIntervalMs），仅在代理启用时执行
  const runPingLoop = async () => {
    if (proxyPool.enabled) {
      try {
        const before = proxyPool.endpoints.length;
        await proxyPool.healthCheck();
        for (const id of (proxyPool.removedEndpoints ?? [])) {
          try { insertAudit(storage.db, { id: `ep-removed-${Date.now()}-${Math.random().toString(36).slice(2)}`, taskId: null, actor: 'system', action: 'endpoint_removed_ping_failed', target: id, result: 'removed', ts: Date.now(), meta: '{}' }); } catch (e) { logSwallowed('proxy-routes.ts', e); }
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
          try { insertAudit(storage.db, { id: `sub-auto-${Date.now()}-${Math.random().toString(36).slice(2)}`, taskId: null, actor: 'system', action: 'subscription_auto_removed', target: u, result: 'removed', ts: Date.now(), meta: JSON.stringify({ failCount: meta.failCount ?? null, lastError: meta.lastError ?? null, lastRefreshAt: meta.lastRefreshAt ?? null, status: meta.status ?? null }) }); } catch (e) { logSwallowed('proxy-routes.ts', e); }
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
    try {
      const n = proxyPool.importFromClashYaml(text, sub?.id ?? url);
      if (sub) {
        sub.failCount = 0;
        sub.lastRefreshAt = Date.now();
        sub.lastError = null;
        sub.status = 'active';
        sub.removedAt = null;
      }
      saveProxy();
      return n;
    } catch (e) {
      if (sub) {
        sub.failCount++;
        sub.lastRefreshAt = Date.now();
        sub.lastError = e instanceof Error ? e.message : String(e);
        sub.status = 'failing';
      }
      saveProxy();
      throw e;
    }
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
  const sortEndpoints = () => proxyPool.endpoints.map((e) => { const { username: _u, password: _p, ...rest } = e; return { ...rest, hasCredentials: !!(e.username || e.password) }; }).sort((a, b) => {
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
    pickStrategy: proxyPool.pickStrategy,
    refreshIntervalMs: proxyPool.refreshIntervalMs,
    autoRefresh: effectiveProxySettings().autoRefresh,
    pingIntervalMs: proxyPool.pingIntervalMs,
    thresholds: proxyPool.thresholds,
    endpoints: sortEndpoints(),
    subscriptions: sortSubs(proxyPool.subscriptions),
    subscriptionUrls: proxyPool.subscriptionUrls,
    refreshProgress: proxyPool.refreshProgress,
  }));
  app.post('/proxy/enabled', { schema: { body: { type: 'object', required: ['enabled'], properties: { enabled: { type: 'boolean' } }, additionalProperties: false } } }, async (req) => {
    const body = (req.body ?? null) as { enabled?: unknown } | null;
    proxyPool.enabled = !!body?.enabled;
    saveProxy();
    proxyLog(`proxy ${proxyPool.enabled ? 'enabled' : 'disabled'}`);
    return { enabled: proxyPool.enabled };
  });
  app.post('/proxy/max-parallel', { schema: { body: { type: 'object', required: ['maxParallel'], properties: { maxParallel: { type: 'number' } }, additionalProperties: false } } }, async (req) => {
    const body = (req.body ?? null) as { maxParallel?: unknown } | null;
    const v = Number(body?.maxParallel);
    if (!Number.isFinite(v) || v < 1) return { error: 'invalid maxParallel' };
    const pendingMp = ensurePendingProxySettings();
    pendingMp.maxParallel = v;
    saveProxy();
    proxyLog(`proxy maxParallel saved (pending apply at next run): ${pendingMp.maxParallel}`);
    return { ok: true, applied: false, maxParallel: pendingMp.maxParallel };
  });
  app.post('/proxy/max-active', { schema: { body: { type: 'object', required: ['maxActive'], properties: { maxActive: { type: 'number' } }, additionalProperties: false } } }, async (req) => {
    const body = (req.body ?? null) as { maxActive?: unknown } | null;
    const v = Number(body?.maxActive);
    if (!Number.isFinite(v) || v < 1) return { error: 'invalid maxActive' };
    const pendingMa = ensurePendingProxySettings();
    pendingMa.maxActive = v;
    saveProxy();
    proxyLog(`proxy maxActive saved (pending apply at next run): ${pendingMa.maxActive}`);
    return { ok: true, applied: false, maxActive: pendingMa.maxActive };
  });
  app.post('/proxy/import', { schema: { body: { type: 'object', properties: { subscriptionUrl: { type: 'string' }, yaml: { type: 'string' } } } } }, async (req) => {
    const body = (req.body ?? null) as { subscriptionUrl?: unknown; yaml?: unknown } | null;
    const subUrl = body?.subscriptionUrl ?? null;
    const existedBefore = typeof subUrl === 'string' && subUrl ? !!proxyPool.subscriptions.find((s) => s.url === subUrl) : false;
    if (typeof subUrl === 'string' && subUrl) proxyPool.addSubscription(subUrl);
    const sub = (typeof subUrl === 'string' && subUrl) ? proxyPool.subscriptions.find((s) => s.url === subUrl) : null;
    try {
      const n = proxyPool.importFromClashYaml(String(body?.yaml ?? ''), sub?.id ?? (typeof subUrl === 'string' ? subUrl : null));
      saveProxy();
      proxyLog(`imported ${n} endpoints from YAML (total ${proxyPool.endpoints.length})`);
      return { imported: n, total: proxyPool.endpoints.length, subscription: subUrl ? { id: sub?.id ?? null, url: subUrl, endpointCount: proxyPool.endpoints.filter((e) => e.upstreamSubscription === (sub?.id ?? subUrl)).length } : null };
    } catch (e) {
      const em = e instanceof Error ? e.message : String(e);
      if (typeof subUrl === 'string' && subUrl && !existedBefore) proxyPool.removeSubscription(subUrl);
      proxyLog(`import YAML failed: ${em}`);
      return { error: em };
    }
  });
  app.post('/proxy/import-url', { schema: { body: { type: 'object', required: ['url'], properties: { url: { type: 'string' } } } } }, async (req) => {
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
  app.post('/proxy/remove-subscription', { schema: { body: { type: 'object', required: ['url'], properties: { url: { type: 'string' }, removeEndpoints: { type: 'boolean' } } } } }, async (req) => {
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
    try { insertAudit(storage.db, { id: `sub-remove-${Date.now()}`, taskId: null, actor: 'user', action: 'subscription_removed', target: url, result: 'ok', ts: Date.now(), meta: JSON.stringify({ affectedEndpoints: affected, removeEndpoints }) }); } catch (e) { logSwallowed('proxy-routes.ts', e); }
    return { removedSubscription: url, affectedEndpoints: affected, removedEndpoints: removeEndpoints ? affected : 0, subscriptions: sortSubs(proxyPool.subscriptions) };
  });
  app.post('/proxy/refresh', { schema: { body: { type: 'object', properties: { url: { type: 'string' } } } } }, async (req) => {
    const body = (req.body ?? null) as { url?: unknown } | null;
    const url = typeof body?.url === 'string' ? body.url : null;
    try {
      let imported = 0;
      const targetUrls = url ? [url] : proxyPool.subscriptions.map((s) => s.url);
      if (!url && targetUrls.length === 0) return { error: 'no subscription url saved' };
      if (!url && proxyPool.refreshInProgress) return { error: '订阅刷新正在进行中', busy: true, refreshProgress: proxyPool.refreshProgress };
      const beforeUrls = new Set(proxyPool.subscriptionUrls);
      // capture subscription metadata before refresh/auto-remove (F5)
      const beforeMeta = new Map(proxyPool.subscriptions.map((s) => [s.url, { failCount: s.failCount, lastError: s.lastError, lastRefreshAt: s.lastRefreshAt, status: s.status }]));
      if (url) {
        imported = await proxyPool.refreshSubscription(url);
      } else {
        imported = await proxyPool.refreshAll();
      }
      const removed = [...beforeUrls].filter(u => !proxyPool.subscriptionUrls.includes(u));
      for (const u of removed) {
        proxyLog(`subscription auto-removed (refresh failures): ${u}`);
        const meta = beforeMeta.get(u) ?? { failCount: null, lastError: null, lastRefreshAt: null, status: null };
        try { insertAudit(storage.db, { id: `sub-auto-${Date.now()}-${Math.random().toString(36).slice(2)}`, taskId: null, actor: 'system', action: 'subscription_auto_removed', target: u, result: 'removed', ts: Date.now(), meta: JSON.stringify({ failCount: meta.failCount ?? null, lastError: meta.lastError ?? null, lastRefreshAt: meta.lastRefreshAt ?? null, status: meta.status ?? null }) }) } catch (e) { logSwallowed('proxy-routes.ts', e); }
      }
      const __sub = url ? proxyPool.subscriptions.find((s) => s.url === url || s.id === url) : null;
      const __sid = __sub?.id ?? url;
      const updated = url
        ? Math.max(0, proxyPool.endpoints.filter((e) => e.upstreamSubscription === __sid).length - imported)
        : Math.max(0, proxyPool.endpoints.filter((e) => e.upstreamSubscription !== null).length - imported);
      const failures: Array<{ url: string; error: string; failCount: number; removed: boolean }> = [];
      for (const u of targetUrls) {
        const rec = proxyPool.subscriptionRefreshResult(u);
        if (rec?.error) failures.push({ url: rec.url, error: rec.error, failCount: rec.failCount, removed: rec.removed });
      }
      saveProxy();
      proxyLog(`refreshed ${url ?? 'all'}: imported ${imported} (total ${proxyPool.endpoints.length})`);
      return { imported, updated, removedSubscriptions: removed, failures, total: proxyPool.endpoints.length };
    } catch (e) {
      const em = e instanceof Error ? e.message : String(e);
      proxyLog(`refresh failed: ${em}`);
      return { error: em };
    }
  });
  app.post('/proxy/refresh-subscription', { schema: { body: { type: 'object', properties: { url: { type: 'string' } } } } }, async (req) => {
    const body = (req.body ?? null) as { url?: unknown } | null;
    const url = typeof body?.url === 'string' ? body.url : null;
    if (!url) return { error: 'url required' };
    try {
      const beforeUrls = new Set(proxyPool.subscriptionUrls);
      const beforeMeta = new Map(proxyPool.subscriptions.map((s) => [s.url, { failCount: s.failCount, lastError: s.lastError, lastRefreshAt: s.lastRefreshAt, status: s.status }]));
      const beforeSub = proxyPool.subscriptions.find((s) => s.url === url || s.id === url);
      const n = await proxyPool.refreshSubscription(url);
      const afterSub = proxyPool.subscriptions.find((s) => s.url === url || s.id === url);
      const removed = [...beforeUrls].filter(u => !proxyPool.subscriptionUrls.includes(u));
      const rec = proxyPool.subscriptionRefreshResult(url);
      const removedNow = removed.length > 0 || !!rec?.removed;
      saveProxy();
      for (const u of removed) {
        proxyLog(`subscription auto-removed (refresh failures): ${u}`);
        const meta = beforeMeta.get(u) ?? { failCount: null, lastError: null, lastRefreshAt: null, status: null };
        try { insertAudit(storage.db, { id: `sub-auto-${Date.now()}-${Math.random().toString(36).slice(2)}`, taskId: null, actor: 'system', action: 'subscription_auto_removed', target: u, result: 'removed', ts: Date.now(), meta: JSON.stringify({ failCount: meta.failCount ?? null, lastError: meta.lastError ?? null, lastRefreshAt: meta.lastRefreshAt ?? null, status: meta.status ?? null }) }); } catch (e) { logSwallowed('proxy-routes.ts', e); }
      }
      if (rec?.error) {
        return {
          error: removedNow ? `已达失败阈值自动移除订阅：${rec.error}` : rec.error,
          lastError: rec.error,
          removed: removedNow,
          removedSubscriptions: removed,
          failCount: rec.failCount,
          imported: n,
          total: proxyPool.endpoints.length,
        };
      }
      if (!beforeSub && !afterSub) return { error: 'subscription not found or refresh failed' };
      return { url, imported: n, removed: removedNow, removedSubscriptions: removed, failures: [], total: proxyPool.endpoints.length };
    } catch (e) {
      return { error: e instanceof Error ? e.message : String(e) };
    }
  });
  app.post('/proxy/settings', { schema: { body: { type: 'object', properties: { refreshIntervalMs: { type: 'number' }, autoRefresh: { type: 'boolean' }, pingIntervalMs: { type: 'number' }, maxProxyRetries: { type: 'number' }, thresholds: { type: 'object' }, maxParallel: { type: 'number' }, maxActive: { type: 'number' }, pickStrategy: { type: 'string' } }, additionalProperties: false } } }, async (req) => {
    const body = (req.body ?? null) as {
      refreshIntervalMs?: unknown; autoRefresh?: unknown; pingIntervalMs?: unknown; maxProxyRetries?: unknown;
      thresholds?: { pingDegraded?: unknown; pingUnhealthy?: unknown; pingRemove?: unknown; subscriptionFailRemove?: unknown };
      maxParallel?: unknown; maxActive?: unknown; pickStrategy?: unknown;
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
    if (body?.pickStrategy !== undefined) {
      const v = String(body.pickStrategy);
      if (v !== 'latency_rr' && v !== 'round_robin' && v !== 'fastest') return { error: 'invalid pickStrategy' };
      pending.pickStrategy = v;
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
      pickStrategy: eff.pickStrategy,
      enabled: proxyPool.enabled,
      pending: !!pendingProxySettings,
    };
  });
  app.post('/proxy/health', async () => {
    await proxyPool.healthCheck();
    for (const id of (proxyPool.removedEndpoints ?? [])) {
      try { insertAudit(storage.db, { id: `ep-removed-${Date.now()}-${Math.random().toString(36).slice(2)}`, taskId: null, actor: 'system', action: 'endpoint_removed_ping_failed', target: id, result: 'removed', ts: Date.now(), meta: '{}' }); } catch (e) { logSwallowed('proxy-routes.ts', e); }
    }
    if (proxyPool.removedEndpoints) proxyPool.removedEndpoints.length = 0;
    saveProxy();
    const healthy = proxyPool.endpoints.filter(e => e.healthy).length;
    proxyLog(`health check: ${healthy}/${proxyPool.endpoints.length} healthy`);
    return { endpoints: sortEndpoints() };
  });
  app.post('/proxy/delete-endpoint', { schema: { body: { type: 'object', required: ['id'], properties: { id: { type: 'string' } } } } }, async (req) => {
    const body = (req.body ?? null) as { id?: unknown } | null;
    if (!body?.id) return { error: 'id required' };
    proxyPool.deleteEndpoint(String(body.id));
    saveProxy();
    proxyLog(`deleted endpoint ${body.id}`);
    return { total: proxyPool.endpoints.length };
  });
  app.post('/proxy/set-active', { schema: { body: { type: 'object', required: ['id'], properties: { id: { type: 'string' }, active: { type: 'boolean' } } } } }, async (req) => {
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
