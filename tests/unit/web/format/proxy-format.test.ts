import { describe, it, expect } from 'vitest';
import {
  errorMessage,
  filterProxyEndpoints,
  paginateProxyItems,
  proxyEndpointState,
  proxyLatencyText,
  proxyProtocolText,
  proxyStrategyLabel,
  proxySubscriptionStatus,
  proxyTimeText,
  validateProxyManualEndpoint,
  validateProxySettingsDraft,
  type ProxySettingsDraft,
} from '../../../../web/src/format/proxy-format.js';

function validDraft(overrides: Partial<ProxySettingsDraft> = {}): ProxySettingsDraft {
  return {
    refreshIntervalMin: '60',
    autoRefresh: true,
    pingIntervalMs: '600000',
    maxProxyRetries: '3',
    maxActive: '5',
    pickStrategy: 'latency_rr',
    thresholds: {
      pingDegraded: '3',
      pingUnhealthy: '6',
      pingRemove: '9',
      subscriptionFailRemove: '5',
    },
    ...overrides,
  };
}

describe('代理端点展示', () => {
  it('按休眠、健康、降级、失效顺序判定状态', () => {
    expect(proxyEndpointState({ probeAfter: 1, healthy: true, priority: 100 })).toEqual({ state: 'dormant', label: '休眠探测' });
    expect(proxyEndpointState({ dormantSince: 1 })).toEqual({ state: 'dormant', label: '休眠探测' });
    expect(proxyEndpointState({ healthy: true, priority: 60, probeAfter: 0 })).toEqual({ state: 'healthy', label: '健康' });
    expect(proxyEndpointState({ healthy: true, priority: 59 })).toEqual({ state: 'degraded', label: '降级' });
    expect(proxyEndpointState({ healthy: false, priority: 1 })).toEqual({ state: 'degraded', label: '降级' });
    expect(proxyEndpointState({ healthy: false, priority: 0 })).toEqual({ state: 'failed', label: '失效' });
  });

  it('协议和凭据用可读中文展示，未知协议有兜底', () => {
    expect(proxyProtocolText({ protocol: 'socks5', hasCredentials: true })).toBe('SOCKS5 · 已配置凭据');
    expect(proxyProtocolText({ protocol: 'http', hasCredentials: false })).toBe('HTTP · 未配置凭据');
    expect(proxyProtocolText({})).toBe('未知协议 · 未配置凭据');
  });

  it('延迟缺失或非法显示未测，数值四舍五入到毫秒', () => {
    for (const value of [undefined, null, '', -1, 'abc', Number.POSITIVE_INFINITY]) expect(proxyLatencyText(value)).toBe('未测');
    expect(proxyLatencyText(0)).toBe('0 ms');
    expect(proxyLatencyText(123.6)).toBe('124 ms');
    expect(proxyLatencyText('45')).toBe('45 ms');
  });

  it('订阅状态、策略和刷新时间覆盖正常值与旧值', () => {
    expect(proxySubscriptionStatus('active')).toBe('正常');
    expect(proxySubscriptionStatus('failing')).toBe('刷新异常');
    expect(proxySubscriptionStatus('removed')).toBe('已移除');
    expect(proxySubscriptionStatus('unknown')).toBe('状态未知');
    expect(proxyStrategyLabel('latency_rr')).toBe('延迟优先轮取');
    expect(proxyStrategyLabel('round_robin')).toBe('纯轮询');
    expect(proxyStrategyLabel('fastest')).toBe('固定最快');
    expect(proxyStrategyLabel('')).toBe('未知策略');
    expect(proxyTimeText(null)).toBe('未刷新');
    expect(proxyTimeText(-1)).toBe('未刷新');
    expect(proxyTimeText('bad')).toBe('未刷新');
    expect(proxyTimeText(new Date(2026, 0, 2, 3, 4, 5).getTime())).toMatch(/^2026-01-02 03:04:05$/);
  });

  it('错误文本提取消息并安全兜底', () => {
    expect(errorMessage(new Error('boom'))).toBe('boom');
    expect(errorMessage('plain')).toBe('plain');
    expect(errorMessage('')).toBe('未知错误');
    expect(errorMessage(null)).toBe('未知错误');
  });
});

