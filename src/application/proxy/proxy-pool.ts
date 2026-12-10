/**
 * 应用层：代理池。
 */

import { parse } from 'yaml';
import { randomUUID } from 'node:crypto';

export interface ProxyEndpoint {
  id: string;
  host: string;
  port: number;
  protocol: 'http' | 'socks5';
  healthy: boolean;
  latency: number;
  lastCheck: number;
  lastSuccessAt: number;
  pingFailCount: number;
  failCount: number;
  priority: number;
  active: boolean;
  upstreamSubscription: string | null;
}

export interface ProxySubscription {
  id: string;
  url: string;
  failCount: number;
  lastRefreshAt: number;
  lastError: string | null;
  status: 'active' | 'failing' | 'removed';
  removedAt: number | null;
}

export interface ProxyThresholds {
  pingDegraded: number;
  pingUnhealthy: number;
  pingRemove: number;
  subscriptionFailRemove: number;
}

export interface ProxyPool {
  enabled: boolean;
  maxParallel: number;
  maxActive: number;
  refreshIntervalMs: number;
  autoRefresh: boolean;
  pingIntervalMs: number;
  maxProxyRetries: number;
  thresholds: ProxyThresholds;
  endpoints: ProxyEndpoint[];
  subscriptions: ProxySubscription[];
  refreshInProgress: boolean;
  removedSubscriptions: string[];
  removedEndpoints: string[];
  importFromClashYaml(yamlText: string, upstreamSubscription?: string | null): number;
  importFromUrl(url: string): Promise<number>;
  addSubscription(url: string, id?: string): void;
  removeSubscription(id: string): void;
  refreshAll(): Promise<number>;
  refreshSubscription(url: string): Promise<number>;
  healthCheck(): Promise<void>;
  pick(): ProxyEndpoint | undefined;
  deleteEndpoint(id: string): void;
  setActive(id: string, active: boolean): boolean;
  activeCount(): number;
  readonly subscriptionUrls: string[];
  sortEndpoints(): void;
}

