import { describe, it, expect, afterAll, vi } from 'vitest';
import { mkdtempSync, rmSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildServer } from '../../../src/runtime/daemon/server.js';
import { loginToken, authHeaders } from '../../helpers/test-app.js';
import { childLogger, getLogLevel, setLogLevel } from '../../../src/infrastructure/logging/logger.js';
import { env } from '../../../src/config/env.js';

describe('runtime log-level settings', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ts-log-level-'));

  afterAll(() => {
    setLogLevel('info');
    rmSync(dir, { recursive: true, force: true });
  });

  it('GET returns current level; POST persists, applies immediately, rejects invalid levels', async () => {
    const app = await buildServer(join(dir, 'log-level.db'));
    try {
      const token = await loginToken(app);
      const headers = authHeaders(token);

      const before = JSON.parse((await app.inject({ headers, method: 'GET', url: '/settings/log-level' })).payload);
      // setup.ts 钉死 LOG_LEVEL=info，新库未保存过设置
      expect(before.level).toBe('info');
      expect(before.saved).toBeNull();
      expect(before.levels).toContain('debug');

      const set = JSON.parse((await app.inject({ headers, method: 'POST', url: '/settings/log-level', payload: { level: 'debug' } })).payload);
      expect(set).toEqual({ ok: true, level: 'debug' });
      expect(getLogLevel()).toBe('debug');

      const after = JSON.parse((await app.inject({ headers, method: 'GET', url: '/settings/log-level' })).payload);
      expect(after.level).toBe('debug');
      expect(after.saved).toBe('debug');

      // 子 logger 在运行时升档后应真正写出 debug 行（FanoutStream 修复的回归点）
      const probe = childLogger('loglevel-test');
      probe.debug('loglevel-probe-debug-line');
      const logPath = env.LOG_PATH;
      await vi.waitFor(() => {
        const text = existsSync(logPath) ? readFileSync(logPath, 'utf8') : '';
        expect(text).toContain('loglevel-probe-debug-line');
      }, { timeout: 5000, interval: 50 });

      const bad = JSON.parse((await app.inject({ headers, method: 'POST', url: '/settings/log-level', payload: { level: 'bogus' } })).payload);
      expect(bad.error).toBeTruthy();
      expect(getLogLevel()).toBe('debug');

      const back = JSON.parse((await app.inject({ headers, method: 'POST', url: '/settings/log-level', payload: { level: 'info' } })).payload);
      expect(back).toEqual({ ok: true, level: 'info' });
      expect(getLogLevel()).toBe('info');
    } finally {
      await app.close();
    }
  }, 20000);
});