describe('代理设置草稿校验', () => {
  it('合法草稿转换为统一设置载荷', () => {
    const result = validateProxySettingsDraft(validDraft({ refreshIntervalMin: ' 2 ', autoRefresh: false }));
    expect(result).toEqual({
      ok: true,
      value: {
        refreshIntervalMs: 120000,
        autoRefresh: false,
        pingIntervalMs: 600000,
        maxProxyRetries: 3,
        maxActive: 5,
        pickStrategy: 'latency_rr',
        thresholds: { pingDegraded: 3, pingUnhealthy: 6, pingRemove: 9, subscriptionFailRemove: 5 },
      },
    });
  });

  it('边界值合法：零重试、最小/最大刷新和探测间隔、相等阈值', () => {
    const result = validateProxySettingsDraft(validDraft({
      refreshIntervalMin: '1440',
      pingIntervalMs: '2147483647',
      maxProxyRetries: '0',
      thresholds: { pingDegraded: '1', pingUnhealthy: '1', pingRemove: '1', subscriptionFailRemove: '1' },
    }));
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.refreshIntervalMs).toBe(86400000);
      expect(result.value.pingIntervalMs).toBe(2147483647);
      expect(result.value.maxProxyRetries).toBe(0);
    }
  });

  it('拒绝非数字、小数、负数、越界与不安全整数并一次列出全部错误', () => {
    const result = validateProxySettingsDraft(validDraft({
      refreshIntervalMin: '1.5',
      pingIntervalMs: '9999',
      maxProxyRetries: '-1',
      maxActive: '0',
      pickStrategy: 'bogus',
      thresholds: { pingDegraded: '0', pingUnhealthy: 'x', pingRemove: '', subscriptionFailRemove: '9007199254740992' },
    }));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors).toHaveLength(9);
    expect(result.errors.join('\n')).toContain('自动刷新间隔');
    expect(result.errors.join('\n')).toContain('代理轮换策略无效');
  });

  it('健康阈值必须满足降级 ≤ 不健康 ≤ 移除', () => {
    const result = validateProxySettingsDraft(validDraft({
      thresholds: { pingDegraded: '6', pingUnhealthy: '3', pingRemove: '9', subscriptionFailRemove: '5' },
    }));
    expect(result).toEqual({ ok: false, errors: ['健康阈值须满足：降级 ≤ 不健康 ≤ 移除'] });
  });
});

describe('代理池筛选与分页', () => {
  const endpoints: Record<string, unknown>[] = [
    { id: 'hk-1', host: 'edge.example.com', port: 443, upstreamSubscription: 'sub-a', active: true, healthy: true, priority: 80 },
    { id: 'jp-2', host: 'jp.example.com', port: 8443, upstreamSubscription: 'sub-b', active: true, healthy: false, priority: 10 },
    { id: 'us-3', host: 'sleep.example.com', port: 1080, upstreamSubscription: null, active: false, probeAfter: 123 },
    { id: 'dead-4', host: 'dead.example.com', port: 80, upstreamSubscription: 'sub-c', active: false, healthy: false, priority: 0 },
  ];

  it('按端点状态和启用状态筛选', () => {
    expect(filterProxyEndpoints(endpoints, '', 'all').map((e) => e.id)).toEqual(['hk-1', 'jp-2', 'us-3', 'dead-4']);
    expect(filterProxyEndpoints(endpoints, '', 'healthy').map((e) => e.id)).toEqual(['hk-1']);
    expect(filterProxyEndpoints(endpoints, '', 'degraded').map((e) => e.id)).toEqual(['jp-2']);
    expect(filterProxyEndpoints(endpoints, '', 'dormant').map((e) => e.id)).toEqual(['us-3']);
    expect(filterProxyEndpoints(endpoints, '', 'failed').map((e) => e.id)).toEqual(['dead-4']);
    expect(filterProxyEndpoints(endpoints, '', 'active').map((e) => e.id)).toEqual(['hk-1', 'jp-2']);
    expect(filterProxyEndpoints(endpoints, '', 'other')).toEqual([]);
  });

  it('关键词不区分大小写、可跨字段组合并忽略空白', () => {
    expect(filterProxyEndpoints(endpoints, '  EDGE  443 ', 'all').map((e) => e.id)).toEqual(['hk-1']);
    expect(filterProxyEndpoints(endpoints, 'sub-c dead', 'failed').map((e) => e.id)).toEqual(['dead-4']);
    expect(filterProxyEndpoints(endpoints, 'sub-a', 'failed')).toEqual([]);
  });

  it('分页夹紧非法或越界页码，空列表至少一页', () => {
    expect(paginateProxyItems(endpoints, 1, 2)).toMatchObject({ page: 1, pages: 2, total: 4 });
    expect(paginateProxyItems(endpoints, 99, 2).items.map((e) => e.id)).toEqual(['us-3', 'dead-4']);
    expect(paginateProxyItems(endpoints, 0, 3)).toMatchObject({ page: 1, total: 4 });
    expect(paginateProxyItems(endpoints, Number.NaN, 6)).toMatchObject({ page: 1, pages: 1 });
    expect(paginateProxyItems(endpoints, 2, 0)).toMatchObject({ page: 1, pages: 1, total: 4 });
    expect(paginateProxyItems([], 5)).toEqual({ page: 1, pages: 1, total: 0, items: [] });
  });
});

