import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createProxyPool } from '../../../src/application/proxy/proxy-pool.js';

const YAML = `proxies:\n  - name: p1\n    type: http\n    server: 1.2.3.4\n    port: 8080\n  - name: p2\n    type: socks5\n    server: 5.6.7.8\n    port: 1080\n`;
const YAML2 = `proxies:\n  - name: p3\n    type: http\n    server: 9.9.9.9\n    port: 9090\n`;

describe('proxy pool (WP2.7)', () => {
  it('imports from clash yaml', () => {
    const pool = createProxyPool(true);
    const n = pool.importFromClashYaml(YAML);
    expect(n).toBe(2);
    expect(pool.endpoints.length).toBe(2);
    expect(pool.endpoints[0].protocol).toBe('http');
    expect(pool.endpoints[1].protocol).toBe('socks5');
  });

  it('coerces numeric credentials and mixed-case type in clash yaml', () => {
    const pool = createProxyPool(true);
    const yaml = `proxies:
  - name: numeric-creds
    type: Socks5
    server: 1.2.3.4
    port: "1080"
    username: 111
    password: 222
`;
    expect(pool.importFromClashYaml(yaml)).toBe(1);
    const ep = pool.endpoints[0]!;
    expect(ep.protocol).toBe('socks5');
    expect(ep.username).toBe('111');
    expect(ep.password).toBe('222');
  });

  it('imports base64 encoded http/socks5 node uri lists', () => {
    const pool = createProxyPool(true);
    const list = [
      'http://user:pass@1.2.3.4:8080#node-1',
      'socks5://5.6.7.8:1080#node-2',
      'vmess://abc@9.9.9.9:443#ignored',
      'ss://abc@10.0.0.1:443#ignored',
    ].join('\n');
    const encoded = Buffer.from(list, 'utf8').toString('base64');
    expect(pool.importFromClashYaml(encoded, 'http://sub')).toBe(2);
    const http = pool.endpoints.find((e) => e.id === 'node-1')!;
    expect(http).toMatchObject({ host: '1.2.3.4', port: 8080, protocol: 'http', username: 'user', password: 'pass' });
    const socks = pool.endpoints.find((e) => e.id === 'node-2')!;
    expect(socks).toMatchObject({ host: '5.6.7.8', port: 1080, protocol: 'socks5' });
  });

  it('reports unsupported-only subscriptions with protocol breakdown', () => {
    const pool = createProxyPool(true);
    const encoded = Buffer.from('ss://abc@10.0.0.1:443#n1\nss://def@10.0.0.2:443#n2\n', 'utf8').toString('base64');
    expect(() => pool.importFromClashYaml(encoded)).toThrow(/仅支持 http\/socks5.*ss×2/);
    const yaml = `proxies:
  - { name: n1, type: vmess, server: 1.1.1.1, port: 443 }
  - { name: n2, type: vless, server: 2.2.2.2, port: 443 }
`;
    expect(() => pool.importFromClashYaml(yaml)).toThrow(/vmess×1.*vless×1/);
  });

  it('imports supported proxies while skipping unsupported clash protocols', () => {
    const pool = createProxyPool(true);
    const mixed = `proxies:
  - name: ok-http
    type: http
    server: 1.2.3.4
    port: 8080
  - name: ok-socks
    type: socks5
    server: 5.6.7.8
    port: 1080
  - name: vmess-node
    type: vmess
    server: 9.9.9.9
    port: 443
  - name: hy2-node
    type: hysteria2
    server: 8.8.8.8
    port: 443
`;
    expect(pool.importFromClashYaml(mixed)).toBe(2);
    expect(pool.endpoints.map(e => e.protocol).sort()).toEqual(['http', 'socks5']);
  });

  it('pick rotates', () => {
    const pool = createProxyPool(true);
    pool.importFromClashYaml(YAML);
    const a = pool.pick();
    const b = pool.pick();
    expect(a?.id).not.toBe(b?.id);
  });

  it('disabled pool returns undefined', () => {
    const pool = createProxyPool(false);
    expect(pool.pick()).toBeUndefined();
  });

  it('dedup preserves state on re-import', () => {
    const pool = createProxyPool(true);
    pool.importFromClashYaml(YAML, 'http://sub');
    const ep = pool.endpoints[0]!;
    ep.healthy = false;
    ep.latency = 123;
    ep.priority = 40;
    ep.pingFailCount = 2;
    const added = pool.importFromClashYaml(YAML, 'http://sub');
    expect(added).toBe(0);
    const ep2 = pool.endpoints.find(e => e.id === ep.id)!;
    expect(ep2.healthy).toBe(false);
    expect(ep2.latency).toBe(123);
    expect(ep2.priority).toBe(40);
    expect(ep2.pingFailCount).toBe(2);
  });

  it('subscription add is idempotent', () => {
    const pool = createProxyPool(true);
    pool.addSubscription('http://sub');
    pool.addSubscription('http://sub');
    expect(pool.subscriptions.length).toBe(1);
    expect(pool.subscriptions[0].status).toBe('active');
  });

  it('removeSubscription nulls upstream and removes sub', () => {
    const pool = createProxyPool(true);
    pool.importFromClashYaml(YAML, 'http://sub');
    pool.addSubscription('http://sub');
    const affected = pool.endpoints.filter(e => e.upstreamSubscription === 'http://sub').length;
    pool.removeSubscription('http://sub');
    expect(pool.subscriptions.find(s => s.url === 'http://sub')).toBeUndefined();
    expect(pool.endpoints.every(e => e.upstreamSubscription === null)).toBe(true);
    expect(affected).toBe(2);
  });

  it('subscription count derived from endpoints', () => {
    const pool = createProxyPool(true);
    pool.importFromClashYaml(YAML, 'http://sub');
    pool.addSubscription('http://sub');
    const count = pool.endpoints.filter(e => e.upstreamSubscription === 'http://sub').length;
    expect(count).toBe(2);
  });

  it('refreshSubscription tags endpoints with subscription id (endpoint count stays correct)', async () => {
    const pool = createProxyPool(true);
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, text: async () => YAML })));
    try {
      const n = await pool.refreshSubscription('http://sub.example/feed');
      expect(n).toBe(2);
    } finally {
      vi.unstubAllGlobals();
    }
    const sub = pool.subscriptions.find(s => s.url === 'http://sub.example/feed')!;
    expect(sub).toBeTruthy();
    // 端点打标必须是订阅 UUID（路由层按此计数），不能是 URL——否则端点数恒为 0
    expect(pool.endpoints.filter(e => e.upstreamSubscription === sub.id).length).toBe(2);
  });

  it('sortEndpoints orders by healthy desc, priority desc, latency asc', () => {
    const pool = createProxyPool(true);
    pool.importFromClashYaml(YAML);
    const e0 = pool.endpoints[0]!;
    const e1 = pool.endpoints[1]!;
    e0.healthy = false;
    e0.priority = 10;
    e0.latency = 5;
    e1.healthy = true;
    e1.priority = 100;
    e1.latency = 100;
    pool.sortEndpoints();
    expect(pool.endpoints[0].id).toBe(e1.id);
    expect(pool.endpoints[1].id).toBe(e0.id);
  });

  it('ping success resets stats', async () => {
    const pool = createProxyPool(true);
    pool.importFromClashYaml(YAML);
    const ep = pool.endpoints[0]!;
    ep.active = true;
    ep.pingFailCount = 5;
    ep.priority = 0;
    ep.healthy = false;
    ep.latency = -1;
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true } as any));
    await pool.healthCheck();
    vi.unstubAllGlobals();
    expect(ep.pingFailCount).toBe(0);
    expect(ep.priority).toBe(100);
    expect(ep.healthy).toBe(true);
  });

  it('ping failure degrades priority and active', async () => {
    const pool = createProxyPool(true, 3, 10, { thresholds: { pingDegraded: 1, pingUnhealthy: 2, pingRemove: 5, subscriptionFailRemove: 3 } });
    pool.importFromClashYaml(YAML);
    const ep = pool.endpoints[0]!;
    ep.active = true;
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('fail')));
    await pool.healthCheck();
    vi.unstubAllGlobals();
    expect(ep.pingFailCount).toBeGreaterThanOrEqual(1);
    expect(ep.priority).toBeLessThan(100);
  });

  it('marks endpoint dormant after repeated ping failures instead of removing it', async () => {
    const pool = createProxyPool(true, 3, 1, { thresholds: { pingDegraded: 1, pingUnhealthy: 2, pingRemove: 3, subscriptionFailRemove: 3 } });
    pool.importFromClashYaml(YAML);
    const ep = pool.endpoints[0]!;
    ep.active = true;
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('fail')));
    for (let i = 0; i < 6; i++) await pool.healthCheck();
    vi.unstubAllGlobals();
    const dormant = pool.endpoints.find(e => e.id === ep.id);
    expect(dormant).toBeDefined();
    expect(dormant!.active).toBe(false);
    expect(dormant!.healthy).toBe(false);
    expect(dormant!.probeAttempts).toBeGreaterThanOrEqual(1);
    expect(dormant!.probeAfter).toBeGreaterThan(Date.now());
    expect(pool.removedEndpoints).not.toContain(ep.id);
  });

  it('restores a dormant endpoint when its recovery probe succeeds', async () => {
    const pool = createProxyPool(true, 3, 1, { thresholds: { pingDegraded: 1, pingUnhealthy: 2, pingRemove: 3, subscriptionFailRemove: 3 } });
    pool.importFromClashYaml(YAML);
    const ep = pool.endpoints[0]!;
    ep.active = false;
    ep.healthy = false;
    ep.pingFailCount = 9;
    ep.dormantSince = Date.now() - 1000;
    ep.probeAfter = Date.now() - 1;
    ep.probeAttempts = 1;
    for (const other of pool.endpoints) if (other !== ep) other.active = false;
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true } as any));
    await pool.healthCheck();
    vi.unstubAllGlobals();
    expect(ep.healthy).toBe(true);
    expect(ep.pingFailCount).toBe(0);
    expect(ep.probeAfter).toBeUndefined();
    expect(ep.probeAttempts).toBe(0);
    expect(ep.active).toBe(true);
  });

  it('refreshSubscription success resets failCount', async () => {
    const pool = createProxyPool(true);
    const url = 'http://example.com/sub.yaml';
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, text: async () => YAML } as any));
    pool.addSubscription(url);
    // make a failing sub first
    const sub = pool.subscriptions[0]!;
    sub.failCount = 2;
    sub.lastError = 'boom';
    sub.status = 'failing';
    const n = await pool.refreshSubscription(url);
    vi.unstubAllGlobals();
    expect(n).toBe(2);
    expect(sub.failCount).toBe(0);
    expect(sub.lastError).toBeNull();
    expect(sub.status).toBe('active');
    expect(pool.subscriptionRefreshResult(url)).toBeUndefined();
  });

  it('refreshSubscription failure increments and auto-removes at threshold', async () => {
    const pool = createProxyPool(true, 3, 10, { thresholds: { pingDegraded: 3, pingUnhealthy: 5, pingRemove: 7, subscriptionFailRemove: 2 } });
    const url = 'http://example.com/sub.yaml';
    pool.addSubscription(url);
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('HTTP 404')));
    await pool.refreshSubscription(url);
    await pool.refreshSubscription(url);
    vi.unstubAllGlobals();
    expect(pool.subscriptions.find(s => s.url === url)).toBeUndefined();
    expect(pool.removedSubscriptions).toContain(url);
    expect(pool.subscriptionRefreshResult(url)).toMatchObject({ url, error: 'HTTP 404', failCount: 2, removed: true });
  });

  it('refreshAll exposes progress while running and clears it on finish', async () => {
    const pool = createProxyPool(true);
    const url = 'http://example.com/sub.yaml';
    pool.addSubscription(url);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    vi.stubGlobal('fetch', vi.fn(async (input: unknown) => {
      if (String(input).endsWith('.yaml')) {
        await gate;
        return { ok: true, text: async () => YAML };
      }
      return { ok: true };
    }));
    const running = pool.refreshAll();
    expect(pool.refreshProgress).toMatchObject({ active: true, total: 1, completed: 0, currentUrl: url, finishedAt: null });
    release();
    await running;
    vi.unstubAllGlobals();
    expect(pool.refreshProgress).toMatchObject({ active: false, total: 1, completed: 1, currentUrl: null });
    expect(pool.refreshProgress.finishedAt).toBeGreaterThan(0);
  });

  it('refreshAll dedups and preserves state', async () => {
    const pool = createProxyPool(true);
    const url = 'http://example.com/sub.yaml';
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, text: async () => YAML } as any));
    pool.addSubscription(url);
    await pool.refreshSubscription(url);
    // mark state
    const ep = pool.endpoints[0]!;
    ep.priority = 77;
    // re-refresh should preserve
    await pool.refreshSubscription(url);
    vi.unstubAllGlobals();
    const ep2 = pool.endpoints.find(e => e.id === ep.id)!;
    expect(ep2.priority).toBe(77);
  });

  it('importFromUrl adds subscription', async () => {
    const pool = createProxyPool(true);
    const url = 'http://example.com/sub.yaml';
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, text: async () => YAML } as any));
    const n = await pool.importFromUrl(url);
    vi.unstubAllGlobals();
    expect(n).toBe(2);
    expect(pool.subscriptionUrls).toContain(url);
  });

  it('adds a manual endpoint as inactive with safe defaults and normalized identity', () => {
    const pool = createProxyPool(true);
    const result = pool.addManualEndpoint({ host: ' Proxy.Example.COM ', port: 7890, protocol: 'http' });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.endpoint).toMatchObject({
      id: 'manual-http-proxy.example.com-7890',
      host: 'proxy.example.com',
      port: 7890,
      protocol: 'http',
      healthy: true,
      latency: -1,
      active: false,
      priority: 100,
      upstreamSubscription: null,
    });
    expect(result.endpoint.username).toBeUndefined();
    expect(result.endpoint.password).toBeUndefined();
    expect(pool.endpoints).toContain(result.endpoint);
  });

  it('adds SOCKS5 manual endpoints with optional credentials and suffix ids on collision', () => {
    const pool = createProxyPool(true);
    const imported = `proxies:
  - name: manual-http-1.2.3.4-8080
    type: http
    server: 9.9.9.9
    port: 9090
`;
    pool.importFromClashYaml(imported);
    const first = pool.addManualEndpoint({ host: '1.2.3.4', port: 8080, protocol: 'http' });
    expect(first.ok).toBe(true);
    if (first.ok) expect(first.endpoint.id).toBe('manual-http-1.2.3.4-8080-2');
    const socks = pool.addManualEndpoint({ host: '[::1]', port: 1080, protocol: 'socks5', username: 'alice', password: 'secret' });
    expect(socks.ok).toBe(true);
    if (socks.ok) expect(socks.endpoint).toMatchObject({ protocol: 'socks5', username: 'alice', password: 'secret' });
  });

  it('rejects invalid hosts, ports, protocols and credential shapes', () => {
    const pool = createProxyPool(true);
    const add = (input: Parameters<typeof pool.addManualEndpoint>[0]) => pool.addManualEndpoint(input);
    for (const host of ['', 'http://127.0.0.1', '127.0.0.1:7890', 'proxy.example.com/path', 'bad_host', 'a..b', '-proxy.example.com', '[127.0.0.1]', '[::1', '主机.example.com']) {
      expect(add({ host, port: 7890, protocol: 'http' }).ok, host).toBe(false);
    }
    for (const port of [0, 65536, 8080.5, '8080', Number.NaN]) {
      expect(add({ host: '127.0.0.1', port, protocol: 'http' }).ok, String(port)).toBe(false);
    }
    expect(add({ host: '127.0.0.1', port: 7890, protocol: 'https' }).ok).toBe(false);
    expect(add({ host: '127.0.0.1', port: 7890, protocol: 'http', username: 123 }).ok).toBe(false);
    expect(add({ host: '127.0.0.1', port: 7890, protocol: 'http', password: 123 }).ok).toBe(false);
    expect(add({ host: '127.0.0.1', port: 7890, protocol: 'http', password: 'secret' })).toEqual({
      ok: false,
      error: '填写密码前请先填写用户名（代理认证仅支持用户名，或用户名和密码）',
    });
    expect(pool.endpoints).toHaveLength(0);
  });

  it('rejects duplicate manual endpoints regardless of host case', () => {
    const pool = createProxyPool(true);
    expect(pool.addManualEndpoint({ host: 'proxy.example.com', port: 7890, protocol: 'http' }).ok).toBe(true);
    const duplicate = pool.addManualEndpoint({ host: 'PROXY.EXAMPLE.COM', port: 7890, protocol: 'http' });
    expect(duplicate).toEqual({ ok: false, error: '已存在相同协议、主机和端口的代理端点：manual-http-proxy.example.com-7890' });
    expect(pool.addManualEndpoint({ host: 'proxy.example.com', port: 7891, protocol: 'http' }).ok).toBe(true);
    expect(pool.addManualEndpoint({ host: 'proxy.example.com', port: 7890, protocol: 'socks5' }).ok).toBe(true);
    expect(pool.endpoints).toHaveLength(3);
  });
});