export function createProxyPool(
  enabled = false,
  maxParallel = 5,
  maxActive = 10,
  options?: { refreshIntervalMs?: number; pingIntervalMs?: number; thresholds?: Partial<ProxyThresholds>; maxProxyRetries?: number; autoRefresh?: boolean }
): ProxyPool {
  const endpoints: ProxyEndpoint[] = [];
  const subscriptions: ProxySubscription[] = [];
  let rrIndex = 0;
  let _maxParallel = Math.max(1, maxParallel);
  let _maxActive = Math.max(1, maxActive);
  const thresholds: ProxyThresholds = {
    pingDegraded: options?.thresholds?.pingDegraded ?? 3,
    pingUnhealthy: options?.thresholds?.pingUnhealthy ?? 6,
    pingRemove: options?.thresholds?.pingRemove ?? 9,
    subscriptionFailRemove: options?.thresholds?.subscriptionFailRemove ?? 5,
  };
  let refreshIntervalMs = options?.refreshIntervalMs ?? 86400000;
  let autoRefresh = options?.autoRefresh ?? false;
  let pingIntervalMs = options?.pingIntervalMs ?? 600000;
  let maxProxyRetries = options?.maxProxyRetries ?? 3;
  let refreshInProgress = false;
  const removedSubscriptions: string[] = [];
  const removedEndpoints: string[] = [];

  const fetchText = async (url: string): Promise<string> => {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.text();
  };

  const sortEps = () => {
    endpoints.sort((a, b) => {
      if (a.healthy !== b.healthy) return a.healthy ? -1 : 1;
      if (a.priority !== b.priority) return b.priority - a.priority;
      const la = a.latency < 0 ? 99999 : a.latency;
      const lb = b.latency < 0 ? 99999 : b.latency;
      return la - lb;
    });
  };

  const activeCountFn = () => endpoints.filter(e => e.active).length;

  const findSub = (url: string) => subscriptions.find(s => s.url === url);
  const findSubById = (id: string) => subscriptions.find(s => s.id === id);

  const addSubscriptionFn = (url: string, id?: string) => {
    if (!findSub(url)) {
      subscriptions.push({ id: id ?? randomUUID(), url, failCount: 0, lastRefreshAt: 0, lastError: null, status: 'active', removedAt: null });
    } else {
      const s = findSub(url)!;
      s.status = 'active';
      s.removedAt = null;
      if (id) s.id = id;
    }
  };

  const removeSubscriptionFn = (idOrUrl: string) => {
    const idx = subscriptions.findIndex(s => s.id === idOrUrl || s.url === idOrUrl);
    const sub = idx >= 0 ? subscriptions[idx] : null;
    const sid = sub ? sub.id : idOrUrl;
    if (idx >= 0) subscriptions.splice(idx, 1);
    for (const e of endpoints) {
      if (e.upstreamSubscription === sid || e.upstreamSubscription === idOrUrl) e.upstreamSubscription = null;
    }
  };

  const importYaml = (yamlText: string, upstreamSubscription: string | null = null): number => {
    const doc = parse(yamlText) as unknown as { proxies?: { server?: unknown; port?: unknown; type?: unknown; name?: unknown }[] } | null | undefined;
    const proxies = doc?.proxies ?? [];
    let added = 0;
    for (const p of proxies) {
      if (!p?.server || !p?.port) continue;
      const proto = p.type === 'socks5' ? 'socks5' : 'http';
      const host = String(p.server);
      const port = Number(p.port);
      const existing = endpoints.find(e => e.host === host && e.port === port && e.protocol === proto);
      if (existing) {
        if (existing.upstreamSubscription === null && upstreamSubscription) existing.upstreamSubscription = upstreamSubscription;
        // preserve state
        continue;
      }
      const id = p.name != null ? String(p.name) : `${host}:${port}`;
      endpoints.push({
        id, host, port, protocol: proto, healthy: true, latency: -1, lastCheck: 0,
        lastSuccessAt: 0, pingFailCount: 0, failCount: 0, priority: 100, active: false,
        upstreamSubscription,
      });
      added++;
    }
    sortEps();
    return added;
  };

  const finalPing = async (ep: ProxyEndpoint): Promise<boolean> => {
    const start = Date.now();
    try {
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), 10000);
      await fetch(`http://${ep.host}:${ep.port}`, { signal: ctrl.signal });
      clearTimeout(t);
      ep.latency = Date.now() - start;
      ep.healthy = true;
      ep.pingFailCount = 0;
      ep.failCount = 0;
      ep.priority = 100;
      ep.lastSuccessAt = Date.now();
      ep.lastCheck = Date.now();
      ep.active = true;
      return true;
    } catch {
      const idx = endpoints.indexOf(ep);
      if (idx >= 0) endpoints.splice(idx, 1);
      removedEndpoints.push(ep.id);
      return false;
    }
  };

  const healthCheckFn = async () => {
    // trim active to maxActive
    const trimActive = () => {
      const active = endpoints.filter(e => e.active);
      if (active.length > _maxActive) {
        const keep = new Set(active.slice().sort((a, b) => (b.healthy ? 1 : 0) - (a.healthy ? 1 : 0) || a.latency - b.latency).slice(0, _maxActive).map(e => e.id));
        for (const e of active) if (!keep.has(e.id)) e.active = false;
      }
    };
    trimActive();

    // 1. ping active endpoints
    const activeEps = endpoints.filter(e => e.active);
    await Promise.all(activeEps.map(async (e) => {
      const start = Date.now();
      try {
        const ctrl = new AbortController();
        const t = setTimeout(() => ctrl.abort(), 5000);
        await fetch(`http://${e.host}:${e.port}`, { signal: ctrl.signal });
        clearTimeout(t);
        e.latency = Date.now() - start;
        e.healthy = true;
        e.pingFailCount = 0;
        e.failCount = 0;
        e.priority = 100;
        e.lastSuccessAt = Date.now();
        e.lastCheck = Date.now();
      } catch {
        e.pingFailCount++;
        e.failCount = e.pingFailCount;
        e.priority = Math.max(0, e.priority - 20);
        e.latency = -1;
        e.lastCheck = Date.now();
        if (e.pingFailCount >= thresholds.pingDegraded) e.active = false;
        if (e.pingFailCount >= thresholds.pingUnhealthy) e.healthy = false;
        if (e.pingFailCount >= thresholds.pingRemove) {
          await finalPing(e);
        }
      }
    }));

    // 2. refill active pool
    const testedThisCall = new Set<string>();
    while (endpoints.filter(e => e.active).length < _maxActive) {
      const need = _maxActive - endpoints.filter(e => e.active).length;
      const pool = endpoints
        .filter(e => !e.active && !testedThisCall.has(e.id))
        .sort((a, b) => {
          const la = a.latency < 0 ? 99999 : a.latency;
          const lb = b.latency < 0 ? 99999 : b.latency;
          if (la !== lb) return la - lb;
          if (a.priority !== b.priority) return b.priority - a.priority;
          return a.pingFailCount - b.pingFailCount;
        })
        .slice(0, need);
      if (pool.length === 0) break;
      pool.forEach(e => testedThisCall.add(e.id));
      await Promise.all(pool.map(async (e) => {
        const start = Date.now();
        try {
          const ctrl = new AbortController();
          const t = setTimeout(() => ctrl.abort(), 5000);
          await fetch(`http://${e.host}:${e.port}`, { signal: ctrl.signal });
          clearTimeout(t);
          e.latency = Date.now() - start;
          e.healthy = true;
          e.pingFailCount = 0;
          e.failCount = 0;
          e.priority = 100;
          e.lastSuccessAt = Date.now();
          e.lastCheck = Date.now();
          e.active = true;
        } catch {
          e.pingFailCount++;
          e.failCount = e.pingFailCount;
          e.priority = Math.max(0, e.priority - 20);
          e.latency = -1;
          e.lastCheck = Date.now();
          if (e.pingFailCount >= thresholds.pingDegraded) e.active = false;
          if (e.pingFailCount >= thresholds.pingUnhealthy) e.healthy = false;
          if (e.pingFailCount >= thresholds.pingRemove) {
            await finalPing(e);
          }
        }
      }));
    }

    // final trim
    const activeEnd = endpoints.filter(e => e.active);
    if (activeEnd.length > _maxActive) {
      const keep = new Set(activeEnd.slice().sort((a, b) => (b.healthy ? 1 : 0) - (a.healthy ? 1 : 0) || a.latency - b.latency).slice(0, _maxActive).map(e => e.id));
      for (const e of activeEnd) if (!keep.has(e.id)) e.active = false;
    }
    sortEps();
  };

  const refreshSubscriptionFn = async (url: string): Promise<number> => {
    const sub = findSub(url);
    try {
      const text = await fetchText(url);
      if (!sub) addSubscriptionFn(url);
      const sid = findSub(url)?.id ?? url;
      const imported = importYaml(text, sid);
      // update sub metadata
      if (sub) {
        sub.failCount = 0;
        sub.lastRefreshAt = Date.now();
        sub.lastError = null;
        sub.status = 'active';
        sub.removedAt = null;
      } else {
        addSubscriptionFn(url);
      }
      // count endpoints
      return imported;
    } catch (e) {
      if (sub) {
        sub.failCount++;
        sub.lastRefreshAt = Date.now();
        sub.lastError = e instanceof Error ? e.message : String(e);
        sub.status = sub.failCount >= thresholds.subscriptionFailRemove ? 'failing' : 'failing';
        if (sub.failCount >= thresholds.subscriptionFailRemove) {
          // auto remove
          removeSubscriptionFn(url);
          sub.status = 'removed';
          sub.removedAt = Date.now();
          removedSubscriptions.push(url);
        }
      }
      return 0;
    }
  };

  const refreshAllFn = async (): Promise<number> => {
    if (refreshInProgress) return 0;
    refreshInProgress = true;
    let total = 0;
    removedSubscriptions.length = 0;
    try {
      const urls = subscriptions.map(s => s.url);
      for (const url of urls) {
        total += await refreshSubscriptionFn(url);
      }
      await healthCheckFn();
    } finally {
      refreshInProgress = false;
    }
    sortEps();
    return total;
  };

  const pool: ProxyPool = {
    get enabled() { return enabled; },
    set enabled(v: boolean) { enabled = v; },
    get maxParallel() { return _maxParallel; },
    set maxParallel(v: number) { _maxParallel = Math.max(1, Number(v) || 1); },
    get maxActive() { return _maxActive; },
    set maxActive(v: number) {
      _maxActive = Math.max(1, Number(v) || 1);
      const active = endpoints.filter(e => e.active);
      if (active.length > _maxActive) {
        const keep = new Set(active.slice().sort((a, b) => (b.healthy ? 1 : 0) - (a.healthy ? 1 : 0) || a.latency - b.latency).slice(0, _maxActive).map(e => e.id));
        for (const e of active) if (!keep.has(e.id)) e.active = false;
      }
    },
    get refreshIntervalMs() { return refreshIntervalMs; },
    set refreshIntervalMs(v: number) { refreshIntervalMs = Math.max(60000, Number(v) || 86400000); },
    get autoRefresh() { return autoRefresh; },
    set autoRefresh(v: boolean) { autoRefresh = !!v; },
    get pingIntervalMs() { return pingIntervalMs; },
    set pingIntervalMs(v: number) { pingIntervalMs = Math.max(10000, Number(v) || 600000); },
    get maxProxyRetries() { return maxProxyRetries; },
    set maxProxyRetries(v: number) { maxProxyRetries = Math.max(0, Number(v) || 0); },
    thresholds,
    endpoints,
    get subscriptions(): ProxySubscription[] { return subscriptions; },
    set subscriptions(_v: unknown) { /* no-op */ },
    get refreshInProgress() { return refreshInProgress; },
    set refreshInProgress(v: boolean) { refreshInProgress = v; },
    removedSubscriptions,
    removedEndpoints,
    importFromClashYaml(yamlText: string, upstreamSubscription: string | null = null): number {
      return importYaml(yamlText, upstreamSubscription);
    },
    async importFromUrl(url: string): Promise<number> {
      const text = await fetchText(url);
      addSubscriptionFn(url);
      const sub = subscriptions.find(s => s.url === url);
      const n = importYaml(text, sub?.id ?? url);
      return n;
    },
    addSubscription(url: string, id?: string) { addSubscriptionFn(url, id); },
    removeSubscription(id: string) { removeSubscriptionFn(id); },
    async refreshAll(): Promise<number> { return refreshAllFn(); },
    async refreshSubscription(url: string): Promise<number> { return refreshSubscriptionFn(url); },
    async healthCheck(): Promise<void> { await healthCheckFn(); },
    pick() {
      if (!enabled) return undefined;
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
    activeCount: activeCountFn,
    get subscriptionUrls() { return subscriptions.map(s => s.url); },
    sortEndpoints() { sortEps(); },
  };

  // expose thresholds mutable via pool.thresholds (already object)
  return pool;
}
