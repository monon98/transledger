import { describe, it, expect } from 'vitest';
import {
  PROXY_PING_MAX_MS,
  PROXY_PING_MIN_MS,
  PROXY_REFRESH_MAX_MS,
  PROXY_REFRESH_MIN_MS,
  validateProxySettingsPatch,
  type ProxySettingsSnapshot,
} from '../../../src/domain/proxy/proxy-settings.js';

function baseSettings(): ProxySettingsSnapshot {
  return {
    refreshIntervalMs: 120000,
    autoRefresh: false,
    pingIntervalMs: 600000,
    maxProxyRetries: 3,
    thresholds: { pingDegraded: 3, pingUnhealthy: 6, pingRemove: 9, subscriptionFailRemove: 5 },
    maxParallel: 4,
    maxActive: 10,
    pickStrategy: 'latency_rr',
  };
}

describe('代理池设置原子校验与合并', () => {
  it('部分更新合并到完整快照，布尔开关可单独关闭，原对象不变', () => {
    const base = baseSettings();
    const result = validateProxySettingsPatch({
      autoRefresh: true,
      maxProxyRetries: 0,
      pickStrategy: 'fastest',
      thresholds: { pingDegraded: 2, pingUnhealthy: 4, pingRemove: 8 },
    }, base);
    expect(result).toEqual({
      ok: true,
      settings: {
        ...base,
        autoRefresh: true,
        maxProxyRetries: 0,
        pickStrategy: 'fastest',
        thresholds: { pingDegraded: 2, pingUnhealthy: 4, pingRemove: 8, subscriptionFailRemove: 5 },
      },
    });
    expect(base).toEqual(baseSettings());
  });

  it('空对象是合法 no-op，边界值精确通过', () => {
    const base = baseSettings();
    expect(validateProxySettingsPatch({}, base)).toEqual({ ok: true, settings: base });
    expect(validateProxySettingsPatch({
      refreshIntervalMs: PROXY_REFRESH_MIN_MS,
      pingIntervalMs: PROXY_PING_MAX_MS,
      maxParallel: 1,
      maxActive: 1,
    }, base)).toMatchObject({
      ok: true,
      settings: { refreshIntervalMs: 60000, pingIntervalMs: 2147483647, maxParallel: 1, maxActive: 1 },
    });
    expect(validateProxySettingsPatch({ refreshIntervalMs: PROXY_REFRESH_MAX_MS, pingIntervalMs: PROXY_PING_MIN_MS }, base).ok).toBe(true);
  });

  it.each([
    [null, 'invalid proxy settings'],
    [[], 'invalid proxy settings'],
    ['settings', 'invalid proxy settings'],
    [{ refreshIntervalMs: PROXY_REFRESH_MIN_MS - 1 }, 'invalid refreshIntervalMs'],
    [{ refreshIntervalMs: PROXY_REFRESH_MAX_MS + 1 }, 'invalid refreshIntervalMs'],
    [{ refreshIntervalMs: '60000' }, 'invalid refreshIntervalMs'],
    [{ refreshIntervalMs: 60000.5 }, 'invalid refreshIntervalMs'],
    [{ autoRefresh: 'yes' }, 'invalid autoRefresh'],
    [{ pingIntervalMs: PROXY_PING_MIN_MS - 1 }, 'invalid pingIntervalMs'],
    [{ pingIntervalMs: PROXY_PING_MAX_MS + 1 }, 'invalid pingIntervalMs'],
    [{ maxProxyRetries: -1 }, 'invalid maxProxyRetries'],
    [{ maxProxyRetries: 1.5 }, 'invalid maxProxyRetries'],
    [{ maxParallel: 0 }, 'invalid maxParallel'],
    [{ maxActive: 2.5 }, 'invalid maxActive'],
    [{ pickStrategy: 'random' }, 'invalid pickStrategy'],
    [{ thresholds: null }, 'invalid thresholds'],
    [{ thresholds: [] }, 'invalid thresholds'],
    [{ thresholds: { unknown: 1 } }, 'invalid thresholds'],
    [{ thresholds: { pingRemove: 0 } }, 'invalid thresholds.pingRemove'],
    [{ thresholds: { subscriptionFailRemove: 1.2 } }, 'invalid thresholds.subscriptionFailRemove'],
  ])('非法载荷 %j 整体拒绝且不修改基础快照', (input, error) => {
    const base = baseSettings();
    expect(validateProxySettingsPatch(input, base)).toEqual({ ok: false, error });
    expect(base).toEqual(baseSettings());
  });

  it('阈值更新后仍校验降级 ≤ 不健康 ≤ 移除，倒挂时整体拒绝', () => {
    const base = baseSettings();
    expect(validateProxySettingsPatch({ thresholds: { pingDegraded: 7 } }, base)).toEqual({
      ok: false,
      error: 'invalid thresholds: pingDegraded <= pingUnhealthy <= pingRemove required',
    });
    expect(validateProxySettingsPatch({ thresholds: { pingRemove: 2 } }, base)).toEqual({
      ok: false,
      error: 'invalid thresholds: pingDegraded <= pingUnhealthy <= pingRemove required',
    });
    expect(validateProxySettingsPatch({ thresholds: { pingDegraded: 6, pingUnhealthy: 6, pingRemove: 6 } }, base).ok).toBe(true);
    expect(base).toEqual(baseSettings());
  });

  it('多个字段中一个非法时，不返回其他合法字段的部分合并结果', () => {
    const base = baseSettings();
    const result = validateProxySettingsPatch({ maxActive: 20, autoRefresh: true, pickStrategy: 'bogus' }, base);
    expect(result).toEqual({ ok: false, error: 'invalid pickStrategy' });
  });
});
