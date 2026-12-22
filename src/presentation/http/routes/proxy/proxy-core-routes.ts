/**
 * 守护进程路由（代理域·核心）：代理池查询、启停、并发上限、手动端点、设置读写、健康检查与挑选。
 * 由 proxy-routes.ts 装配入口调用，行为与原内嵌实现保持一致。
 */

import type { FastifyInstance } from 'fastify';
import type { Storage } from '../../../../infrastructure/storage/storage.js';
import { validateProxySettingsPatch } from '../../../../domain/proxy/proxy-settings.js';
import { insertAudit } from '../../../../infrastructure/storage/repositories/audit.js';
import { logSwallowed } from '../../../../infrastructure/logging/logger.js';
import type { ProxyState } from './proxy-state.js';
import type { ProxyRuntime } from './proxy-runtime.js';

export interface ProxyCoreRouteDeps {
  app: FastifyInstance;
  storage: Storage;
  state: ProxyState;
  runtime: ProxyRuntime;
}

export function registerProxyCoreRoutes({ app, storage, state, runtime }: ProxyCoreRouteDeps): void {
  const { proxyPool } = state;
  const saveProxy = state.save;
  const proxyLog = state.log;
  const { sortEndpoints, sortSubs } = runtime;

  app.get('/proxy', async () => ({
    enabled: proxyPool.enabled,
    maxParallel: proxyPool.maxParallel,
    maxActive: proxyPool.maxActive,
    pickStrategy: proxyPool.pickStrategy,
    refreshIntervalMs: proxyPool.refreshIntervalMs,
    autoRefresh: state.effective().autoRefresh,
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
    const pendingMp = state.ensurePending();
    pendingMp.maxParallel = v;
    saveProxy();
    proxyLog(`proxy maxParallel saved (pending apply at next run): ${pendingMp.maxParallel}`);
    return { ok: true, applied: false, maxParallel: pendingMp.maxParallel };
  });

  app.post('/proxy/max-active', { schema: { body: { type: 'object', required: ['maxActive'], properties: { maxActive: { type: 'number' } }, additionalProperties: false } } }, async (req) => {
    const body = (req.body ?? null) as { maxActive?: unknown } | null;
    const v = Number(body?.maxActive);
    if (!Number.isFinite(v) || v < 1) return { error: 'invalid maxActive' };
    const pendingMa = state.ensurePending();
    pendingMa.maxActive = v;
    saveProxy();
    proxyLog(`proxy maxActive saved (pending apply at next run): ${pendingMa.maxActive}`);
    return { ok: true, applied: false, maxActive: pendingMa.maxActive };
  });

  app.post('/proxy/add-endpoint', { schema: { body: { type: 'object', required: ['host', 'port', 'protocol'], properties: { host: { type: 'string' }, port: { type: 'number' }, protocol: { type: 'string' }, username: { type: 'string' }, password: { type: 'string' } }, additionalProperties: false } } }, async (req) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const result = proxyPool.addManualEndpoint(body);
    if (!result.ok) return { error: result.error };
    const endpoints = sortEndpoints();
    saveProxy();
    const endpoint = endpoints.find((e) => e.id === result.endpoint.id) ?? null;
    proxyLog('added manual endpoint ' + result.endpoint.id + ' (total ' + proxyPool.endpoints.length + ')');
    return { ok: true, endpoint, total: proxyPool.endpoints.length };
  });

  app.post('/proxy/settings', { schema: { body: { type: 'object', properties: { refreshIntervalMs: { type: 'number' }, autoRefresh: { type: 'boolean' }, pingIntervalMs: { type: 'number' }, maxProxyRetries: { type: 'number' }, thresholds: { type: 'object' }, maxParallel: { type: 'number' }, maxActive: { type: 'number' }, pickStrategy: { type: 'string' } }, additionalProperties: false } } }, async (req) => {
    const validated = validateProxySettingsPatch(req.body, state.effective());
    if (!validated.ok) return { error: validated.error };
    state.setPending(validated.settings);
    saveProxy();
    proxyLog('proxy settings saved (pending apply at next run)');
    return { ok: true, applied: false, settings: state.effective() };
  });

  app.get('/proxy/settings', async () => {
    const eff = state.effective();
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
      pending: state.hasPending(),
    };
  });

  app.post('/proxy/health', async () => {
    await proxyPool.healthCheck();
    for (const id of (proxyPool.removedEndpoints ?? [])) {
      try { insertAudit(storage.db, { id: `ep-removed-${Date.now()}-${Math.random().toString(36).slice(2)}`, taskId: null, actor: 'system', action: 'endpoint_removed_ping_failed', target: id, result: 'removed', ts: Date.now(), meta: '{}' }); } catch (e) { logSwallowed('proxy-core-routes.ts', e); }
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
}
