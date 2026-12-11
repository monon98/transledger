import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildServer } from '../../../src/runtime/daemon/server.js';

describe('WS handshake auth', () => {
  let app: any;
  let tmpDir: string;
  let validToken: string;

  beforeAll(async () => {
    process.env.AUTH_ENABLED = 'true';
    process.env.ADMIN_USER = 'admin';
    process.env.ADMIN_PASS = 'admin';
    tmpDir = mkdtempSync(join(tmpdir(), 'ws-handshake-'));
    app = await buildServer(join(tmpDir, 'test.db'));
    await app.listen({ port: 0, host: '127.0.0.1' });

    const loginRes = await app.inject({
      method: 'POST',
      url: '/auth/login',
      payload: { username: 'admin', password: 'admin' },
    });
    expect(loginRes.statusCode).toBe(200);
    validToken = JSON.parse(loginRes.payload).token;
    expect(typeof validToken).toBe('string');
    expect(validToken.length).toBeGreaterThan(10);
  });

  afterAll(async () => {
    try { await app.close(); } catch {}
    try { rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  });

  it('rejects bare /ws without token', async () => {
    await expect(app.injectWS('/ws')).rejects.toMatchObject({
      message: expect.stringContaining('401'),
    });
  });

  it('accepts /ws?token=valid', async () => {
    const ws = await app.injectWS('/ws?token=' + encodeURIComponent(validToken));
    // handshake succeeded (101 upgrade). Close cleanly.
    ws.close();
  });

  it('rejects /ws?token=invalid', async () => {
    await expect(app.injectWS('/ws?token=invalid-token')).rejects.toMatchObject({
      message: expect.stringContaining('401'),
    });
  });
});
