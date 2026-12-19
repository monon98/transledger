import { describe, it, expect, afterAll } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildServer } from '../../../src/runtime/daemon/server.js';
import { loginToken, authHeaders } from '../../helpers/test-app.js';

describe('runtime log retention and refresh endpoints', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ts-log-settings-'));

  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('validates, persists and returns retention days; refresh confirms without reading old lines', async () => {
    const app = await buildServer(join(dir, 'log-settings.db'));
    try {
      const headers = authHeaders(await loginToken(app));
      const initial = await app.inject({ headers, method: 'GET', url: '/settings/logs' });
      expect(initial.statusCode).toBe(200);
      expect(JSON.parse(initial.payload)).toEqual({ retentionDays: 30 });

      for (const retentionDays of [0, -1, 1.5]) {
        const res = await app.inject({ headers, method: 'POST', url: '/settings/logs', payload: { retentionDays } });
        expect(res.statusCode).toBe(400);
        expect(JSON.parse(res.payload)).toEqual({ error: 'retentionDays must be a positive integer' });
      }
      for (const payload of [{ retentionDays: 'invalid' }, { retentionDays: null }, {}]) {
        const res = await app.inject({ headers, method: 'POST', url: '/settings/logs', payload });
        expect(res.statusCode).toBe(400);
      }

      const saved = await app.inject({ headers, method: 'POST', url: '/settings/logs', payload: { retentionDays: 14 } });
      expect(saved.statusCode).toBe(200);
      expect(JSON.parse(saved.payload)).toEqual({ ok: true, retentionDays: 14 });
      const after = await app.inject({ headers, method: 'GET', url: '/settings/logs' });
      expect(JSON.parse(after.payload)).toEqual({ retentionDays: 14 });

      const before = Date.now();
      const refreshed = await app.inject({ headers, method: 'POST', url: '/logs/refresh' });
      expect(refreshed.statusCode).toBe(200);
      const refreshBody = JSON.parse(refreshed.payload);
      expect(refreshBody.ok).toBe(true);
      expect(refreshBody.refreshedAt).toBeGreaterThanOrEqual(before);
      expect(refreshBody.refreshedAt).toBeLessThanOrEqual(Date.now());
    } finally {
      await app.close();
    }
  }, 20000);
});
