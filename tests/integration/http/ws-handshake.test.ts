import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildServer } from '../../../src/runtime/daemon/server.js';
import { consumeWsTicket, issueWsTicket } from '../../../src/presentation/http/routes/auth.js';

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

  it('rejects /ws?token=valid (legacy token removed)', async () => {
    await expect(app.injectWS('/ws?token=' + encodeURIComponent(validToken))).rejects.toMatchObject({
      message: expect.stringContaining('401'),
    });
  });

  it('ws-ticket issuance requires auth', async () => {
    const res = await app.inject({ method: 'POST', url: '/auth/ws-ticket' });
    expect(res.statusCode).toBe(401);
  });

  it('accepts /ws?ticket=fresh and rejects reuse', async () => {
    const issueRes = await app.inject({
      method: 'POST',
      url: '/auth/ws-ticket',
      headers: { authorization: `Bearer ${validToken}` },
    });
    expect(issueRes.statusCode).toBe(200);
    const body = JSON.parse(issueRes.payload);
    expect(typeof body.ticket).toBe('string');
    expect(body.ticket.length).toBeGreaterThanOrEqual(32);
    expect(body.expiresIn).toBeLessThanOrEqual(60);

    const ws = await app.injectWS('/ws?ticket=' + encodeURIComponent(body.ticket));
    ws.close();

    await expect(app.injectWS('/ws?ticket=' + encodeURIComponent(body.ticket))).rejects.toMatchObject({
      message: expect.stringContaining('401'),
    });
  });

  it('rejects /ws?ticket=garbage', async () => {
    await expect(app.injectWS('/ws?ticket=not-a-real-ticket')).rejects.toMatchObject({
      message: expect.stringContaining('401'),
    });
  });

  it('rejects /ws?token=invalid', async () => {
    await expect(app.injectWS('/ws?token=invalid-token')).rejects.toMatchObject({
      message: expect.stringContaining('401'),
    });
  });
});

describe('ws ticket store (unit: expiry & single-use)', () => {
  it('ticket works exactly once', () => {
    const t = issueWsTicket(1_000);
    expect(consumeWsTicket(t, 1_001)).toBe(true);
    expect(consumeWsTicket(t, 1_002)).toBe(false);
  });

  it('expired ticket is rejected', () => {
    const t = issueWsTicket(1_000);
    expect(consumeWsTicket(t, 1_000 + 60_000)).toBe(false);
  });

  it('unknown ticket is rejected', () => {
    expect(consumeWsTicket('nope', 1_000)).toBe(false);
  });
});
