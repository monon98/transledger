/**
 * 守护进程路由（代理域）装配入口：创建代理池状态层与运行层，启动定时 ping/刷新循环，
 * 再注册代理核心设置路由与订阅刷新路由。由 routes/index.ts 的 registerRoutes 调用。
 */

import type { FastifyInstance } from 'fastify';
import type { Storage } from '../../../infrastructure/storage/storage.js';
import type { ProxyPool } from '../../../application/proxy/proxy-pool.js';
import { createProxyState } from './proxy/proxy-state.js';
import { createProxyRuntime } from './proxy/proxy-runtime.js';
import { registerProxyCoreRoutes } from './proxy/proxy-core-routes.js';
import { registerProxySubscriptionRoutes } from './proxy/proxy-subscription-routes.js';

export interface ProxyRouteDeps {
  app: FastifyInstance;
  storage: Storage;
}

export interface ProxyRoutesContext {
  proxyPool: ProxyPool;
  applyProxySettingsSnapshot: () => void;
}

export function registerProxyRoutes({ app, storage }: ProxyRouteDeps): ProxyRoutesContext {
  const state = createProxyState(storage);
  const runtime = createProxyRuntime({
    storage,
    proxyPool: state.proxyPool,
    saveProxy: state.save,
    proxyLog: state.log,
  });
  runtime.start();
  registerProxyCoreRoutes({ app, storage, state, runtime });
  registerProxySubscriptionRoutes({ app, storage, state, runtime });
  return { proxyPool: state.proxyPool, applyProxySettingsSnapshot: state.applyPending };
}
