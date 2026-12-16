import { describe, it, expect, afterAll } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildServer } from '../../../src/runtime/daemon/server.js';
import { loginToken, authHeaders } from '../../helpers/test-app.js';

describe('proxy pick-strategy settings', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ts-proxy-settings-'));
  const dbPath = join(dir, 'settings.db');

  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('GET defaults latency_rr; POST persists+applies, rejects invalid, survives restart', async () => {
    const app = await buildServer(dbPath);
    try {
      const token = await loginToken(app);
      const headers = authHeaders(token);

      const before = JSON.parse((await app.inject({ headers, method: 'GET', url: '/proxy/settings' })).payload);
      expect(before.pickStrategy).toBe('latency_rr');

      const set = JSON.parse((await app.inject({ headers, method: 'POST', url: '/proxy/settings', payload: { pickStrategy: 'fastest' } })).payload);
      expect(set.ok).toBe(true);

      const after = JSON.parse((await app.inject({ headers, method: 'GET', url: '/proxy/settings' })).payload);
      expect(after.pickStrategy).toBe('fastest');

      // 语义：POST 只保存 pending（日志 "pending apply at next run"），运行中池不立即切换
      const proxyState = JSON.parse((await app.inject({ headers, method: 'GET', url: '/proxy' })).payload);
      expect(proxyState.pickStrategy).toBe('latency_rr');

      const bad = JSON.parse((await app.inject({ headers, method: 'POST', url: '/proxy/settings', payload: { pickStrategy: 'bogus' } })).payload);
      expect(bad.error).toBe('invalid pickStrategy');

      const still = JSON.parse((await app.inject({ headers, method: 'GET', url: '/proxy/settings' })).payload);
      expect(still.pickStrategy).toBe('fastest');

      const rr = JSON.parse((await app.inject({ headers, method: 'POST', url: '/proxy/settings', payload: { pickStrategy: 'round_robin' } })).payload);
      expect(rr.ok).toBe(true);
    } finally {
      await app.close();
    }

    const app2 = await buildServer(dbPath);
    try {
      const token = await loginToken(app2);
      const headers = authHeaders(token);
      const reloaded = JSON.parse((await app2.inject({ headers, method: 'GET', url: '/proxy/settings' })).payload);
      expect(reloaded.pickStrategy).toBe('round_robin');
      // 启动加载已保存设置，池实际策略随之切换
      const state2 = JSON.parse((await app2.inject({ headers, method: 'GET', url: '/proxy' })).payload);
      expect(state2.pickStrategy).toBe('round_robin');
    } finally {
      await app2.close();
    }
  }, 30000);
});
