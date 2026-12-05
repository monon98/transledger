/**
 * 基础设施层：代理感知的 fetch 包装，按 data/proxy.json 配置自动走代理。
 */

import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { HttpsProxyAgent } from 'https-proxy-agent';
import { SocksProxyAgent } from 'socks-proxy-agent';

interface ProxyEndpoint { id: string; host: string; port: number; protocol: 'http' | 'socks5'; healthy: boolean; }
interface ProxyState { enabled: boolean; endpoints: ProxyEndpoint[]; }

let rr = 0;

function loadProxyState(): ProxyState | null {
  try {
    const f = join(process.cwd(), 'data', 'proxy.json');
    if (!existsSync(f)) return null;
    return JSON.parse(readFileSync(f, 'utf8')) as ProxyState;
  } catch {
    return null;
  }
}

/** 代理感知 fetch：启用时自动选取健康端点并走代理。 */
export async function proxyFetch(input: any, init?: RequestInit): Promise<Response> {
  const state = loadProxyState();
  const endpoints = state?.endpoints?.filter(e => e.healthy) ?? [];
  if (!state?.enabled || endpoints.length === 0) {
    return fetch(input, init);
  }
  const ep = endpoints[rr % endpoints.length]!;
  rr++;
  const proxyUrl = `${ep.protocol}://${ep.host}:${ep.port}`;
  const agent = ep.protocol === 'socks5'
    ? new SocksProxyAgent(proxyUrl)
    : new HttpsProxyAgent(proxyUrl);
  const urlStr = typeof input === 'string' ? input : (input as any)?.url ?? String(input);
  try { (await import('node:fs')).appendFileSync(process.env.LOG_PATH ?? 'data/daemon.log', `[proxy] via ${proxyUrl} -> ${urlStr}\n`); } catch {}
  return fetch(input, { ...init, agent } as any);
}