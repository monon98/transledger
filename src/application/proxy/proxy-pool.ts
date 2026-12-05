import { parse } from 'yaml';

export interface ProxyEndpoint { id: string; host: string; port: number; protocol: 'http' | 'socks5'; healthy: boolean; lastCheck: number; failCount: number; }

export interface ProxyPool {
  enabled: boolean;
  endpoints: ProxyEndpoint[];
  importFromClashYaml(yamlText: string): number;
  healthCheck(): Promise<void>;
  pick(): ProxyEndpoint | undefined;
}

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
      for (const e of endpoints) {
        try {
          const ctrl = new AbortController();
          const t = setTimeout(() => ctrl.abort(), 5000);
          await fetch(`http://${e.host}:${e.port}`, { signal: ctrl.signal }).catch(() => {});
          clearTimeout(t);
          e.healthy = true;
        } catch {
          e.healthy = false;
          e.failCount++;
        }
        e.lastCheck = Date.now();
      }
      // remove endpoints that failed 3 times consecutively
      for (let i = endpoints.length - 1; i >= 0; i--) {
        if (endpoints[i]!.failCount >= 3) endpoints.splice(i, 1);
      }
    },
    pick() {
      const healthy = endpoints.filter(e => e.healthy);
      if (healthy.length === 0) return undefined;
      const ep = healthy[rrIndex % healthy.length]!;
      rrIndex++;
      return ep;
    },
  };
}
