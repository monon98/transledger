import { describe, it, expect, afterAll } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildServer } from '../../../src/runtime/daemon/server.js';
import { loginToken, authHeaders } from '../../helpers/test-app.js';

describe('proxy settings atomic validation', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ts-proxy-settings-validation-'));
  const dbPath = join(dir, 'settings.db');

  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('valid snapshot merges and persists; every invalid update leaves pending settings unchanged', async () => {
    const app = await buildServer(dbPath);
    try {
      const token = await loginToken(app);
      const headers = authHeaders(token);
      const getSettings = async () => JSON.parse((await app.inject({ headers, method: 'GET', url: '/proxy/settings' })).payload);
      const postSettings = async (payload: Record<string, unknown>) => app.inject({ headers, method: 'POST', url: '/proxy/settings', payload });

      const initial = await getSettings();
      expect(initial.refreshIntervalMs).toBe(86400000);
      expect(initial.autoRefresh).toBe(false);
      expect(initial.pingIntervalMs).toBe(600000);
      expect(initial.maxProxyRetries).toBe(3);
      expect(initial.thresholds).toEqual({ pingDegraded: 3, pingUnhealthy: 6, pingRemove: 9, subscriptionFailRemove: 5 });
      expect(initial.maxActive).toBe(10);
      expect(initial.pickStrategy).toBe('latency_rr');
      expect(initial.pending).toBe(false);

      const patch = {
        refreshIntervalMs: 3600000,
        autoRefresh: true,
        pingIntervalMs: 60000,
        maxProxyRetries: 0,
        thresholds: { pingDegraded: 2, pingUnhealthy: 4, pingRemove: 8, subscriptionFailRemove: 6 },
        maxParallel: 2,
        maxActive: 4,
        pickStrategy: 'fastest',
      };
      const valid = await postSettings(patch);
      expect(valid.statusCode).toBe(200);
      expect(valid.json()).toMatchObject({ ok: true, applied: false, settings: patch });

      const pending = await getSettings();
      expect(pending).toMatchObject({ ...patch, pending: true });

      // Running pool is not hot-switched while a translation run may be in progress.
      const running = JSON.parse((await app.inject({ headers, method: 'GET', url: '/proxy' })).payload);
      expect(running.pickStrategy).toBe('latency_rr');
      expect(running.thresholds).toEqual(initial.thresholds);
      expect(running.maxActive).toBe(initial.maxActive);
      expect(running.maxParallel).toBe(5);

      const invalidCases: Array<[Record<string, unknown>, string]> = [
        [{ maxActive: 20, refreshIntervalMs: 59999 }, 'invalid refreshIntervalMs'],
        [{ pingIntervalMs: 2147483648 }, 'invalid pingIntervalMs'],
        [{ maxProxyRetries: 1.5 }, 'invalid maxProxyRetries'],
        [{ maxActive: 0 }, 'invalid maxActive'],
        [{ maxParallel: 0 }, 'invalid maxParallel'],
        [{ pickStrategy: 'bogus' }, 'invalid pickStrategy'],
        [{ thresholds: { unknown: 1 } }, 'invalid thresholds'],
        [{ thresholds: { pingDegraded: 9 } }, 'invalid thresholds: pingDegraded <= pingUnhealthy <= pingRemove required'],
        [{ thresholds: { pingRemove: 1 } }, 'invalid thresholds: pingDegraded <= pingUnhealthy <= pingRemove required'],
      ];
      for (const [payload, expectedError] of invalidCases) {
        const response = await postSettings(payload);
        expect(response.json()).toEqual({ error: expectedError });
        const still = await getSettings();
        expect(still).toMatchObject({ ...patch, pending: true });
      }

      // Clearing the boolean and keeping zero retries both survive within one atomic snapshot.
      const cleared = await postSettings({ autoRefresh: false, maxParallel: 1, pickStrategy: 'round_robin' });
      expect(cleared.json()).toMatchObject({ ok: true, applied: false });
      expect(await getSettings()).toMatchObject({ ...patch, autoRefresh: false, maxParallel: 1, pickStrategy: 'round_robin', pending: true });
    } finally {
      await app.close();
    }
  }, 30000);
});
