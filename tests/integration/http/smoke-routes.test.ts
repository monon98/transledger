import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildServer } from '../../../src/runtime/daemon/server.js';

describe('daemon smoke routes (auth + domains)', () => {
  let app: any;
  let tmpDir: string;
  let token: string;

  beforeAll(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), 'ts-smoke-'));
    app = await buildServer(join(tmpDir, 'test.db'));
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('health is public', async () => {
    const res = await app.inject({ method: 'GET', url: '/health' });
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.payload).ok).toBe(true);
  });

  it('readyz is public and reports db reachable', async () => {
    const res = await app.inject({ method: 'GET', url: '/readyz' });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.payload);
    expect(body.ok).toBe(true);
    expect(body.db).toBe('reachable');
  });

  it('protected route requires auth', async () => {
    const res = await app.inject({ method: 'GET', url: '/tasks' });
    expect(res.statusCode).toBe(401);
  });

  it('login returns token', async () => {
    const res = await app.inject({ method: 'POST', url: '/auth/login', payload: { username: 'admin', password: 'admin' } });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.payload);
    expect(body.token).toBeTruthy();
    token = body.token;
  });

  it('tasks list works with token', async () => {
    const res = await app.inject({ method: 'GET', url: '/tasks', headers: { authorization: `Bearer ${token}` } });
    expect(res.statusCode).toBe(200);
  });

  it('nodes route works', async () => {
    const res = await app.inject({ method: 'GET', url: '/nodes', headers: { authorization: `Bearer ${token}` } });
    expect(res.statusCode).toBe(200);
  });

  it('glossary route works', async () => {
    const res = await app.inject({ method: 'GET', url: '/glossary', headers: { authorization: `Bearer ${token}` } });
    expect(res.statusCode).toBe(200);
  });

  it('proxy route works', async () => {
    const res = await app.inject({ method: 'GET', url: '/proxy', headers: { authorization: `Bearer ${token}` } });
    expect(res.statusCode).toBe(200);
  });

  it('ops logs route works', async () => {
    const res = await app.inject({ method: 'GET', url: '/logs', headers: { authorization: `Bearer ${token}` } });
    expect([200, 404]).toContain(res.statusCode);
  });

  it('ledger route works', async () => {
    const res = await app.inject({ method: 'GET', url: '/ledger?taskId=x', headers: { authorization: `Bearer ${token}` } });
    expect([200, 400, 404]).toContain(res.statusCode);
  });
});
