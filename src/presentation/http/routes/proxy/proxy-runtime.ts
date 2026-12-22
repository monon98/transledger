/**
 * 代理池路由运行层：定时 ping 与订阅刷新循环、单订阅拉取导入、订阅/端点视图排序。
 * 由 proxy-routes.ts 入口创建并调用 start() 启动自重臂定时器。
 */

import type { ProxyPool, ProxySubscription } from '../../../../application/proxy/proxy-pool.js';
import type { Storage } from '../../../../infrastructure/storage/storage.js';
import { insertAudit } from '../../../../infrastructure/storage/repositories/audit.js';
import { logSwallowed } from '../../../../infrastructure/logging/logger.js';

export interface ProxyRuntimeDeps {
  storage: Storage;
  proxyPool: ProxyPool;
  saveProxy: () => void;
  proxyLog: (msg: string) => void;
}

export function createProxyRuntime({ storage, proxyPool, saveProxy, proxyLog }: ProxyRuntimeDeps) {
  // 备选池定时 ping（按 pingIntervalMs），仅在代理启用时执行
  const runPingLoop = async () => {
    if (proxyPool.enabled) {
      try {
        await proxyPool.healthCheck();
        for (const id of (proxyPool.removedEndpoints ?? [])) {
          try { insertAudit(storage.db, { id: `ep-removed-${Date.now()}-${Math.random().toString(36).slice(2)}`, taskId: null, actor: 'system', action: 'endpoint_removed_ping_failed', target: id, result: 'removed', ts: Date.now(), meta: '{}' }); } catch (e) { logSwallowed('proxy-runtime.ts', e); }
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
          try { insertAudit(storage.db, { id: `sub-auto-${Date.now()}-${Math.random().toString(36).slice(2)}`, taskId: null, actor: 'system', action: 'subscription_auto_removed', target: u, result: 'removed', ts: Date.now(), meta: JSON.stringify({ failCount: meta.failCount ?? null, lastError: meta.lastError ?? null, lastRefreshAt: meta.lastRefreshAt ?? null, status: meta.status ?? null }) }); } catch (e) { logSwallowed('proxy-runtime.ts', e); }
        }
        saveProxy();
        proxyLog(`auto-refresh: imported ${n} (total ${proxyPool.endpoints.length}, subs ${proxyPool.subscriptions.length})`);
      } catch (e) {
        proxyLog(`auto-refresh failed: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    setTimeout(runRefreshLoop, proxyPool.refreshIntervalMs);
  };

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

  const start = (): void => {
    setTimeout(runPingLoop, proxyPool.pingIntervalMs);
    setTimeout(runRefreshLoop, proxyPool.refreshIntervalMs);
  };

  return { start, fetchSubscription, sortSubs, sortEndpoints };
}

export type ProxyRuntime = ReturnType<typeof createProxyRuntime>;
