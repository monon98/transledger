// Pure formatting, validation and filtering helpers for the proxy pool page.
// No DOM or network access so the page and unit tests share the same rules.

export type ProxyPickStrategy = 'latency_rr' | 'round_robin' | 'fastest';

export const PROXY_PICK_STRATEGIES: readonly ProxyPickStrategy[] = ['latency_rr', 'round_robin', 'fastest'];
export const PROXY_REFRESH_MIN_MS = 60_000;
export const PROXY_REFRESH_MAX_MS = 86_400_000;
export const PROXY_PING_MIN_MS = 10_000;
// Node timers overflow and fire almost immediately above this signed 32-bit bound.
export const PROXY_PING_MAX_MS = 2_147_483_647;
const DEFAULT_PAGE_SIZE = 10;

export type ProxyEndpointState = 'healthy' | 'degraded' | 'failed' | 'dormant';

export interface ProxyManualEndpointDraft {
  host: string;
  port: string;
  protocol: string;
  username: string;
  password: string;
}

export interface ProxyManualEndpointPayload {
  host: string;
  port: number;
  protocol: 'http' | 'socks5';
  username?: string;
  password?: string;
}

export type ProxyManualEndpointValidation =
  | { ok: true; value: ProxyManualEndpointPayload }
  | { ok: false; error: string };

export interface ProxyEndpointStateInfo {
  state: ProxyEndpointState;
  label: string;
}

export function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  if (typeof error === 'string' && error) return error;
  return '未知错误';
}

export function proxyEndpointState(endpoint: Record<string, unknown>): ProxyEndpointStateInfo {
  const probeAfter = Number(endpoint.probeAfter);
  const dormantSince = Number(endpoint.dormantSince);
  if ((Number.isFinite(probeAfter) && probeAfter > 0) || (Number.isFinite(dormantSince) && dormantSince > 0)) {
    return { state: 'dormant', label: '休眠探测' };
  }
  const healthy = !!endpoint.healthy;
  const priority = Number(endpoint.priority) || 0;
  if (healthy && priority >= 60) return { state: 'healthy', label: '健康' };
  if (priority > 0) return { state: 'degraded', label: '降级' };
  return { state: 'failed', label: '失效' };
}

export function proxyProtocolText(endpoint: Record<string, unknown>): string {
  const protocol = String(endpoint.protocol || '').trim().toUpperCase() || '未知协议';
  return protocol + ' · ' + (endpoint.hasCredentials ? '已配置凭据' : '未配置凭据');
}

export function proxyLatencyText(value: unknown): string {
  if (value === null || value === undefined || (typeof value === 'string' && value.trim() === '')) return '未测';
  const latency = Number(value);
  return Number.isFinite(latency) && latency >= 0 ? `${Math.round(latency)} ms` : '未测';
}

export function proxySubscriptionStatus(value: unknown): string {
  if (value === 'active') return '正常';
  if (value === 'failing') return '刷新异常';
  if (value === 'removed') return '已移除';
  return '状态未知';
}

export function proxyStrategyLabel(value: unknown): string {
  if (value === 'latency_rr') return '延迟优先轮取';
  if (value === 'round_robin') return '纯轮询';
  if (value === 'fastest') return '固定最快';
  return '未知策略';
}

