/**
 * 基础设施层：代理端点路由的 fetch 包装，按数据库配置自动选择代理端点。
 * 支持多个代理端点并行，但每个 IP 同一时间只处理一条请求（串行）。
 */

import { existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { HttpsProxyAgent } from 'https-proxy-agent';
import { env } from '../../config/env.js';
import { logger } from '../logging/logger.js';
import { SocksProxyAgent } from 'socks-proxy-agent';
import { DatabaseSync } from 'node:sqlite';
import { ProxyEndpointRowSchema, ProxySettingRowSchema, type ProxyEndpointRow, type ProxySettingRow } from '../../domain/translation/api-schemas.js';
import { logSwallowed } from '../logging/logger.js';
import { getProxySettingRow } from '../storage/repositories/settings.js';
import { listProxyEndpoints } from '../storage/repositories/proxy.js';

interface ProxyEndpoint { id: string; host: string; port: number; protocol: 'http' | 'socks5'; healthy: boolean; }

/** 带代理 agent 的扩展 RequestInit 类型（Node.js 特有） */
interface ProxyRequestInit extends RequestInit {
  agent?: import('http').Agent | import('https').Agent;
}

// 按代理端点 URL 复用 Agent（避免每请求新建连接池）；代理端点数有限，超 64 时整表清理防泄漏
const agentCache = new Map<string, import('http').Agent | import('https').Agent>();
function getProxyAgent(protocol: string, proxyUrl: string): import('http').Agent | import('https').Agent {
  let a = agentCache.get(proxyUrl);
  if (!a) {
    a = protocol === 'socks5' ? new SocksProxyAgent(proxyUrl) : new HttpsProxyAgent(proxyUrl);
    if (agentCache.size > 64) agentCache.clear();
    agentCache.set(proxyUrl, a);
  }
  return a;
}

// 复用数据库连接，避免每次请求重新打开/关闭 SQLite（热路径性能）
let cachedProxyDb: DatabaseSync | null = null;
let cachedProxyDbPath: string | null = null;
let cachedProxyDbSig: string | null = null;

function fileSig(dbPath: string): string | null {
  try {
    const st = statSync(dbPath);
    return `${st.ino}:${st.mtimeMs}:${st.size}`;
  } catch { return null; }
}

function getProxyDb(dbPath: string): DatabaseSync | null {
  if (!existsSync(dbPath)) {
    if (cachedProxyDb && cachedProxyDbPath === dbPath) {
      try { cachedProxyDb.close(); } catch (e) { logSwallowed('proxy-fetch.ts', e); }
      cachedProxyDb = null;
      cachedProxyDbPath = null;
      cachedProxyDbSig = null;
    }
    return null;
  }
  const sig = fileSig(dbPath);
  if (cachedProxyDb && cachedProxyDbPath === dbPath) {
    if (sig && sig === cachedProxyDbSig) return cachedProxyDb;
    // same path but file replaced: reopen
    try { cachedProxyDb.close(); } catch (e) { logSwallowed('proxy-fetch.ts', e); }
    cachedProxyDb = null;
    cachedProxyDbPath = null;
    cachedProxyDbSig = null;
  }
  try { cachedProxyDb?.close(); } catch (e) { logSwallowed('proxy-fetch.ts', e); }
  try {
    cachedProxyDb = new DatabaseSync(dbPath);
    cachedProxyDbPath = dbPath;
    cachedProxyDbSig = sig;
    return cachedProxyDb;
  } catch (error) {
    logger.debug({ scope: 'proxy', error: error instanceof Error ? error.message : String(error) }, 'proxy db open failed');
    cachedProxyDb = null;
    cachedProxyDbPath = null;
    cachedProxyDbSig = null;
    return null;
  }
}

/** 读取代理配置（从 SQLite）。 */
function loadProxyConfig(): { enabled: boolean; endpoints: ProxyEndpoint[]; maxParallel: number } {
  const dbPath = env.DB_PATH;
  const db = getProxyDb(dbPath);
  if (!db) return { enabled: false, endpoints: [], maxParallel: 3 };
  try {
    const enabledRow = ProxySettingRowSchema.nullable().parse(getProxySettingRow(db, 'enabled'));
    const mpRow = ProxySettingRowSchema.nullable().parse(getProxySettingRow(db, 'max_parallel'));
    const rawEndpoints = listProxyEndpoints(db);
    const endpoints: ProxyEndpointRow[] = rawEndpoints.map(r => ProxyEndpointRowSchema.parse(r));
    return {
      enabled: enabledRow?.value === '1',
      endpoints: endpoints.map(r => ({ id: r.id, host: r.host, port: r.port, protocol: r.protocol, healthy: r.healthy })),
      maxParallel: mpRow?.value ? Number(mpRow.value) || 3 : 3,
    };
  } catch (error) {
    logger.debug({ scope: 'proxy', error: error instanceof Error ? error.message : String(error) }, 'proxy config load failed');
    return { enabled: false, endpoints: [], maxParallel: 3 };
  }
}

// 每个 IP 的占用状态
const busy = new Set<string>();
// 自动走代理端点请求的轮转游标：每次选取后递增，重试/连续请求优先换下一个空闲健康端点。
let rrCursor = 0;

/**
 * 从健康且空闲的端点中按 id 排序后轮转选取。
 * 纯函数便于单测；busy.size 达到 maxParallel 时不选取，游标保持不变。
 */
export function pickRotatingEndpoint<T extends { id: string; healthy: boolean }>(
  endpoints: T[],
  busyIds: ReadonlySet<string>,
  maxParallel: number,
  cursor: number,
): { endpoint: T | undefined; nextCursor: number } {
  const healthy = endpoints.filter(e => e.healthy);
  if (healthy.length === 0 || busyIds.size >= maxParallel) return { endpoint: undefined, nextCursor: cursor };
  const free = healthy
    .filter(e => !busyIds.has(e.id))
    .sort((a, b) => a.id.localeCompare(b.id));
  if (free.length === 0) return { endpoint: undefined, nextCursor: cursor };
  return {
    endpoint: free[cursor % free.length]!,
    nextCursor: (cursor + 1) % 1_000_000,
  };
}

function pickAvailable(endpoints: ProxyEndpoint[], maxParallel: number): ProxyEndpoint | undefined {
  // 可用 = 健康且未被占用，且当前占用数 < maxParallel；轮转避免连续重试反复落到同一端点。
  const { endpoint, nextCursor } = pickRotatingEndpoint(endpoints, busy, maxParallel, rrCursor);
  if (endpoint) rrCursor = nextCursor;
  return endpoint;
}

async function acquireProxy(cfg: { endpoints: ProxyEndpoint[]; maxParallel: number }): Promise<ProxyEndpoint | undefined> {
  const timeout = 30000;
  const start = Date.now();
  while (Date.now() - start < timeout) {
    const ep = pickAvailable(cfg.endpoints, cfg.maxParallel);
    if (ep) { busy.add(ep.id); return ep; }
    // 无可用且无健康代理端点 → 直接返回 undefined
    if (cfg.endpoints.filter(e => e.healthy).length === 0) return undefined;
    await new Promise(r => setTimeout(r, 50));
  }
  return undefined;
}

function releaseProxy(ep: ProxyEndpoint | undefined) {
  if (ep) busy.delete(ep.id);
}

// per-IP 令牌桶（限流+等待）：速率/突发由 env 控制，rate=0 表示关闭
const ipBuckets = new Map<string, { tokens: number; last: number }>();
async function acquireIpToken(key: string): Promise<number> {
  const rate = env.PROXY_IP_RATE_PER_SEC;
  if (!rate || rate <= 0) return 0;
  const burst = Math.max(1, env.PROXY_IP_BURST);
  const start = Date.now();
  for (;;) {
    const now = Date.now();
    let b = ipBuckets.get(key);
    if (!b) { b = { tokens: burst, last: now }; ipBuckets.set(key, b); }
    b.tokens = Math.min(burst, b.tokens + ((now - b.last) / 1000) * rate);
    b.last = now;
    if (b.tokens >= 1) { b.tokens -= 1; return now - start; }
    await new Promise(r => setTimeout(r, Math.min(100, Math.ceil(((1 - b.tokens) / rate) * 1000))));
  }
}
function urlHost(input: string | URL | Request): string {
  try { const u = typeof input === 'string' ? input : (input instanceof URL ? input.href : String((input as Request).url ?? '')); return new URL(u).host; } catch { return ''; }
}

/** 代理端点路由 fetch：启用时自动选取健康代理端点并走该代理端点；每个 IP 串行，多 IP 并行。 */
function buildProxyUrl(x: { protocol: string; host: string; port: number; username?: string | undefined; password?: string | undefined }): string {
  const auth = x.username ? `${encodeURIComponent(x.username)}${x.password ? ':' + encodeURIComponent(x.password) : ''}@` : '';
  return `${x.protocol}://${auth}${x.host}:${x.port}`;
}
function maskProxyUrl(x: { protocol: string; host: string; port: number }): string { return `${x.protocol}://${x.host}:${x.port}`; }

export async function proxyFetch(input: string | URL | Request, init?: RequestInit, proxy?: { host: string; port: number; protocol: 'http' | 'socks5'; username?: string | undefined; password?: string | undefined }): Promise<Response> {
  if (proxy) {
    const proxyUrl = buildProxyUrl(proxy);
    const maskedProxyUrl = maskProxyUrl(proxy);
    const agent = getProxyAgent(proxy.protocol, proxyUrl);
    const urlStr = typeof input === 'string' ? input : (input instanceof URL ? input.href : ('url' in input ? String((input as Request).url ?? '') : String(input)));
    await acquireIpToken(`${proxy.host}:${proxy.port}`);
    const proxyInit: ProxyRequestInit = { ...init, agent };
    const t0 = Date.now();
    try { const res = await fetch(input as string | URL | Request, proxyInit); logger.debug({ scope: 'proxy', via: maskedProxyUrl, url: urlHost(input), status: res.status, durationMs: Date.now() - t0 }, 'proxy request done'); return res; } catch (e) { logger.warn({ scope: 'proxy', via: maskedProxyUrl, url: urlHost(input), durationMs: Date.now() - t0, error: e instanceof Error ? e.message : String(e) }, 'proxy request failed'); throw e; }
  }
  const cfg = loadProxyConfig();
  const endpoints = cfg.endpoints.filter(e => e.healthy);
  if (!cfg.enabled || endpoints.length === 0) {
    return fetch(input as string, init);
  }
  const ep = await acquireProxy({ endpoints, maxParallel: cfg.maxParallel });
  if (!ep) {
    // 无可用代理端点，直连
    return fetch(input as string, init);
  }
  const proxyUrl = buildProxyUrl(ep);
  const maskedProxyUrl = maskProxyUrl(ep);
  const agent = getProxyAgent(ep.protocol, proxyUrl);
  const urlStr = typeof input === 'string' ? input : (input instanceof URL ? input.href : ('url' in input ? String((input as Request).url ?? '') : String(input)));
  await acquireIpToken(ep.id);
  const proxyInit: ProxyRequestInit = { ...init, agent };
  const t0 = Date.now();
  try {
    const res = await fetch(input as string | URL | Request, proxyInit);
    logger.debug({ scope: 'proxy', via: maskedProxyUrl, endpointId: ep.id, url: urlHost(input), status: res.status, durationMs: Date.now() - t0 }, 'proxy request done');
    return res;
  } catch (e) {
    logger.warn({ scope: 'proxy', via: maskedProxyUrl, endpointId: ep.id, url: urlHost(input), durationMs: Date.now() - t0, error: e instanceof Error ? e.message : String(e) }, 'proxy request failed');
    throw e;
  } finally {
    releaseProxy(ep);
  }
}
