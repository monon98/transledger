import { describe, it, expect, afterAll, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildServer } from '../../../src/runtime/daemon/server.js';
import { loginToken, authHeaders } from '../../helpers/test-app.js';

const YAML = `proxies:\n  - name: p1\n    type: http\n    server: 1.2.3.4\n    port: 8080\n`;

describe('proxy subscription refresh feedback', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ts-proxy-refresh-'));
  const dbPath = join(dir, 'refresh.db');

  afterAll(() => {
    vi.unstubAllGlobals();
    rmSync(dir, { recursive: true, force: true });
  });

  it('returns failure details when auto-removing and reports failures in refresh-all', async () => {
    const app = await buildServer(dbPath);
    try {
      const token = await loginToken(app);
      const headers = authHeaders(token);
      const url = 'http://sub.example/one.yaml';

      const imported = JSON.parse((await app.inject({ headers, method: 'POST', url: '/proxy/import', payload: { yaml: YAML, subscriptionUrl: url } })).payload);
      expect(imported.imported).toBe(1);

      vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('HTTP 404')));
      for (let i = 1; i <= 5; i++) {
        const res = JSON.parse((await app.inject({ headers, method: 'POST', url: '/proxy/refresh-subscription', payload: { url } })).payload);
        expect(res.error).toBeTruthy();
        expect(res.failCount).toBe(i);
        expect(res.removed).toBe(i === 5);
        if (i === 5) {
          expect(res.error).toContain('已达失败阈值自动移除订阅');
          expect(res.error).toContain('HTTP 404');
          expect(res.removedSubscriptions).toContain(url);
        }
      }
      const state = JSON.parse((await app.inject({ headers, method: 'GET', url: '/proxy' })).payload);
      expect(state.subscriptions).toHaveLength(0);
      expect(state.refreshProgress).toMatchObject({ active: false, currentUrl: null });

      const url2 = 'http://sub.example/two.yaml';
      await app.inject({ headers, method: 'POST', url: '/proxy/import', payload: { yaml: YAML, subscriptionUrl: url2 } });
      const all = JSON.parse((await app.inject({ headers, method: 'POST', url: '/proxy/refresh', payload: {} })).payload);
      expect(all.failures).toEqual([expect.objectContaining({ url: url2, error: 'HTTP 404', removed: false })]);
      expect(all.removedSubscriptions).toEqual([]);
    } finally {
      vi.unstubAllGlobals();
      await app.close();
    }
  }, 30000);
});
