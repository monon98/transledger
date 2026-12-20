/**
 * 应用层：代理池。
 */

import { parse } from 'yaml';
import { randomUUID } from 'node:crypto';
import { ClashYamlSchema, type ClashYaml } from '../../domain/translation/api-schemas.js';
import type { ProxyPickStrategy } from '../../domain/proxy/proxy-settings.js';
import { proxyFetch } from '../../infrastructure/proxy/proxy-fetch.js';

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
  username?: string | undefined;
  password?: string | undefined;
  dormantSince?: number | undefined;
  probeAfter?: number | undefined;
  probeAttempts?: number | undefined;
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

export interface ProxyRefreshProgress {
  active: boolean;
  total: number;
  completed: number;
  currentUrl: string | null;
  startedAt: number;
  finishedAt: number | null;
}

export interface ProxySubscriptionRefreshResult {
  url: string;
  error: string | null;
  failCount: number;
  removed: boolean;
}

interface ParsedProxyEntry {
  id: string;
  host: string;
  port: number;
  protocol: 'http' | 'socks5';
  username?: string;
  password?: string;
}

interface ParsedSubscription {
  entries: ParsedProxyEntry[];
  unsupported: Record<string, number>;
  invalid: number;
}

function safeDecodeUriComponent(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function decodeSubscriptionContent(rawText: string): string {
  const text = rawText.replace(/^\uFEFF/, '').trim();
  if (!text) return text;
  const compact = text.replace(/\s+/g, '');
  if (compact.length < 16 || compact.length % 4 === 1 || !/^[A-Za-z0-9+/_-]+={0,2}$/.test(compact)) return text;
  const body = compact.replace(/=+$/, '').replace(/-/g, '+').replace(/_/g, '/');
  const padded = body + '='.repeat((4 - (body.length % 4)) % 4);
  try {
    const decoded = Buffer.from(padded, 'base64').toString('utf8').replace(/^\uFEFF/, '').trim();
    if (!decoded || decoded.includes('\uFFFD')) return text;
    if (/proxies\s*:/i.test(decoded) || /[a-z][a-z0-9+.-]*:\/\//i.test(decoded)) return decoded;
  } catch {
    // 不是 base64 订阅，继续按原文解析
  }
  return text;
}

function parseProxyUri(line: string): { entry?: ParsedProxyEntry; unsupported?: string; invalid?: true } {
  const hashIdx = line.indexOf('#');
  const namePart = hashIdx >= 0 ? line.slice(hashIdx + 1) : '';
  const main = hashIdx >= 0 ? line.slice(0, hashIdx) : line;
  const schemeMatch = /^([a-zA-Z][a-zA-Z0-9+.-]*):\/\//.exec(main);
  if (!schemeMatch) return { invalid: true };
  const scheme = (schemeMatch[1] ?? '').toLowerCase();
  if (scheme !== 'http' && scheme !== 'socks5' && scheme !== 'socks') return { unsupported: scheme };
  const rest = main.slice(schemeMatch[0].length);
  const atIdx = rest.lastIndexOf('@');
  const authority = (atIdx >= 0 ? rest.slice(atIdx + 1) : rest).split(/[/?]/)[0] ?? '';
  const userinfo = atIdx >= 0 ? rest.slice(0, atIdx) : '';
  const hostMatch = /^(\[[^\]]+\]|[^:]+)(?::(\d+))?$/.exec(authority);
  if (!hostMatch) return { invalid: true };
  const host = hostMatch[1] ?? '';
  const port = hostMatch[2] ? Number(hostMatch[2]) : NaN;
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535) return { invalid: true };
  const colonIdx = userinfo.indexOf(':');
  const rawUser = colonIdx >= 0 ? userinfo.slice(0, colonIdx) : userinfo;
  const rawPass = colonIdx >= 0 ? userinfo.slice(colonIdx + 1) : '';
  const username = rawUser ? safeDecodeUriComponent(rawUser) : undefined;
  const password = rawPass ? safeDecodeUriComponent(rawPass) : undefined;
  const name = namePart ? safeDecodeUriComponent(namePart) : '';
  const entry: ParsedProxyEntry = {
    id: name || `${host}:${port}`,
    host,
    port,
    protocol: scheme === 'http' ? 'http' : 'socks5',
    ...(username ? { username } : {}),
    ...(password ? { password } : {}),
  };
  return { entry };
}

