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

  app.get('/proxy', { schema: { tags: ['代理池'], summary: '查询代理池状态', description: '返回启用状态、并发参数、健康阈值、排序后的 endpoints 与 subscriptions、当前 subscriptionUrls、refreshProgress 及生效的 autoRefresh 等。' } }, async () => ({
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

  app.post('/proxy/enabled', { schema: { tags: ['代理池'], summary: '启用或停用代理池', body: { type: 'object', required: ['enabled'], properties: { enabled: { type: 'boolean', description: 'true 启用代理池，false 停用（停用后不再挑选新代理）' } }, additionalProperties: false } } }, async (req) => {
    const body = (req.body ?? null) as { enabled?: unknown } | null;
    proxyPool.enabled = !!body?.enabled;
    saveProxy();
    proxyLog(`proxy ${proxyPool.enabled ? 'enabled' : 'disabled'}`);
    return { enabled: proxyPool.enabled };
  });

  app.post('/proxy/max-parallel', { schema: { tags: ['代理池'], summary: '设置最大并行代理数（待应用）', body: { type: 'object', required: ['maxParallel'], properties: { maxParallel: { type: 'number', description: '最大并行代理数（≥1 的数字）；写入待应用快照，下次开始翻译生效' } }, additionalProperties: false } } }, async (req) => {
    const body = (req.body ?? null) as { maxParallel?: unknown } | null;
    const v = Number(body?.maxParallel);
    if (!Number.isFinite(v) || v < 1) return { error: 'invalid maxParallel' };
    const pendingMp = state.ensurePending();
    pendingMp.maxParallel = v;
    saveProxy();
    proxyLog(`proxy maxParallel saved (pending apply at next run): ${pendingMp.maxParallel}`);
    return { ok: true, applied: false, maxParallel: pendingMp.maxParallel };
  });

  app.post('/proxy/max-active', { schema: { tags: ['代理池'], summary: '设置最大活跃端点数（待应用）', body: { type: 'object', required: ['maxActive'], properties: { maxActive: { type: 'number', description: '最大活跃端点数（≥1 的数字）；写入待应用快照，下次开始翻译生效' } }, additionalProperties: false } } }, async (req) => {
    const body = (req.body ?? null) as { maxActive?: unknown } | null;
    const v = Number(body?.maxActive);
    if (!Number.isFinite(v) || v < 1) return { error: 'invalid maxActive' };
    const pendingMa = state.ensurePending();
    pendingMa.maxActive = v;
    saveProxy();
    proxyLog(`proxy maxActive saved (pending apply at next run): ${pendingMa.maxActive}`);
    return { ok: true, applied: false, maxActive: pendingMa.maxActive };
  });

  app.post('/proxy/add-endpoint', { schema: { tags: ['代理池'], summary: '手动添加代理端点', body: { type: 'object', required: ['host', 'port', 'protocol'], properties: { host: { type: 'string', description: '代理主机名或 IP' }, port: { type: 'number', description: '代理端口' }, protocol: { type: 'string', description: '代理协议（如 http/https/socks5，按端点校验）' }, username: { type: 'string', description: '代理认证用户名（可选）' }, password: { type: 'string', description: '代理认证密码（可选）' } }, additionalProperties: false } } }, async (req) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const result = proxyPool.addManualEndpoint(body);
    if (!result.ok) return { error: result.error };
    const endpoints = sortEndpoints();
    saveProxy();
    const endpoint = endpoints.find((e) => e.id === result.endpoint.id) ?? null;
    proxyLog('added manual endpoint ' + result.endpoint.id + ' (total ' + proxyPool.endpoints.length + ')');
    return { ok: true, endpoint, total: proxyPool.endpoints.length };
  });

  app.post('/proxy/settings', { schema: { tags: ['代理池'], summary: '保存代理设置（待应用快照）', body: { type: 'object', properties: { refreshIntervalMs: { type: 'number', description: '订阅自动刷新间隔（毫秒），60000–86400000' }, autoRefresh: { type: 'boolean', description: '是否启用订阅自动刷新' }, pingIntervalMs: { type: 'number', description: '端点健康检查间隔（毫秒），10000–2147483647' }, maxProxyRetries: { type: 'number', description: '代理失败最大重试次数（非负整数）' }, thresholds: { type: 'object', description: '分级阈值对象：可含 pingDegraded、pingUnhealthy、pingRemove（连续失败次数，正整数且须满足 pingDegraded ≤ pingUnhealthy ≤ pingRemove）与 subscriptionFailRemove（正整数）' }, maxParallel: { type: 'number', description: '最大并行代理数（≥1 整数）' }, maxActive: { type: 'number', description: '最大活跃端点数（≥1 整数）' }, pickStrategy: { type: 'string', description: '挑选策略：latency_rr（延迟轮询）/ round_robin（轮询）/ fastest（最快）' } }, additionalProperties: false } } }, async (req) => {
    const validated = validateProxySettingsPatch(req.body, state.effective());
    if (!validated.ok) return { error: validated.error };
    state.setPending(validated.settings);
    saveProxy();
    proxyLog('proxy settings saved (pending apply at next run)');
    return { ok: true, applied: false, settings: state.effective() };
  });

  app.get('/proxy/settings', { schema: { tags: ['代理池'], summary: '查询代理设置', description: '返回生效值（冻结快照）及 enabled、pending 标志；pending=true 表示有下次开始翻译才应用的待处理设置。' } }, async () => {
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

  app.post('/proxy/health', { schema: { tags: ['代理池'], summary: '执行代理健康检查', description: '触发一次代理池健康检查，清理出的端点登记审计并删除；返回刷新后的 endpoints 列表。' } }, async () => {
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

  app.post('/proxy/delete-endpoint', { schema: { tags: ['代理池'], summary: '删除代理端点', body: { type: 'object', required: ['id'], properties: { id: { type: 'string', description: '要删除的代理端点 ID' } } } } }, async (req) => {
    const body = (req.body ?? null) as { id?: unknown } | null;
    if (!body?.id) return { error: 'id required' };
    proxyPool.deleteEndpoint(String(body.id));
    saveProxy();
    proxyLog(`deleted endpoint ${body.id}`);
    return { total: proxyPool.endpoints.length };
  });

  app.post('/proxy/set-active', { schema: { tags: ['代理池'], summary: '设置端点激活状态', body: { type: 'object', required: ['id'], properties: { id: { type: 'string', description: '代理端点 ID' }, active: { type: 'boolean', description: 'true 激活端点（占用活跃名额，最多 10 个），false 取消激活' } } } } }, async (req) => {
    const body = (req.body ?? null) as { id?: unknown; active?: unknown } | null;
    if (!body?.id) return { error: 'id required' };
    const ok = proxyPool.setActive(String(body.id), !!body.active);
    if (!ok) return { error: 'active pool full (max 10)' };
    saveProxy();
    proxyLog(`endpoint ${body.id} active=${!!body.active}`);
    return { ok: true };
  });

  app.post('/proxy/pick', { schema: { tags: ['代理池'], summary: '按策略选取代理端点', description: '按当前 pickStrategy 与健康状态挑选一个可用端点，返回 {endpoint}（无可用为 null），不修改池状态。' } }, async () => {
    const ep = proxyPool.pick();
    return { endpoint: ep ?? null };
  });
}
