import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * t20 M2: GET /logs 有界保留回归。
 * - 流式扫描全文件统计 total（精确，为前端 pager 服务），但内存只保留当页/tail 窗口；
 * - 无参数旧形态返回末尾 100 行数组；limit 钳制到 1000。
 * 通过 LOG_PATH 环境变量指向临时日志文件（必须在动态 import server 前设置，env 模块加载时读取）。
 */
describe('GET /logs bounded retention', () => {
  let app: any;
  let tmpDir: string;
  let headers: Record<string, string>;
  const todayMs = new Date().setHours(12, 0, 0, 0);

  beforeAll(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), 'ts-logs-'));
    const logPath = join(tmpDir, 'daemon.log');
    const lines: string[] = [];
    for (let i = 1; i <= 250; i++) lines.push(`line-${i} plain entry`);
    lines.push(`{"level":50,"time":${todayMs},"msg":"needle error one"}`);
    lines.push(`{"level":30,"time":${todayMs},"msg":"needle info two"}`);
    lines.push(`{"level":50,"time":${todayMs},"msg":"needle error three"}`);
    writeFileSync(logPath, lines.join('\n') + '\n', 'utf8');
    process.env.LOG_PATH = logPath;
    const { buildServer } = await import('../../../src/runtime/daemon/server.js');
    app = await buildServer(join(tmpDir, 'test.db'));
    await app.ready();
    const login = await app.inject({ method: 'POST', url: '/auth/login', payload: { username: 'admin', password: 'admin' } });
    expect(login.statusCode).toBe(200);
    headers = { authorization: `Bearer ${JSON.parse(login.payload).token}` };
  });

  afterAll(async () => {
    await app.close();
    delete process.env.LOG_PATH;
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('no-params legacy shape returns last 100 lines as bare array', async () => {
    const res = await app.inject({ method: 'GET', url: '/logs', headers });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.payload);
    expect(Array.isArray(body)).toBe(true);
    expect(body).toHaveLength(100);
    // 服务端自身也会向 LOG_PATH 追加 pino 行（位于文件末尾），故只断言 fixture 行在末尾 100 行窗口内
    expect(body.some((l: string) => l.includes('needle error three'))).toBe(true);
  });

  it('paging returns exact total with bounded page window', async () => {
    // q=plain entry 排除服务端追加的 pino 行干扰，使 total 确定为 250
    const res = await app.inject({ method: 'GET', url: '/logs?limit=20&offset=40&q=plain%20entry', headers });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.payload);
    expect(body.total).toBe(250);
    expect(body.lines).toHaveLength(20);
    expect(body.lines[0]).toBe('line-41 plain entry');
    expect(body.lines[19]).toBe('line-60 plain entry');
    expect(body.offset).toBe(40);
    expect(body.limit).toBe(20);
  });

  it('tail mode returns only last N matching lines with exact total', async () => {
    const res = await app.inject({ method: 'GET', url: '/logs?tail=1&limit=5&q=plain%20entry', headers });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.payload);
    expect(body.total).toBe(250);
    expect(body.lines).toHaveLength(5);
    expect(body.lines[4]).toBe('line-250 plain entry');
  });

  it('filters still exact: q, level, date', async () => {
    const byQ = JSON.parse((await app.inject({ method: 'GET', url: '/logs?limit=100&q=needle', headers })).payload);
    expect(byQ.total).toBe(3);
    expect(byQ.lines).toHaveLength(3);
    const byLevel = JSON.parse((await app.inject({ method: 'GET', url: '/logs?limit=100&q=needle&level=error', headers })).payload);
    expect(byLevel.total).toBe(2);
    const d = new Date();
    const today = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    const byDate = JSON.parse((await app.inject({ method: 'GET', url: `/logs?limit=100&q=needle&date=${today}`, headers })).payload);
    expect(byDate.total).toBe(3);
  });

  it('clamps oversized limit to bound 1000', async () => {
    const res = await app.inject({ method: 'GET', url: '/logs?limit=99999', headers });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.payload);
    expect(body.limit).toBe(1000);
    expect(body.lines.length).toBeLessThanOrEqual(1000);
  });
});