function parseSubscriptionContent(rawText: string): ParsedSubscription {
  const text = decodeSubscriptionContent(rawText);
  if (!text) throw new Error('订阅内容为空');
  const entries: ParsedProxyEntry[] = [];
  const unsupported: Record<string, number> = {};
  let invalid = 0;
  let parsedYaml: unknown;
  let yamlError: unknown = null;
  try {
    parsedYaml = parse(text);
  } catch (e) {
    yamlError = e;
  }
  if (parsedYaml && typeof parsedYaml === 'object' && !Array.isArray(parsedYaml)) {
    const parsed = ClashYamlSchema.safeParse(parsedYaml);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      const field = issue && issue.path.length > 0 ? `（字段 ${issue.path.map(String).join('.')}）` : '';
      throw new Error(`Clash YAML 解析失败${field}：${issue?.message ?? '字段格式不正确'}`);
    }
    const doc = parsed.data as ClashYaml;
    if (!Array.isArray(doc.proxies)) {
      throw new Error('订阅内容未找到 proxies 列表（需要 Clash YAML 或节点 URI 列表）');
    }
    for (const p of doc.proxies) {
      if (!p) {
        invalid++;
        continue;
      }
      const type = p.type?.trim().toLowerCase();
      if (type && type !== 'http' && type !== 'socks5') {
        unsupported[type] = (unsupported[type] ?? 0) + 1;
        continue;
      }
      const host = String(p.server ?? '').trim();
      const port = Number(p.port);
      if (!host || !Number.isInteger(port) || port < 1 || port > 65535) {
        invalid++;
        continue;
      }
      const username = p.username != null && String(p.username) !== '' ? String(p.username) : undefined;
      const password = p.password != null && String(p.password) !== '' ? String(p.password) : undefined;
      const rawName = p.name != null ? String(p.name) : '';
      entries.push({
        id: rawName || `${host}:${port}`,
        host,
        port,
        protocol: type === 'socks5' ? 'socks5' : 'http',
        ...(username !== undefined ? { username } : {}),
        ...(password !== undefined ? { password } : {}),
      });
    }
  } else {
    const lines = text.split(/\r?\n/).map((line) => line.trim()).filter((line) => line && !line.startsWith('#'));
    for (const line of lines) {
      const result = parseProxyUri(line);
      if (result.entry) entries.push(result.entry);
      else if (result.unsupported) unsupported[result.unsupported] = (unsupported[result.unsupported] ?? 0) + 1;
      else invalid++;
    }
  }
  if (entries.length === 0) {
    const unsupportedText = Object.entries(unsupported)
      .filter(([, count]) => count > 0)
      .map(([protocol, count]) => `${protocol}×${count}`)
      .join('、');
    if (unsupportedText) {
      throw new Error(`订阅格式可识别，但当前代理池仅支持 http/socks5，检测到不支持的协议：${unsupportedText}`);
    }
    if (invalid > 0) throw new Error(`订阅内容未包含可用的 http/socks5 节点（${invalid} 条无效）`);
    if (yamlError) throw new Error('订阅内容格式无法识别：需要 Clash YAML 或节点 URI 列表');
    throw new Error('订阅中没有可用的 http/socks5 节点');
  }
  return { entries, unsupported, invalid };
}

export interface ManualProxyEndpointInput {
  host?: unknown;
  port?: unknown;
  protocol?: unknown;
  username?: unknown;
  password?: unknown;
}

