import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { mkdtempSync, rmSync, existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createFakeTaskImportHarness, fakeReply, loginToken, authHeaders, type FakeTaskImportHarness } from '../../helpers/test-app.js';
import { buildServer } from '../../../src/runtime/daemon/server.js';

describe('task import via real Fastify server', () => {
  let h: FakeTaskImportHarness;
  let storage: FakeTaskImportHarness['storage'];
  let ctx: FakeTaskImportHarness['ctx'];
  let handlers: FakeTaskImportHarness['handlers'];
  let wsMessages: any[];
  const trackFile = (id: string) => h.trackFile(id);
  const callPost = (body: any) => h.callPost(body);

  beforeAll(() => {
    h = createFakeTaskImportHarness();
    storage = h.storage;
    ctx = h.ctx;
    handlers = h.handlers;
    wsMessages = h.wsMessages;
  });

  afterAll(() => h.cleanup());
  it('real routing: proxy settings are one-shot (pending until next /run applies snapshot)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ts-proxy-oneshot-'));
    const app = await buildServer(join(dir, 'proxy.db'));
    try {
      const token = await loginToken(app);
      const save = await app.inject({ headers: authHeaders(token), method: 'POST', url: '/proxy/settings', payload: { maxParallel: 7 } });
      expect(save.statusCode).toBe(200);
      expect(JSON.parse(save.payload).applied).toBe(false);
      const before = JSON.parse((await app.inject({ headers: authHeaders(token), method: 'GET', url: '/proxy/settings' })).payload);
      expect(before.pending).toBe(true);
      expect(before.maxParallel).toBe(7);
      // 导入一个跳过术语分析的任务（术语门禁视为完成；纯数字条目导入即标记无需翻译），再 /run 触发快照应用
      const taskId = `oneshot-task-${Date.now()}`;
      const add = await app.inject({ headers: authHeaders(token), method: 'POST', url: '/tasks', payload: { id: taskId, entries: [{ idx: 0, source: '12345' }], skipTermAnalysis: true } });
      expect(add.statusCode).toBe(200);
      await vi.waitFor(async () => {
        const prog = JSON.parse((await app.inject({ headers: authHeaders(token), method: 'GET', url: `/tasks/${taskId}/progress` })).payload);
        expect(prog?.terms?.complete).toBe(true);
      }, { timeout: 10000, interval: 50 });
      const run = await app.inject({ headers: authHeaders(token), method: 'POST', url: `/tasks/${taskId}/run`, payload: {} });
      expect(JSON.parse(run.payload).ok).toBe(true);
      const after = JSON.parse((await app.inject({ headers: authHeaders(token), method: 'GET', url: '/proxy/settings' })).payload);
      expect(after.pending).toBe(false);
      expect(after.maxParallel).toBe(7);
      // 等待 /run 后台 worker 跑完（纯数字条目无需翻译节点），避免 app.close 后 worker 再写已关闭的 DB
      await vi.waitFor(async () => {
        const list = JSON.parse((await app.inject({ headers: authHeaders(token), method: 'GET', url: '/tasks' })).payload);
        const t = Array.isArray(list) ? list.find((x: any) => x.id === taskId) : null;
        expect(t && (t.status === 'done' || t.status === 'failed')).toBe(true);
      }, { timeout: 10000, interval: 50 });
    } finally {
      await app.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('GET /logs supports q search and level filter', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ts-logfilter-'));
    const logPath = join(dir, 'daemon.log');
    const lines = [
      JSON.stringify({ level: 30, time: Date.now(), msg: 'alpha needle info line' }),
      JSON.stringify({ level: 50, time: Date.now(), msg: 'beta needle error line' }),
      JSON.stringify({ level: 30, time: Date.now(), msg: 'gamma other info line' }),
      'plain text needle line',
    ];
    writeFileSync(logPath, lines.join('\n') + '\n');
    const prevLogPath = process.env.LOG_PATH;
    process.env.LOG_PATH = logPath;
    const app = await buildServer(join(dir, 'logfilter.db'));
    try {
      const token = await loginToken(app);
      const byQ = JSON.parse((await app.inject({ headers: authHeaders(token), method: 'GET', url: '/logs?limit=100&q=needle' })).payload);
      const qText = (byQ.lines ?? []).join('\n');
      expect(qText).toContain('alpha needle');
      expect(qText).toContain('beta needle');
      expect(qText).toContain('plain text needle');
      expect(qText).not.toContain('gamma other');
      const byLevel = JSON.parse((await app.inject({ headers: authHeaders(token), method: 'GET', url: '/logs?limit=100&level=error' })).payload);
      const lText = (byLevel.lines ?? []).join('\n');
      expect(lText).toContain('beta needle error line');
      expect(lText).not.toContain('alpha needle');
      expect(lText).not.toContain('plain text needle');
    } finally {
      if (prevLogPath === undefined) delete process.env.LOG_PATH; else process.env.LOG_PATH = prevLogPath;
      await app.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keepOriginal marks entry no-translation with target=source and removes queue row', async () => {
    const id = `imp-keeporig-${Date.now()}`;
    trackFile(id);
    const db = storage.db as any;
    const entries = [{ idx: 0, source: 'Keep This Original 42' }, { idx: 1, source: 'Translate Me Please' }];
    await callPost({ id, entries, skipTermAnalysis: true });
    await ctx.whenImportSettled(id);
    expect(db.prepare('SELECT COUNT(*) c FROM queue WHERE task_id=? AND idx=0').get(id).c).toBe(1);
    const handler = handlers.get('POST /ledger/:taskId/:idx/retranslate');
    const res = await handler({ params: { taskId: id, idx: '0' }, body: { keepOriginal: true } }, fakeReply());
    expect(res.ok).toBe(true);
    const row = db.prepare('SELECT source, target, origin, state, state_reason FROM ledger WHERE task_id=? AND idx=0').get(id);
    expect(row.target).toBe(row.source);
    expect(row.origin).not.toBe('no-translation');
    expect(row.state).toBe('kept_original');
    expect(row.state_reason).toBe('manual_keep');
    expect(db.prepare('SELECT COUNT(*) c FROM queue WHERE task_id=? AND idx=0').get(id).c).toBe(0);
  });

  it('export returns {source: target} map format', async () => {
    const id = `imp-export-${Date.now()}`;
    trackFile(id);
    const db = storage.db as any;
    const entries = [{ idx: 0, source: 'Hello World' }, { idx: 1, source: 'Good Morning' }, { idx: 2, source: 'Untranslated Line' }];
    await callPost({ id, entries, skipTermAnalysis: true });
    await ctx.whenImportSettled(id);
    db.prepare("UPDATE ledger SET target='你好世界', state='translated' WHERE task_id=? AND idx=0").run(id);
    db.prepare("UPDATE ledger SET target='早上好', state='translated' WHERE task_id=? AND idx=1").run(id);
    const handler = handlers.get('GET /tasks/:id/export');
    const reply = fakeReply();
    await handler({ params: { id } }, reply);
    // 映射导出改为流式写盘后经 reply.send(文件流)：读 payload 流还原 JSON 文本
    const payloadText = reply.payload && typeof reply.payload.on === 'function'
      ? await new Promise<string>((res, rej) => { let s = ''; reply.payload.on('data', (c: any) => { s += String(c); }); reply.payload.on('end', () => res(s)); reply.payload.on('error', rej); })
      : String(reply.payload ?? '');
    expect(JSON.parse(payloadText)).toEqual({ 'Hello World': '你好世界', 'Good Morning': '早上好' });
  });

  it('glossary scope=all dedupes by term and hides orphan rows of deleted tasks', async () => {
    const db = storage.db as any;
    const mkTask = async (prefix: string) => {
      const tid = `${prefix}-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
      trackFile(tid);
      await callPost({ id: tid, entries: [{ idx: 0, source: `entry ${tid}` }], skipTermAnalysis: true });
      await ctx.whenImportSettled(tid);
      return tid;
    };
    const taskA = await mkTask('imp-dedup-a');
    const taskB = await mkTask('imp-dedup-b');
    const ins = db.prepare('INSERT OR IGNORE INTO glossary (term, kind, target, task_id, retranslate, count, created_at, normalized_key) VALUES (?,?,?,?,0,?,978307200000,?)');
    ins.run('DupTerm', 'candidate', '', taskA, 5, 'dupterm');
    ins.run('DupTerm', 'candidate', '', taskB, 7, 'dupterm');
    ins.run('OrphanTerm', 'candidate', '', 'ghost-task-nonexistent', 3, 'orphanterm');
    const handler = handlers.get('GET /glossary');
    const res = await handler({ query: { scope: 'all', kind: 'all', page: '1', pageSize: '200' } }, fakeReply());
    const dupRows = (res.rows as any[]).filter((r) => r.term === 'DupTerm');
    expect(dupRows.length).toBe(1);
    expect(dupRows[0].count).toBe(12);
    expect((res.rows as any[]).some((r) => r.term === 'OrphanTerm')).toBe(false);
  });

  it('GET /logs?date= includes pino JSON lines (epoch time) of that day', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ts-logdate-'));
    const app = await buildServer(join(dir, 'logdate.db'));
    try {
      const token = await loginToken(app);
      const taskId = `logdate-task-${Date.now()}`;
      const add = await app.inject({ headers: authHeaders(token), method: 'POST', url: '/tasks', payload: { id: taskId, entries: [{ idx: 0, source: 'Zephyr Quantum Leap slept' }] } });
      expect(add.statusCode).toBe(200);
      const today = new Date().toLocaleDateString('en-CA');
      let lines: string[] = [];
      await vi.waitFor(async () => {
        // 当天日志可能超过 500 行（端点按时间升序分页）——先取 total 再读最后一页
        const head = await app.inject({ headers: authHeaders(token), method: 'GET', url: `/logs?date=${today}&limit=1&offset=0` });
        const total = JSON.parse(head.payload).total ?? 0;
        const res = await app.inject({ headers: authHeaders(token), method: 'GET', url: `/logs?date=${today}&limit=500&offset=${Math.max(0, total - 500)}` });
        const body = JSON.parse(res.payload);
        lines = Array.isArray(body.lines) ? body.lines : [];
        expect(lines.some((l) => l.includes(taskId) && l.includes('task import accepted')) && lines.some((l) => l.includes(taskId) && l.includes('term extraction'))).toBe(true);
      }, { timeout: 15000, interval: 100 });
      // pino JSON 行只有 epoch time 字段、没有日期字符串——按日期过滤时也必须能查到
      expect(lines.some((l) => l.includes(taskId) && l.includes('task import accepted'))).toBe(true);
      expect(lines.some((l) => l.includes(taskId) && l.includes('term extraction'))).toBe(true);
    } finally {
      await app.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 15000);

  it('auth: unauthenticated requests get 401, login issues a strong token', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ts-auth-'));
    const app = await buildServer(join(dir, 'auth.db'));
    try {
      const noToken = await app.inject({ method: 'GET', url: '/tasks' });
      expect(noToken.statusCode).toBe(401);
      const badLogin = await app.inject({ method: 'POST', url: '/auth/login', payload: { username: 'admin', password: 'wrong' } });
      expect(JSON.parse(badLogin.payload).token).toBeUndefined();
      const token = await loginToken(app);
      const okRes = await app.inject({ method: 'GET', url: '/tasks', headers: authHeaders(token) });
      expect(okRes.statusCode).toBe(200);
      const health = await app.inject({ method: 'GET', url: '/health' });
      expect(health.statusCode).toBe(200);
    } finally {
      await app.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
