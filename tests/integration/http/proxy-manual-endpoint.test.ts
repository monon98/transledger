import { describe, it, expect, afterAll } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildServer } from '../../../src/runtime/daemon/server.js';
import { loginToken, authHeaders } from '../../helpers/test-app.js';

describe('manual proxy endpoint API', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ts-proxy-manual-'));
  const dbPath = join(dir, 'settings.db');

  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('adds, sanitizes and persists credentials endpoint, rejects duplicates and invalid input', async () => {
    const app = await buildServer(dbPath);
    try {
      const headers = authHeaders(await loginToken(app));
      const created = await app.inject({
        method: 'POST',
        url: '/proxy/add-endpoint',
        headers,
        payload: { host: ' Proxy.Example.COM ', port: 7890, protocol: 'http', username: 'alice', password: 'secret' },
      });
      expect(created.statusCode).toBe(200);
      const body = JSON.parse(created.payload);
      expect(body).toMatchObject({
        ok: true,
        total: 1,
        endpoint: {
          id: 'manual-http-proxy.example.com-7890',
          host: 'proxy.example.com',
          port: 7890,
          protocol: 'http',
          healthy: true,
          active: false,
          priority: 100,
          upstreamSubscription: null,
          hasCredentials: true,
        },
      });
      expect(body.endpoint).not.toHaveProperty('username');
      expect(body.endpoint).not.toHaveProperty('password');

      const listed = await app.inject({ method: 'GET', url: '/proxy', headers });
      expect(listed.statusCode).toBe(200);
      expect(listed.payload).not.toContain('secret');
      expect(listed.payload).not.toContain('alice');
      const state = JSON.parse(listed.payload);
      expect(state.endpoints).toHaveLength(1);
      expect(state.endpoints[0]).toMatchObject({ id: body.endpoint.id, hasCredentials: true, active: false });

      const duplicate = await app.inject({
        method: 'POST',
        url: '/proxy/add-endpoint',
        headers,
        payload: { host: 'PROXY.EXAMPLE.COM', port: 7890, protocol: 'http' },
      });
      expect(JSON.parse(duplicate.payload)).toEqual({
        error: '已存在相同协议、主机和端口的代理端点：manual-http-proxy.example.com-7890',
      });

      const invalid = await app.inject({
        method: 'POST',
        url: '/proxy/add-endpoint',
        headers,
        payload: { host: 'http://127.0.0.1', port: 7890, protocol: 'http', password: 'secret' },
      });
      expect(JSON.parse(invalid.payload).error).toContain('代理主机格式不正确');

      const passwordOnly = await app.inject({
        method: 'POST',
        url: '/proxy/add-endpoint',
        headers,
        payload: { host: '127.0.0.1', port: 7890, protocol: 'http', password: 'secret' },
      });
      expect(JSON.parse(passwordOnly.payload)).toEqual({
        error: '填写密码前请先填写用户名（代理认证仅支持用户名，或用户名和密码）',
      });
    } finally {
      await app.close();
    }

    const reopened = await buildServer(dbPath);
    try {
      const headers = authHeaders(await loginToken(reopened));
      const listed = await reopened.inject({ method: 'GET', url: '/proxy', headers });
      expect(listed.payload).not.toContain('secret');
      const state = JSON.parse(listed.payload);
      expect(state.endpoints).toHaveLength(1);
      expect(state.endpoints[0]).toMatchObject({
        id: 'manual-http-proxy.example.com-7890',
        host: 'proxy.example.com',
        port: 7890,
        protocol: 'http',
        active: false,
        hasCredentials: true,
      });
    } finally {
      await reopened.close();
    }
  }, 30000);
});
