import { describe, it, expect } from 'vitest';
import { createProxyPool } from '../../../src/application/proxy/proxy-pool.js';

describe('proxy pool (WP2.7)', () => {
  it('imports from clash yaml', () => {
    const yaml = `proxies:\n  - name: p1\n    type: http\n    server: 1.2.3.4\n    port: 8080\n  - name: p2\n    type: socks5\n    server: 5.6.7.8\n    port: 1080\n`;
    const pool = createProxyPool(true);
    const n = pool.importFromClashYaml(yaml);
    expect(n).toBe(2);
    expect(pool.endpoints.length).toBe(2);
    expect(pool.endpoints[0].protocol).toBe('http');
    expect(pool.endpoints[1].protocol).toBe('socks5');
  });
  it('pick rotates', () => {
    const yaml = `proxies:\n  - name: p1\n    type: http\n    server: 1.2.3.4\n    port: 8080\n  - name: p2\n    type: http\n    server: 5.6.7.8\n    port: 8080\n`;
    const pool = createProxyPool(true);
    pool.importFromClashYaml(yaml);
    const a = pool.pick();
    const b = pool.pick();
    expect(a?.id).not.toBe(b?.id);
  });
  it('disabled pool returns undefined', () => {
    const pool = createProxyPool(false);
    expect(pool.pick()).toBeUndefined();
  });
});
