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

  it('imports base64 uri subscriptions and persists import-url errors', async () => {
    const app = await buildServer(join(dir, 'import-url.db'));
    try {
      const token = await loginToken(app);
      const headers = authHeaders(token);
      const list = 'http://user:pass@1.2.3.4:8080#node-1\nsocks5://5.6.7.8:1080#node-2\n';
      vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, text: async () => Buffer.from(list, 'utf8').toString('base64') })));
      const ok = JSON.parse((await app.inject({
        headers, method: 'POST', url: '/proxy/import-url', payload: { url: 'https://sub.example/base64.txt' },
      })).payload);
      expect(ok.imported).toBe(2);

      const badUrl = 'https://sub.example/unsupported.txt';
      const badBody = Buffer.from('ss://abc@10.0.0.1:443#dead\n', 'utf8').toString('base64');
      vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, text: async () => badBody })));
      const bad = JSON.parse((await app.inject({
        headers, method: 'POST', url: '/proxy/import-url', payload: { url: badUrl },
      })).payload);
      expect(bad.error).toContain('仅支持 http/socks5');
      const state = JSON.parse((await app.inject({ headers, method: 'GET', url: '/proxy' })).payload);
      const failedSub = state.subscriptions.find((s: { url: string }) => s.url === badUrl);
      expect(failedSub).toMatchObject({ failCount: 1, status: 'failing' });
      expect(failedSub.lastError).toContain('仅支持 http/socks5');
    } finally {
      vi.unstubAllGlobals();
      await app.close();
    }
  }, 30000);
});
