/**
 * 应用层：代理池，管理代理端点的导入、健康检查与轮询选取。
 */

import { parse } from 'yaml';

/** 代理端点。 */
export interface ProxyEndpoint { id: string; host: string; port: number; protocol: 'http' | 'socks5'; healthy: boolean; lastCheck: number; failCount: number; }

/** 代理池接口。 */
export interface ProxyPool {
  enabled: boolean;
  endpoints: ProxyEndpoint[];
  importFromClashYaml(yamlText: string): number;
  healthCheck(): Promise<void>;
  pick(): ProxyEndpoint | undefined;
}

/**
 * 创建代理池。
 * @param enabled 是否启用代理，默认 false。
 * @returns 代理池实例。
 */
export function createProxyPool(enabled = false): ProxyPool {
  const endpoints: ProxyEndpoint[] = [];
  let rrIndex = 0;
  return {
    enabled,
    endpoints,
    importFromClashYaml(yamlText: string): number {
      const doc = parse(yamlText) as any;
      const proxies = doc?.proxies ?? [];
      let added = 0;
      for (const p of proxies) {
        if (!p?.server || !p?.port) continue;
        const proto = p.type === 'socks5' ? 'socks5' : 'http';
        endpoints.push({ id: p.name ?? `${p.server}:${p.port}`, host: p.server, port: p.port, protocol: proto, healthy: true, lastCheck: 0, failCount: 0 });
        added++;
      }
      return added;
    },
    async healthCheck() {
      await Promise.all(endpoints.map(async (e) => {
        try {
          const ctrl = new AbortController();
          const t = setTimeout(() => ctrl.abort(), 5000);
          const res = await fetch(`http://${e.host}:${e.port}`, { signal: ctrl.signal });
          clearTimeout(t);
          // 代理端点通常返回 400/407 等，能连通即视为健康
          e.healthy = res.status < 500 || res.status === 0;
          e.failCount = 0;
        } catch {
          e.healthy = false;
          e.failCount++;
        }
        e.lastCheck = Date.now();
      }));
      // 连续失败 3 次的端点移除
      for (let i = endpoints.length - 1; i >= 0; i--) {
        if (endpoints[i]!.failCount >= 3) endpoints.splice(i, 1);
      }
    },
    pick() {
      const healthy = endpoints.filter(e => e.healthy);
      if (healthy.length === 0) return undefined;
      // 轮询选取健康端点
      const ep = healthy[rrIndex % healthy.length]!;
      rrIndex++;
      return ep;
    },
  };
}