describe('手动添加代理端点草稿校验', () => {
  const manualDraft = (overrides: Record<string, string> = {}) => ({
    host: ' proxy.example.com ',
    port: '7890',
    protocol: 'http',
    username: '',
    password: '',
    ...overrides,
  });

  it('规范化主机并转换端口，仅携带已填写的可选凭据', () => {
    expect(validateProxyManualEndpoint(manualDraft())).toEqual({
      ok: true,
      value: { host: 'proxy.example.com', port: 7890, protocol: 'http' },
    });
    expect(validateProxyManualEndpoint(manualDraft({ protocol: 'socks5', username: 'alice', password: 'secret' }))).toEqual({
      ok: true,
      value: { host: 'proxy.example.com', port: 7890, protocol: 'socks5', username: 'alice', password: 'secret' },
    });
    expect(validateProxyManualEndpoint(manualDraft({ host: ' [::1] ', port: ' 1080 ', username: 'alice' }))).toEqual({
      ok: true,
      value: { host: '[::1]', port: 1080, protocol: 'http', username: 'alice' },
    });
  });

  it('拒绝空主机、含协议/端口/路径的主机及非法域名格式', () => {
    for (const host of ['', '   ', 'http://127.0.0.1', '127.0.0.1:7890', 'proxy.example.com/path', 'bad_host', 'a..b', '-proxy.example.com', '[127.0.0.1]', '[::1', '主机.example.com']) {
      const result = validateProxyManualEndpoint(manualDraft({ host }));
      expect(result.ok, host).toBe(false);
      if (!result.ok) expect(result.error).toContain('代理主机');
    }
  });

  it('拒绝非整数、越界端口与未知协议', () => {
    for (const port of ['', '  ', 'abc', '80.5', '-1', '0', '65536', '1e3']) {
      const result = validateProxyManualEndpoint(manualDraft({ port }));
      expect(result.ok, port).toBe(false);
      if (!result.ok) expect(result.error).toContain('1–65535');
    }
    const badProtocol = validateProxyManualEndpoint(manualDraft({ protocol: 'https' }));
    expect(badProtocol).toEqual({ ok: false, error: '代理协议仅支持 http 或 socks5' });
  });

  it('密码不能脱离用户名，只有用户名或两者都有才允许', () => {
    const passwordOnly = validateProxyManualEndpoint(manualDraft({ password: 'secret' }));
    expect(passwordOnly).toEqual({ ok: false, error: '填写密码前请先填写用户名（代理认证仅支持用户名，或用户名和密码）' });
    expect(validateProxyManualEndpoint(manualDraft({ username: 'alice', password: 'secret' })).ok).toBe(true);
    expect(validateProxyManualEndpoint(manualDraft({ username: 'alice', password: '' })).ok).toBe(true);
  });
});