export function proxyTimeText(value: unknown): string {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return '未刷新';
  const d = new Date(n);
  if (Number.isNaN(d.getTime())) return '时间未知';
  const pad = (x: number) => String(x).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

export interface ProxySettingsDraft {
  refreshIntervalMin: string;
  autoRefresh: boolean;
  pingIntervalMs: string;
  maxProxyRetries: string;
  maxActive: string;
  pickStrategy: string;
  thresholds: {
    pingDegraded: string;
    pingUnhealthy: string;
    pingRemove: string;
    subscriptionFailRemove: string;
  };
}

export interface ProxySettingsPayload {
  refreshIntervalMs: number;
  autoRefresh: boolean;
  pingIntervalMs: number;
  maxProxyRetries: number;
  maxActive: number;
  pickStrategy: ProxyPickStrategy;
  thresholds: {
    pingDegraded: number;
    pingUnhealthy: number;
    pingRemove: number;
    subscriptionFailRemove: number;
  };
}

export type ProxySettingsValidation =
  | { ok: true; value: ProxySettingsPayload }
  | { ok: false; errors: string[] };

function parseInteger(raw: string): number | null {
  const text = raw.trim();
  if (!/^\d+$/.test(text)) return null;
  const n = Number(text);
  return Number.isSafeInteger(n) ? n : null;
}

/** Validate every visible field before one atomic POST /proxy/settings. */
export function validateProxySettingsDraft(draft: ProxySettingsDraft): ProxySettingsValidation {
  const errors: string[] = [];
  const refreshMin = parseInteger(draft.refreshIntervalMin);
  if (refreshMin === null || refreshMin < 1 || refreshMin > 1440) errors.push('自动刷新间隔须为 1–1440 的整数（分钟）');
  const pingIntervalMs = parseInteger(draft.pingIntervalMs);
  if (pingIntervalMs === null || pingIntervalMs < PROXY_PING_MIN_MS || pingIntervalMs > PROXY_PING_MAX_MS) {
    errors.push(`探测间隔须为 ${PROXY_PING_MIN_MS}–${PROXY_PING_MAX_MS} 的整数（毫秒）`);
  }
  const maxProxyRetries = parseInteger(draft.maxProxyRetries);
  if (maxProxyRetries === null) errors.push('端点报错重试次数须为非负整数');
  const maxActive = parseInteger(draft.maxActive);
  if (maxActive === null || maxActive < 1) errors.push('备选池大小须为正整数');

  const pingDegraded = parseInteger(draft.thresholds.pingDegraded);
  const pingUnhealthy = parseInteger(draft.thresholds.pingUnhealthy);
  const pingRemove = parseInteger(draft.thresholds.pingRemove);
  const subscriptionFailRemove = parseInteger(draft.thresholds.subscriptionFailRemove);
  if (pingDegraded === null || pingDegraded < 1) errors.push('降级阈值须为正整数');
  if (pingUnhealthy === null || pingUnhealthy < 1) errors.push('不健康阈值须为正整数');
  if (pingRemove === null || pingRemove < 1) errors.push('移除阈值须为正整数');
  if (subscriptionFailRemove === null || subscriptionFailRemove < 1) errors.push('订阅失败移除阈值须为正整数');
  if (pingDegraded !== null && pingUnhealthy !== null && pingRemove !== null
    && pingDegraded >= 1 && pingUnhealthy >= 1 && pingRemove >= 1
    && !(pingDegraded <= pingUnhealthy && pingUnhealthy <= pingRemove)) {
    errors.push('健康阈值须满足：降级 ≤ 不健康 ≤ 移除');
  }

  const pickStrategy = draft.pickStrategy;
  if (pickStrategy !== 'latency_rr' && pickStrategy !== 'round_robin' && pickStrategy !== 'fastest') {
    errors.push('代理轮换策略无效');
  }

  if (errors.length > 0) return { ok: false, errors };
  return {
    ok: true,
    value: {
      refreshIntervalMs: (refreshMin as number) * 60_000,
      autoRefresh: draft.autoRefresh,
      pingIntervalMs: pingIntervalMs as number,
      maxProxyRetries: maxProxyRetries as number,
      maxActive: maxActive as number,
      pickStrategy: pickStrategy as ProxyPickStrategy,
      thresholds: {
        pingDegraded: pingDegraded as number,
        pingUnhealthy: pingUnhealthy as number,
        pingRemove: pingRemove as number,
        subscriptionFailRemove: subscriptionFailRemove as number,
      },
    },
  };
}

function isValidManualProxyHost(host: string): boolean {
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
}

/** Validate and normalize the manual proxy endpoint form before POST /proxy/add-endpoint. */
export function validateProxyManualEndpoint(draft: ProxyManualEndpointDraft): ProxyManualEndpointValidation {
  const host = draft.host.trim().toLowerCase();
  if (!host) return { ok: false, error: '请填写代理主机（仅主机名或 IP，不含协议、端口和路径）' };
  if (!isValidManualProxyHost(host)) return { ok: false, error: '代理主机格式不正确（仅填写主机名、IPv4 或方括号包裹的 IPv6，不含协议、端口和路径）' };
  const portText = draft.port.trim();
  if (!/^\d+$/.test(portText)) return { ok: false, error: '代理端口必须为 1–65535 的整数' };
  const port = Number(portText);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) return { ok: false, error: '代理端口必须为 1–65535 的整数' };
  if (draft.protocol !== 'http' && draft.protocol !== 'socks5') return { ok: false, error: '代理协议仅支持 http 或 socks5' };
  const username = draft.username !== '' ? draft.username : undefined;
  const password = draft.password !== '' ? draft.password : undefined;
  if (password && !username) return { ok: false, error: '填写密码前请先填写用户名（代理认证仅支持用户名，或用户名和密码）' };
  return {
    ok: true,
    value: {
      host,
      port,
      protocol: draft.protocol,
      ...(username !== undefined ? { username } : {}),
      ...(password !== undefined ? { password } : {}),
    },
  };
}

/** Client-side filter over the complete pool returned by GET /proxy. */
export function filterProxyEndpoints<T extends Record<string, unknown>>(
  endpoints: readonly T[],
  query: string,
  status: string,
): T[] {
  const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  return endpoints.filter((endpoint) => {
    if (status === 'active') {
      if (!endpoint.active) return false;
    } else if (status === 'healthy' || status === 'degraded' || status === 'failed' || status === 'dormant') {
      if (proxyEndpointState(endpoint).state !== status) return false;
    } else if (status !== '' && status !== 'all') {
      return false;
    }
    if (terms.length === 0) return true;
    const haystack = [endpoint.id, endpoint.host, endpoint.port, endpoint.upstreamSubscription]
      .map((part) => String(part ?? '')).join(' ').toLowerCase();
    return terms.every((term) => haystack.includes(term));
  });
}

export interface ProxyPage<T> {
  page: number;
  pages: number;
  total: number;
  items: T[];
}

/** Keep the current page valid when filtering or deleting shrinks the result set. */
export function paginateProxyItems<T>(all: readonly T[], page: number, pageSize = DEFAULT_PAGE_SIZE): ProxyPage<T> {
  const size = Number.isInteger(pageSize) && pageSize > 0 ? pageSize : DEFAULT_PAGE_SIZE;
  const pages = Math.max(1, Math.ceil(all.length / size));
  const requested = Number.isFinite(page) ? Math.trunc(page) : 1;
  const current = Math.min(pages, Math.max(1, requested));
  const start = (current - 1) * size;
  return { page: current, pages, total: all.length, items: all.slice(start, start + size) };
}