export type AddManualProxyEndpointResult =
  | { ok: true; endpoint: ProxyEndpoint }
  | { ok: false; error: string };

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
  readonly refreshProgress: ProxyRefreshProgress;
  subscriptionRefreshResult(url: string): ProxySubscriptionRefreshResult | undefined;
  removedSubscriptions: string[];
  removedEndpoints: string[];
  importFromClashYaml(yamlText: string, upstreamSubscription?: string | null): number;
  addManualEndpoint(input: ManualProxyEndpointInput): AddManualProxyEndpointResult;
  importFromUrl(url: string): Promise<number>;
  addSubscription(url: string, id?: string): void;
  removeSubscription(id: string): void;
  refreshAll(): Promise<number>;
  refreshSubscription(url: string): Promise<number>;
  healthCheck(): Promise<void>;
  pick(): ProxyEndpoint | undefined;
  acquireEndpoint(id: string): boolean;
  releaseEndpoint(id: string): void;
  endpointInFlight(id: string): number;
  deleteEndpoint(id: string): void;
  setActive(id: string, active: boolean): boolean;
  activeCount(): number;
  readonly subscriptionUrls: string[];
  readonly pickStrategy: ProxyPickStrategy;
  setPickStrategy(s: string): void;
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
  const inFlightByEndpoint = new Map<string, number>(); // endpointId -> 在飞请求数（pick 时优先未达上限者）
  let pickStrategy: ProxyPickStrategy = 'latency_rr';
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
  let refreshProgress: ProxyRefreshProgress = { active: false, total: 0, completed: 0, currentUrl: null, startedAt: 0, finishedAt: null };
  const subscriptionRefreshResults = new Map<string, ProxySubscriptionRefreshResult>();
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
    const parsed = parseSubscriptionContent(yamlText);
    let added = 0;
    for (const p of parsed.entries) {
      const { host, port, protocol: proto, username, password } = p;
      const existing = endpoints.find(e => e.host === host && e.port === port && e.protocol === proto);
      if (existing) {
        if (!existing.username && username) existing.username = username;
        if (!existing.password && password) existing.password = password;
        if (existing.upstreamSubscription === null && upstreamSubscription) existing.upstreamSubscription = upstreamSubscription;
        // preserve state
        continue;
      }
      endpoints.push({
        id: p.id, host, port, protocol: proto, healthy: true, latency: -1, lastCheck: 0,
        lastSuccessAt: 0, pingFailCount: 0, failCount: 0, priority: 100, active: false,
        upstreamSubscription,
        ...(username ? { username } : {}),
        ...(password ? { password } : {}),
      });
      added++;
    }
    sortEps();
    return added;
  };

  const isValidManualHost = (host: string): boolean => {
    if (/^\[[0-9a-f:.]+\]$/.test(host)) {
      try {
        new URL('http://' + host);
        return true;
      } catch {
        return false;
      }
    }
    if (host.length > 253 || host.includes(':') || host.includes('..')) return false;
    return host.split('.').every((label) => label.length >= 1 && label.length <= 63 && /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label));
  };

  const addManualEndpointFn = (input: ManualProxyEndpointInput): AddManualProxyEndpointResult => {
    const host = typeof input.host === 'string' ? input.host.trim().toLowerCase() : '';
    if (!host) return { ok: false, error: '请填写代理主机（仅主机名或 IP，不含协议、端口和路径）' };
    if (!isValidManualHost(host)) return { ok: false, error: '代理主机格式不正确（仅填写主机名、IPv4 或方括号包裹的 IPv6，不含协议、端口和路径）' };
    const port = typeof input.port === 'number' ? input.port : Number.NaN;
    if (!Number.isInteger(port) || port < 1 || port > 65535) return { ok: false, error: '代理端口必须为 1–65535 的整数' };
    if (input.protocol !== 'http' && input.protocol !== 'socks5') return { ok: false, error: '代理协议仅支持 http 或 socks5' };
    const protocol = input.protocol;
    let username: string | undefined;
    let password: string | undefined;
    if (input.username !== undefined && input.username !== null) {
      if (typeof input.username !== 'string') return { ok: false, error: '用户名必须是字符串' };
      if (input.username !== '') username = input.username;
    }
    if (input.password !== undefined && input.password !== null) {
      if (typeof input.password !== 'string') return { ok: false, error: '密码必须是字符串' };
      if (input.password !== '') password = input.password;
    }
    if (password && !username) return { ok: false, error: '填写密码前请先填写用户名（代理认证仅支持用户名，或用户名和密码）' };
    const existing = endpoints.find((e) => e.host.toLowerCase() === host && e.port === port && e.protocol === protocol);
    if (existing) return { ok: false, error: '已存在相同协议、主机和端口的代理端点：' + existing.id };
    const baseId = ('manual-' + protocol + '-' + host + '-' + port).replace(/[^a-zA-Z0-9.-]+/g, '-');
    let id = baseId;
    let suffix = 2;
    while (endpoints.some((e) => e.id === id)) id = baseId + '-' + suffix++;
    const endpoint: ProxyEndpoint = {
      id, host, port, protocol, healthy: true, latency: -1, lastCheck: 0,
      lastSuccessAt: 0, pingFailCount: 0, failCount: 0, priority: 100, active: false,
      upstreamSubscription: null,
      ...(username !== undefined ? { username } : {}),
      ...(password !== undefined ? { password } : {}),
    };
    endpoints.push(endpoint);
    sortEps();
    return { ok: true, endpoint };
  };

  const finalPing = async (ep: ProxyEndpoint): Promise<boolean> => {
    const start = Date.now();
    try {
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), 10000);
      await proxyFetch('http://example.com/', { signal: ctrl.signal }, ep);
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
      return false;
    }
  };

  // 恢复探测：finalPing 失败不再永久摘除，改休眠并指数退避复测；
  // 复测成功恢复 healthy（有空位时重新 active），失败继续退避（上限 24h）。
  const markDormant = (ep: ProxyEndpoint) => {
    const attempts = (ep.probeAttempts ?? 0) + 1;
    ep.probeAttempts = attempts;
    ep.dormantSince = ep.dormantSince ?? Date.now();
    const backoff = Math.min(24 * 3600 * 1000, 30 * 60 * 1000 * Math.pow(2, Math.max(0, attempts - 1)));
    ep.probeAfter = Date.now() + backoff;
    ep.active = false;
    ep.healthy = false;
  };

  const probeDormant = async () => {
    const due = endpoints.filter(e => e.probeAfter != null && e.probeAfter <= Date.now()).slice(0, 3);
    await Promise.all(due.map(async (e) => {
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
        e.dormantSince = undefined;
        e.probeAfter = undefined;
        e.probeAttempts = 0;
        if (activeCountFn() < _maxActive) e.active = true;
      } catch {
        e.lastCheck = Date.now();
        markDormant(e);
      }
    }));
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
          if (!(await finalPing(e))) markDormant(e);
        }
      }
    }));

    // 2. refill active pool
    await probeDormant();
    const testedThisCall = new Set<string>();
    while (endpoints.filter(e => e.active).length < _maxActive) {
      const need = _maxActive - endpoints.filter(e => e.active).length;
      const pool = endpoints
        .filter(e => !e.active && !testedThisCall.has(e.id) && e.probeAfter == null)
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
            if (!(await finalPing(e))) markDormant(e);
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
    const sub = findSub(url) ?? findSubById(url);
    const realUrl = sub?.url ?? url;
    try {
      const text = await fetchText(realUrl);
      if (!sub) addSubscriptionFn(realUrl);
      const sid = findSub(realUrl)?.id ?? realUrl;
      const imported = importYaml(text, sid);
      // update sub metadata
      if (sub) {
        sub.failCount = 0;
        sub.lastRefreshAt = Date.now();
        sub.lastError = null;
        sub.status = 'active';
        sub.removedAt = null;
      } else {
        addSubscriptionFn(realUrl);
      }
      subscriptionRefreshResults.delete(url);
      subscriptionRefreshResults.delete(realUrl);
      // count endpoints
      return imported;
    } catch (e) {
      const error = e instanceof Error ? e.message : String(e);
      if (sub) {
        sub.failCount++;
        sub.lastRefreshAt = Date.now();
        sub.lastError = error;
        sub.status = sub.failCount >= thresholds.subscriptionFailRemove ? 'failing' : 'failing';
        if (sub.failCount >= thresholds.subscriptionFailRemove) {
          // auto remove
          removeSubscriptionFn(realUrl);
          sub.status = 'removed';
          sub.removedAt = Date.now();
          removedSubscriptions.push(realUrl);
        }
      }
      const result: ProxySubscriptionRefreshResult = {
        url: realUrl,
        error,
        failCount: sub?.failCount ?? 0,
        removed: sub ? sub.status === 'removed' : false,
      };
      subscriptionRefreshResults.set(url, result);
      subscriptionRefreshResults.set(realUrl, result);
      return 0;
    }
  };

  const refreshAllFn = async (): Promise<number> => {
    if (refreshInProgress) return 0;
    refreshInProgress = true;
    let total = 0;
    removedSubscriptions.length = 0;
    const urls = subscriptions.map(s => s.url);
    refreshProgress = {
      active: true,
      total: urls.length,
      completed: 0,
      currentUrl: urls[0] ?? null,
      startedAt: Date.now(),
      finishedAt: null,
    };
    try {
      for (const url of urls) {
        refreshProgress.currentUrl = url;
        total += await refreshSubscriptionFn(url);
        refreshProgress.completed++;
      }
      await healthCheckFn();
    } finally {
      refreshProgress = { ...refreshProgress, active: false, currentUrl: null, finishedAt: Date.now() };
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
    get refreshProgress(): ProxyRefreshProgress { return { ...refreshProgress }; },
    subscriptionRefreshResult(url: string): ProxySubscriptionRefreshResult | undefined {
      const r = subscriptionRefreshResults.get(url);
      return r ? { ...r } : undefined;
    },
    removedSubscriptions,
    removedEndpoints,
    importFromClashYaml(yamlText: string, upstreamSubscription: string | null = null): number {
      return importYaml(yamlText, upstreamSubscription);
    },
    addManualEndpoint(input: ManualProxyEndpointInput): AddManualProxyEndpointResult {
      return addManualEndpointFn(input);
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
      // 在飞上限软门控：优先未达 maxParallel 的端点，全部达上限时回退全集（不饿死）
      const underCap = candidates.filter(e => (inFlightByEndpoint.get(e.id) ?? 0) < _maxParallel);
      if (underCap.length > 0) candidates = underCap;
      if (pickStrategy === 'fastest') { candidates.sort((a, b) => (a.latency < 0 ? 99999 : a.latency) - (b.latency < 0 ? 99999 : b.latency)); return candidates[0]; }
      if (pickStrategy !== 'round_robin') candidates.sort((a, b) => (a.latency < 0 ? 99999 : a.latency) - (b.latency < 0 ? 99999 : b.latency));
      const ep = candidates[rrIndex % candidates.length]!;
      rrIndex++;
      return ep;
    },
    acquireEndpoint(id: string): boolean {
      const cur = inFlightByEndpoint.get(id) ?? 0;
      inFlightByEndpoint.set(id, cur + 1);
      return cur < _maxParallel;
    },
    releaseEndpoint(id: string): void {
      const cur = (inFlightByEndpoint.get(id) ?? 0) - 1;
      if (cur <= 0) inFlightByEndpoint.delete(id); else inFlightByEndpoint.set(id, cur);
    },
    endpointInFlight(id: string): number { return inFlightByEndpoint.get(id) ?? 0; },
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
    get pickStrategy() { return pickStrategy; },
    setPickStrategy(s: string) { if (s === 'latency_rr' || s === 'round_robin' || s === 'fastest') pickStrategy = s; },
  };

  // expose thresholds mutable via pool.thresholds (already object)
  return pool;
}
