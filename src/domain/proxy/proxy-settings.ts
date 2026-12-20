/**
 * 代理池待应用设置：纯校验与快照合并。
 * 路由只把通过校验的完整快照写入内存；任一字段非法则不产生部分修改。
 */

export type ProxyPickStrategy = 'latency_rr' | 'round_robin' | 'fastest';

export interface ProxySettingsSnapshot {
  refreshIntervalMs: number;
  autoRefresh: boolean;
  pingIntervalMs: number;
  maxProxyRetries: number;
  thresholds: {
    pingDegraded: number;
    pingUnhealthy: number;
    pingRemove: number;
    subscriptionFailRemove: number;
  };
  maxParallel: number;
  maxActive: number;
  pickStrategy: ProxyPickStrategy;
}

export type ProxySettingsPatchResult =
  | { ok: true; settings: ProxySettingsSnapshot }
  | { ok: false; error: string };

export const PROXY_REFRESH_MIN_MS = 60_000;
export const PROXY_REFRESH_MAX_MS = 86_400_000;
export const PROXY_PING_MIN_MS = 10_000;
// setTimeout 的最大安全延迟；超过后 Node 会溢出为 1ms 并持续刷日志。
export const PROXY_PING_MAX_MS = 2_147_483_647;

const THRESHOLD_KEYS = ['pingDegraded', 'pingUnhealthy', 'pingRemove', 'subscriptionFailRemove'] as const;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isIntegerInRange(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max;
}

export function validateProxySettingsPatch(input: unknown, base: ProxySettingsSnapshot): ProxySettingsPatchResult {
  if (!isPlainObject(input)) return { ok: false, error: 'invalid proxy settings' };
  const next: ProxySettingsSnapshot = { ...base, thresholds: { ...base.thresholds } };

  if (input.refreshIntervalMs !== undefined) {
    if (!isIntegerInRange(input.refreshIntervalMs, PROXY_REFRESH_MIN_MS, PROXY_REFRESH_MAX_MS)) return { ok: false, error: 'invalid refreshIntervalMs' };
    next.refreshIntervalMs = input.refreshIntervalMs;
  }
  if (input.autoRefresh !== undefined) {
    if (typeof input.autoRefresh !== 'boolean') return { ok: false, error: 'invalid autoRefresh' };
    next.autoRefresh = input.autoRefresh;
  }
  if (input.pingIntervalMs !== undefined) {
    if (!isIntegerInRange(input.pingIntervalMs, PROXY_PING_MIN_MS, PROXY_PING_MAX_MS)) return { ok: false, error: 'invalid pingIntervalMs' };
    next.pingIntervalMs = input.pingIntervalMs;
  }
  if (input.maxProxyRetries !== undefined) {
    if (!isIntegerInRange(input.maxProxyRetries, 0, Number.MAX_SAFE_INTEGER)) return { ok: false, error: 'invalid maxProxyRetries' };
    next.maxProxyRetries = input.maxProxyRetries;
  }
  if (input.maxParallel !== undefined) {
    if (!isIntegerInRange(input.maxParallel, 1, Number.MAX_SAFE_INTEGER)) return { ok: false, error: 'invalid maxParallel' };
    next.maxParallel = input.maxParallel;
  }
  if (input.maxActive !== undefined) {
    if (!isIntegerInRange(input.maxActive, 1, Number.MAX_SAFE_INTEGER)) return { ok: false, error: 'invalid maxActive' };
    next.maxActive = input.maxActive;
  }
  if (input.pickStrategy !== undefined) {
    if (input.pickStrategy !== 'latency_rr' && input.pickStrategy !== 'round_robin' && input.pickStrategy !== 'fastest') return { ok: false, error: 'invalid pickStrategy' };
    next.pickStrategy = input.pickStrategy;
  }
  if (input.thresholds !== undefined) {
    if (!isPlainObject(input.thresholds)) return { ok: false, error: 'invalid thresholds' };
    const patch = input.thresholds;
    if (Object.keys(patch).some((key) => !THRESHOLD_KEYS.includes(key as typeof THRESHOLD_KEYS[number]))) {
      return { ok: false, error: 'invalid thresholds' };
    }
    for (const key of THRESHOLD_KEYS) {
      const value = patch[key];
      if (value === undefined) continue;
      if (!isIntegerInRange(value, 1, Number.MAX_SAFE_INTEGER)) return { ok: false, error: `invalid thresholds.${key}` };
      next.thresholds[key] = value;
    }
    const { pingDegraded, pingUnhealthy, pingRemove } = next.thresholds;
    if (!(pingDegraded <= pingUnhealthy && pingUnhealthy <= pingRemove)) {
      return { ok: false, error: 'invalid thresholds: pingDegraded <= pingUnhealthy <= pingRemove required' };
    }
  }
  return { ok: true, settings: next };
}
