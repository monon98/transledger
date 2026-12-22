import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildServer } from '../../../src/runtime/daemon/server.js';

async function login(app: any, username = 'admin', password = 'admin') {
  const res = await app.inject({ method: 'POST', url: '/auth/login', payload: { username, password } });
  return { status: res.statusCode, body: JSON.parse(res.payload) };
}

describe('auth session and logout', () => {
  let app: any;
  let tmpDir: string;
  const prevAuthEnabled = process.env.AUTH_ENABLED;

  beforeAll(async () => {
    process.env.AUTH_ENABLED = 'true';
    tmpDir = mkdtempSync(join(tmpdir(), 'ts-auth-session-'));
    app = await buildServer(join(tmpDir, 'test.db'));
    await app.ready();
  });

  afterAll(async () => {
    try { await app.close(); } catch {}
    if (prevAuthEnabled === undefined) delete process.env.AUTH_ENABLED;
    else process.env.AUTH_ENABLED = prevAuthEnabled;
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('GET /auth/session is public and reports unauthenticated without a token', async () => {
    const res = await app.inject({ method: 'GET', url: '/auth/session' });
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.payload)).toEqual({ authEnabled: true, authenticated: false });
  });

  it('GET /auth/session treats an unknown bearer token as unauthenticated', async () => {
    const res = await app.inject({ method: 'GET', url: '/auth/session', headers: { authorization: 'Bearer not-a-real-token' } });
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.payload)).toEqual({ authEnabled: true, authenticated: false });
  });

  it('GET /auth/session reports authenticated after login and accepts the token on protected routes', async () => {
    const { status, body } = await login(app);
    expect(status).toBe(200);
    expect(typeof body.token).toBe('string');
    const res = await app.inject({ method: 'GET', url: '/auth/session', headers: { authorization: `Bearer ${body.token}` } });
    expect(JSON.parse(res.payload)).toEqual({ authEnabled: true, authenticated: true });
    const tasks = await app.inject({ method: 'GET', url: '/tasks', headers: { authorization: `Bearer ${body.token}` } });
    expect(tasks.statusCode).toBe(200);
  });

  it('POST /auth/logout is public and idempotent without a valid token when auth is enabled', async () => {
    const res = await app.inject({ method: 'POST', url: '/auth/logout' });
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.payload)).toEqual({ ok: true });
    const expired = await app.inject({ method: 'POST', url: '/auth/logout', headers: { authorization: 'Bearer not-a-real-token' } });
    expect(expired.statusCode).toBe(200);
    expect(JSON.parse(expired.payload)).toEqual({ ok: true });
  });

  it('POST /auth/logout revokes only the calling token', async () => {
    const first = (await login(app)).body.token;
    const second = (await login(app)).body.token;
    const out = await app.inject({ method: 'POST', url: '/auth/logout', headers: { authorization: `Bearer ${first}` } });
    expect(out.statusCode).toBe(200);
    expect(JSON.parse(out.payload)).toEqual({ ok: true });
    const sessionAfter = await app.inject({ method: 'GET', url: '/auth/session', headers: { authorization: `Bearer ${first}` } });
    expect(JSON.parse(sessionAfter.payload)).toEqual({ authEnabled: true, authenticated: false });
    const protectedAfter = await app.inject({ method: 'GET', url: '/tasks', headers: { authorization: `Bearer ${first}` } });
    expect(protectedAfter.statusCode).toBe(401);
    const other = await app.inject({ method: 'GET', url: '/auth/session', headers: { authorization: `Bearer ${second}` } });
    expect(JSON.parse(other.payload)).toEqual({ authEnabled: true, authenticated: true });
  });

  it('reports authEnabled=false and skips bearer checks when auth is explicitly disabled', async () => {
    const prev = process.env.AUTH_ENABLED;
    process.env.AUTH_ENABLED = 'false';
    const dir = mkdtempSync(join(tmpdir(), 'ts-auth-off-'));
    const offApp = await buildServer(join(dir, 'test.db'));
    try {
      await offApp.ready();
      const session = await offApp.inject({ method: 'GET', url: '/auth/session' });
      expect(session.statusCode).toBe(200);
      expect(JSON.parse(session.payload)).toEqual({ authEnabled: false, authenticated: true });
      const tasks = await offApp.inject({ method: 'GET', url: '/tasks' });
      expect(tasks.statusCode).toBe(200);
    } finally {
      try { await offApp.close(); } catch {}
      process.env.AUTH_ENABLED = prev;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
