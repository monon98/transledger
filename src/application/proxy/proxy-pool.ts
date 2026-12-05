/**
 * 应用层：代理池，管理代理端点的导入、健康检查、延迟测量、轮询选取、备选池管理与订阅管理。
 */

import { parse } from 'yaml';

/** 代理端点。 */
export interface ProxyEndpoint {
  id: string;
  host: string;
  port: number;
  protocol: 'http' | 'socks5';
  healthy: boolean;
  latency: number;   // ms，-1 表示未测量/失败
  lastCheck: number;
  failCount: number;
  excluded: boolean; // true 表示从备选池剔除（仍在全池）
}

/** 代理池接口。 */
export interface ProxyPool {
  enabled: boolean;
  endpoints: ProxyEndpoint[];
  subscriptions: string[];
  importFromClashYaml(yamlText: string): number;
  importFromUrl(url: string): Promise<number>;
  healthCheck(): Promise<void>;
  pick(): ProxyEndpoint | undefined;
  deleteEndpoint(id: string): void;
  setExcluded(id: string, excluded: boolean): void;
  addSubscription(url: string): void;
  removeSubscription(url: string): void;
  refreshAll(): Promise<number>;
}

/**
 * 创建代理池。
 * @param enabled 是否启用代理，默认 false。
 * @returns 代理池实例。
 */
export function createProxyPool(enabled = false): ProxyPool {
  const endpoints: ProxyEndpoint[] = [];
  const subscriptions: string[] = [];
  let rrIndex = 0;

  const importYaml = (yamlText: string): number => {
    const doc = parse(yamlText) as any;
    const proxies = doc?.proxies ?? [];
    let added = 0;
    for (const p of proxies) {
      if (!p?.server || !p?.port) continue;
      const proto = p.type === 'socks5' ? 'socks5' : 'http';
      const id = p.name ?? `${p.server}:${p.port}`;
      if (endpoints.some(e => e.id === id && e.host === p.server && e.port === p.port)) continue;
      endpoints.push({ id, host: p.server, port: p.port, protocol: proto, healthy: true, latency: -1, lastCheck: 0, failCount: 0, excluded: false });
      added++;
    }
    return added;
  };

  const fetchText = async (url: string): Promise<string> => {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.text();
  };

  return {
    enabled,
    endpoints,
    subscriptions,
    importFromClashYaml(yamlText: string): number {
      return importYaml(yamlText);
    },
    async importFromUrl(url: string): Promise<number> {
      const text = await fetchText(url);
      // 清空该订阅之前导入的端点无法精确追踪，这里直接追加新端点（去重）
      const n = importYaml(text);
      if (!subscriptions.includes(url)) subscriptions.push(url);
      return n;
    },
    async healthCheck() {
      await Promise.all(endpoints.map(async (e) => {
        const start = Date.now();
        try {
          const ctrl = new AbortController();
          const t = setTimeout(() => ctrl.abort(), 5000);
          const res = await fetch(`http://${e.host}:${e.port}`, { signal: ctrl.signal });
          clearTimeout(t);
          e.latency = Date.now() - start;
          e.healthy = true;
          e.failCount = 0;
        } catch {
          e.latency = -1;
          e.healthy = false;
          e.failCount++;
        }
        e.lastCheck = Date.now();
      }));
      for (let i = endpoints.length - 1; i >= 0; i--) {
        if (endpoints[i]!.failCount >= 3) endpoints.splice(i, 1);
      }
    },
    pick() {
      const candidates = endpoints.filter(e => e.healthy && !e.excluded);
      if (candidates.length === 0) return undefined;
      // 优先低延迟
      candidates.sort((a, b) => (a.latency < 0 ? 99999 : a.latency) - (b.latency < 0 ? 99999 : b.latency));
      const ep = candidates[rrIndex % candidates.length]!;
      rrIndex++;
      return ep;
    },
    deleteEndpoint(id: string) {
      const idx = endpoints.findIndex(e => e.id === id);
      if (idx >= 0) endpoints.splice(idx, 1);
    },
    setExcluded(id: string, excluded: boolean) {
      const e = endpoints.find(x => x.id === id);
      if (e) e.excluded = excluded;
    },
    addSubscription(url: string) {
      if (!subscriptions.includes(url)) subscriptions.push(url);
    },
    removeSubscription(url: string) {
      const idx = subscriptions.indexOf(url);
      if (idx >= 0) subscriptions.splice(idx, 1);
    },
    async refreshAll(): Promise<number> {
      let total = 0;
      for (const url of [...subscriptions]) {
        try {
          const text = await fetchText(url);
          total += importYaml(text);
        } catch {}
      }
      await this.healthCheck();
      return total;
    },
  };
}