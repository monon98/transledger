/**
 * 守护进程路由（代理域·订阅）：订阅 YAML/URL 导入、移除、单订阅与全量刷新。
 * 由 proxy-routes.ts 装配入口调用，行为与原内嵌实现保持一致。
 */

import type { FastifyInstance } from 'fastify';
import type { Storage } from '../../../../infrastructure/storage/storage.js';
import { insertAudit } from '../../../../infrastructure/storage/repositories/audit.js';
import { logSwallowed } from '../../../../infrastructure/logging/logger.js';
import type { ProxyState } from './proxy-state.js';
import type { ProxyRuntime } from './proxy-runtime.js';

export interface ProxySubscriptionRouteDeps {
  app: FastifyInstance;
  storage: Storage;
  state: ProxyState;
  runtime: ProxyRuntime;
}

export function registerProxySubscriptionRoutes({ app, storage, state, runtime }: ProxySubscriptionRouteDeps): void {
  const { proxyPool } = state;
  const saveProxy = state.save;
  const proxyLog = state.log;
  const { fetchSubscription, sortSubs } = runtime;

  app.post('/proxy/import', { schema: { tags: ['代理池'], summary: '导入 Clash YAML 订阅', body: { type: 'object', properties: { subscriptionUrl: { type: 'string', description: '可选订阅 URL；传入时把导入的端点归属到该订阅（不存在则创建）' }, yaml: { type: 'string', description: 'Clash YAML 文本（proxies 列表），解析出的端点导入代理池' } } } } }, async (req) => {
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

  app.post('/proxy/import-url', { schema: { tags: ['代理池'], summary: '从 URL 导入订阅', body: { type: 'object', required: ['url'], properties: { url: { type: 'string', description: '要抓取并自动刷新保存的订阅 URL（必填）' } } } } }, async (req) => {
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

  app.post('/proxy/remove-subscription', { schema: { tags: ['代理池'], summary: '移除订阅', body: { type: 'object', required: ['url'], properties: { url: { type: 'string', description: '订阅 URL 或订阅 ID' }, removeEndpoints: { type: 'boolean', description: 'true 时同时删除该订阅下受影响的端点；默认仅移除订阅记录' } } } } }, async (req) => {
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
    try { insertAudit(storage.db, { id: `sub-remove-${Date.now()}`, taskId: null, actor: 'user', action: 'subscription_removed', target: url, result: 'ok', ts: Date.now(), meta: JSON.stringify({ affectedEndpoints: affected, removeEndpoints }) }); } catch (e) { logSwallowed('proxy-subscription-routes.ts', e); }
    return { removedSubscription: url, affectedEndpoints: affected, removedEndpoints: removeEndpoints ? affected : 0, subscriptions: sortSubs(proxyPool.subscriptions) };
  });

  app.post('/proxy/refresh', { schema: { tags: ['代理池'], summary: '刷新全部或指定订阅', body: { type: 'object', properties: { url: { type: 'string', description: '只刷新该订阅 URL/ID；缺省刷新全部已保存订阅' } } } } }, async (req) => {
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
        try { insertAudit(storage.db, { id: `sub-auto-${Date.now()}-${Math.random().toString(36).slice(2)}`, taskId: null, actor: 'system', action: 'subscription_auto_removed', target: u, result: 'removed', ts: Date.now(), meta: JSON.stringify({ failCount: meta.failCount ?? null, lastError: meta.lastError ?? null, lastRefreshAt: meta.lastRefreshAt ?? null, status: meta.status ?? null }) }) } catch (e) { logSwallowed('proxy-subscription-routes.ts', e); }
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

  app.post('/proxy/refresh-subscription', { schema: { tags: ['代理池'], summary: '刷新单个订阅', body: { type: 'object', properties: { url: { type: 'string', description: '要刷新的订阅 URL 或订阅 ID（必填）' } } } } }, async (req) => {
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
        try { insertAudit(storage.db, { id: `sub-auto-${Date.now()}-${Math.random().toString(36).slice(2)}`, taskId: null, actor: 'system', action: 'subscription_auto_removed', target: u, result: 'removed', ts: Date.now(), meta: JSON.stringify({ failCount: meta.failCount ?? null, lastError: meta.lastError ?? null, lastRefreshAt: meta.lastRefreshAt ?? null, status: meta.status ?? null }) }); } catch (e) { logSwallowed('proxy-subscription-routes.ts', e); }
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
}
