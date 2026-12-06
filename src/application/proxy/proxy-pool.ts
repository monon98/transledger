/**
 * 应用层：代理池，管理代理端点的导入、健康检查、延迟测量、轮询选取、激活池管理与订阅管理。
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
  active: boolean;  // 是否在备选（激活）池中，最多 maxActive 个
}

/** 代理池接口。 */
export interface ProxyPool {
  enabled: boolean;
  maxParallel: number;   // 并行代理节点数上限（每个 IP 串行）
  maxActive: number;      // 备选池大小上限（动态可配）
  endpoints: ProxyEndpoint[];
  subscriptions: string[];
  importFromClashYaml(yamlText: string): number;
  importFromUrl(url: string): Promise<number>;
  healthCheck(): Promise<void>;
  pick(): ProxyEndpoint | undefined;
  deleteEndpoint(id: string): void;
  setActive(id: string, active: boolean): boolean; // 返回是否成功（受 maxActive 上限约束）
  addSubscription(url: string): void;
  removeSubscription(url: string): void;
  refreshAll(): Promise<number>;
  activeCount(): number;
}


/**
 * 创建代理池。
 * @param enabled 是否启用代理，默认 false。
 * @returns 代理池实例。
 */
export function createProxyPool(enabled = false, maxParallel = 3, maxActive = 10): ProxyPool {
  const endpoints: ProxyEndpoint[] = [];
  const subscriptions: string[] = [];
  let rrIndex = 0;
  let _maxParallel = Math.max(1, maxParallel);
  let _maxActive = Math.max(1, maxActive);

  const importYaml = (yamlText: string): number => {
    const doc = parse(yamlText) as any;
    const proxies = doc?.proxies ?? [];
    let added = 0;
    for (const p of proxies) {
      if (!p?.server || !p?.port) continue;
      const proto = p.type === 'socks5' ? 'socks5' : 'http';
      const id = p.name ?? `${p.server}:${p.port}`;
      if (endpoints.some(e => e.id === id && e.host === p.server && e.port === p.port)) continue;
      endpoints.push({ id, host: p.server, port: p.port, protocol: proto, healthy: true, latency: -1, lastCheck: 0, failCount: 0, active: false });
      added++;
    }
    return added;
  };

  const fetchText = async (url: string): Promise<string> => {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.text();
  };

  const activeCountFn = () => endpoints.filter(e => e.active).length;

  return {
    enabled,
    get maxParallel() { return _maxParallel; },
    set maxParallel(v: number) { _maxParallel = Math.max(1, Number(v) || 1); },
    get maxActive() { return _maxActive; },
    set maxActive(v: number) {
    _maxActive = Math.max(1, Number(v) || 1);
    // 立即按新上限裁剪激活池：保留健康/低延迟节点
    const active = endpoints.filter(e => e.active);
    if (active.length > _maxActive) {
      const keep = new Set(active
        .slice()
        .sort((a,b) => (b.healthy?1:0)-(a.healthy?1:0) || a.latency - b.latency)
        .slice(0, _maxActive)
        .map(e => e.id));
      for (const e of active) { if (!keep.has(e.id)) e.active = false; }
    }
  },
    endpoints,
    subscriptions,
    importFromClashYaml(yamlText: string): number {
      return importYaml(yamlText);
    },
    async importFromUrl(url: string): Promise<number> {
      const text = await fetchText(url);
      const n = importYaml(text);
      if (!subscriptions.includes(url)) subscriptions.push(url);
      return n;
    },
    async healthCheck() {
      // 0. 先按上限裁剪激活池（防止历史数据/手动操作导致超限）
      const active0 = endpoints.filter(e => e.active);
      if (active0.length > _maxActive) {
        const keep = new Set(active0.slice().sort((a,b) => (b.healthy?1:0)-(a.healthy?1:0) || a.latency - b.latency).slice(0,_maxActive).map(e=>e.id));
        for (const e of active0) { if (!keep.has(e.id)) e.active = false; }
      }
      // 1. 只 ping 备选池（激活节点）
      await Promise.all(endpoints.filter(e => e.active).map(async (e) => {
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
      // 不可用的取消激活
      for (const e of endpoints) {
        if (e.active && !e.healthy) e.active = false;
      }
      // 移除连续失败 3 次的节点
      for (let i = endpoints.length - 1; i >= 0; i--) {
        if (endpoints[i]!.failCount >= 3) endpoints.splice(i, 1);
      }

      // 2. 全量池只测剩余席位数量的节点（批量），失败再开下一个，直到填满或耗尽
      const testedThisCall = new Set<string>();
      while (endpoints.filter(e => e.active).length < _maxActive) {
        const need = _maxActive - endpoints.filter(e => e.active).length;
        const pool = endpoints
          .filter(e => !e.active && e.failCount < 3 && !testedThisCall.has(e.id))
          .sort((a, b) => {
            // 优先未失败过的、未测过的
            if (a.failCount !== b.failCount) return a.failCount - b.failCount;
            const aUntested = a.latency < 0 ? 0 : 1;
            const bUntested = b.latency < 0 ? 0 : 1;
            if (aUntested !== bUntested) return aUntested - bUntested;
            return (a.latency < 0 ? 99999 : a.latency) - (b.latency < 0 ? 99999 : b.latency);
          })
          .slice(0, need);
        if (pool.length === 0) break;
        pool.forEach(e => testedThisCall.add(e.id));
        await Promise.all(pool.map(async (e) => {
          const start = Date.now();
          try {
            const ctrl = new AbortController();
            const t = setTimeout(() => ctrl.abort(), 5000);
            const res = await fetch(`http://${e.host}:${e.port}`, { signal: ctrl.signal });
            clearTimeout(t);
            e.latency = Date.now() - start;
            e.healthy = true;
            e.failCount = 0;
            e.active = true; // 健康则激活
          } catch {
            e.latency = -1;
            e.healthy = false;
            e.failCount++;
          }
          e.lastCheck = Date.now();
        }));
      }
      // 3. 最终再裁剪一次，保证 active <= maxActive
      const activeEnd = endpoints.filter(e => e.active);
      if (activeEnd.length > _maxActive) {
        const keep2 = new Set(activeEnd.slice().sort((a,b) => (b.healthy?1:0)-(a.healthy?1:0) || a.latency - b.latency).slice(0,_maxActive).map(e=>e.id));
        for (const e of activeEnd) { if (!keep2.has(e.id)) e.active = false; }
      }
    },
    pick() {
      let candidates = endpoints.filter(e => e.healthy && e.active);
      if (candidates.length === 0) candidates = endpoints.filter(e => e.healthy);
      if (candidates.length === 0) return undefined;
      candidates.sort((a, b) => (a.latency < 0 ? 99999 : a.latency) - (b.latency < 0 ? 99999 : b.latency));
      const ep = candidates[rrIndex % candidates.length]!;
      rrIndex++;
      return ep;
    },
    deleteEndpoint(id: string) {
      const idx = endpoints.findIndex(e => e.id === id);
      if (idx >= 0) endpoints.splice(idx, 1);
    },
    setActive(id: string, active: boolean): boolean {
      const e = endpoints.find(x => x.id === id);
      if (!e) return false;
      if (active && !e.active) {
        if (activeCountFn() >= _maxActive) return false;
      }
      e.active = active;
      return true;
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
    activeCount: activeCountFn,
  };
}