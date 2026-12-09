import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, rmSync, existsSync, mkdirSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createStorage } from '../../../src/infrastructure/storage/storage.js';
import { registerRoutes, type RouteContext } from '../../../src/runtime/daemon/routes.js';
import { createQueueService } from '../../../src/application/queue/queue-service.js';

/**
 * POST /tasks 异步导入集成测试（fake app 捕获 handler + fake WebSocket 截获 broadcast）。
 * 验证：快速返回、后台批量落库、导入中运行守卫、失败显式报错、术语派生、批量入队。
 */
function fakeReply() {
  const r: any = {
    status: 200,
    payload: undefined,
    code(c: number) { r.status = c; return r; },
    send(p: any) { r.payload = p; return r; },
    header() { return r; },
  };
  return r;
}

describe('async task import (POST /tasks)', () => {
  let tmpDir: string;
  let storage: ReturnType<typeof createStorage>;
  let ctx: RouteContext;
  let handlers: Map<string, any>;
  let wsMessages: any[];
  const createdFiles: string[] = [];

  const postHandler = () => handlers.get('POST /tasks');
  const runHandler = () => handlers.get('POST /tasks/:id/run');
  const callPost = async (body: any) => {
    const reply = fakeReply();
    const res = await postHandler()({ body }, reply);
    return res === reply ? reply.payload : res;
  };
  const trackFile = (id: string) => createdFiles.push(join(process.cwd(), 'data', 'tasks', `${id}.json`));

  beforeAll(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'ts-import-'));
    storage = createStorage(join(tmpDir, 'test.db'));
    handlers = new Map();
    const capture = (method: string) => (path: string, ...args: any[]) => {
      handlers.set(`${method} ${path}`, args[args.length - 1]);
    };
    const fakeApp: any = { get: capture('GET'), post: capture('POST'), delete: capture('DELETE') };
    ctx = registerRoutes(fakeApp, storage);
    // 伪造一个 WS 客户端，用来截获 broadcast 消息
    wsMessages = [];
    const wsHandler = handlers.get('GET /ws');
    wsHandler({ send: (d: string) => wsMessages.push(JSON.parse(d)), on: () => {} }, {});
    mkdirSync(join(process.cwd(), 'data', 'tasks'), { recursive: true });
  });

  afterAll(() => {
    for (const f of createdFiles) { try { if (existsSync(f)) unlinkSync(f); } catch {} }
    try { storage.close(); } catch {}
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('returns quickly and completes a large import in the background (batched ledger+queue)', async () => {
    const id = `imp-large-${Date.now()}`;
    trackFile(id);
    const entries = Array.from({ length: 8000 }, (_, i) => ({ idx: i, source: `hello world ${i}` }));
    const t0 = Date.now();
    const res = await callPost({ id, entries, skipTermAnalysis: true });
    const elapsed = Date.now() - t0;
    expect(res.id).toBe(id);
    expect(res.importing).toBe(true);
    // 响应路径只插一行任务记录：导入 8000 条的请求不应被全部写库拖住
    expect(elapsed).toBeLessThan(3000);
    // handler 返回时导入刚启动（setImmediate 之后分批进行）
    expect(ctx.importingTasks.has(id)).toBe(true);

    await ctx.whenImportSettled(id);
    expect(ctx.importingTasks.has(id)).toBe(false);

    const db = storage.db as any;
    const ledgerCount = db.prepare('SELECT COUNT(*) c FROM ledger WHERE task_id=?').get(id).c;
    const queueCount = db.prepare("SELECT COUNT(*) c FROM queue WHERE task_id=? AND status='pending'").get(id).c;
    expect(ledgerCount).toBe(8000);
    expect(queueCount).toBe(8000);
    const task = db.prepare('SELECT status FROM tasks WHERE id=?').get(id);
    expect(task.status).toBe('pending');

    const ckpt = db.prepare('SELECT stage, data FROM checkpoint WHERE task_id=?').get(id);
    expect(ckpt.stage).toBe('imported');
    expect(JSON.parse(ckpt.data).pending).toBe(8000);

    const progressMsgs = wsMessages.filter((m) => m.type === 'task-import-progress' && m.id === id);
    expect(progressMsgs.length).toBeGreaterThan(0);
    expect(progressMsgs[progressMsgs.length - 1].done).toBe(8000);
    const doneMsg = wsMessages.find((m) => m.type === 'task-imported' && m.id === id);
    expect(doneMsg).toBeTruthy();
    expect(doneMsg.total).toBe(8000);
    expect(doneMsg.pending).toBe(8000);

    // pending 文件仍按旧格式异步写出
    expect(existsSync(join(process.cwd(), 'data', 'tasks', `${id}.json`))).toBe(true);
  });

  it('blocks /run while importing, then allows after import completes', async () => {
    const id = `imp-guard-${Date.now()}`;
    trackFile(id);
    const entries = Array.from({ length: 8000 }, (_, i) => ({ idx: i, source: `guard entry ${i}` }));
    const res = await callPost({ id, entries, skipTermAnalysis: true });
    expect(res.id).toBe(id);
    const runRes = await runHandler()({ params: { id }, body: {} }, fakeReply());
    expect(runRes.ok).toBe(false);
    expect(runRes.error).toBe('importing');
    await ctx.whenImportSettled(id);
    const task = (storage.db as any).prepare('SELECT status FROM tasks WHERE id=?').get(id);
    expect(task.status).toBe('pending');
  });

  it('imports entries that already have target as done without queueing', async () => {
    const id = `imp-all-target-${Date.now()}`;
    const entries = [0, 1, 2].map((i) => ({ idx: i, source: `source ${i}`, target: `译文 ${i}` }));
    await callPost({ id, entries });
    await ctx.whenImportSettled(id);
    const db = storage.db as any;
    expect(db.prepare('SELECT status FROM tasks WHERE id=?').get(id).status).toBe('done');
    expect(db.prepare("SELECT COUNT(*) c FROM ledger WHERE task_id=? AND ok=1 AND channel='imported'").get(id).c).toBe(3);
    expect(db.prepare('SELECT COUNT(*) c FROM queue WHERE task_id=?').get(id).c).toBe(0);
  });

  it('reports an explicit import error (status=failed + broadcast + checkpoint) instead of failing silently', async () => {
    const id = `imp-bad-${Date.now()}`;
    // 非法 idx 类型会在 ledger 批量写入时抛错，触发导入失败路径
    const entries = [{ idx: { bad: true }, source: 'boom entry' }];
    await callPost({ id, entries, skipTermAnalysis: true });
    await ctx.whenImportSettled(id);
    const db = storage.db as any;
    expect(db.prepare('SELECT status FROM tasks WHERE id=?').get(id).status).toBe('failed');
    const errMsg = wsMessages.find((m) => m.type === 'task-import-error' && m.id === id);
    expect(errMsg).toBeTruthy();
    expect(typeof errMsg.error).toBe('string');
    expect(errMsg.error.length).toBeGreaterThan(0);
    const ckpt = db.prepare('SELECT stage, data FROM checkpoint WHERE task_id=?').get(id);
    expect(ckpt.stage).toBe('import-error');
    expect(JSON.parse(ckpt.data).error).toBeTruthy();
  });

  it('duplicate task id returns an explicit 409 error', async () => {
    const id = `imp-dup-${Date.now()}`;
    trackFile(id);
    await callPost({ id, entries: [{ idx: 0, source: 'first' }], skipTermAnalysis: true });
    await ctx.whenImportSettled(id);
    const reply = fakeReply();
    await postHandler()({ body: { id, entries: [{ idx: 0, source: 'second' }] } }, reply);
    expect(reply.status).toBe(409);
    expect(reply.payload.error).toBe('task already exists');
    expect(reply.payload.id).toBe(id);
  });

  it('derives global glossary terms into the task during background term phase', async () => {
    const id = `imp-terms-${Date.now()}`;
    trackFile(id);
    const db = storage.db as any;
    db.prepare(`INSERT OR IGNORE INTO glossary (term, kind, target, task_id, retranslate, count, created_at, normalized_key) VALUES (?,?,?,?,?,?,?,?)`)
      .run('alpha term', 'candidate', '阿尔法', '', 0, 1, Date.now(), 'alpha term');
    const entries = [0, 1, 2].map((i) => ({ idx: i, source: `Machine learning model ${i} training pipeline` }));
    await callPost({ id, entries }); // 不带 skipTerm：走后台术语阶段
    await ctx.whenImportSettled(id);
    expect(db.prepare('SELECT status FROM tasks WHERE id=?').get(id).status).toBe('pending');
    const derived = db.prepare('SELECT target FROM glossary WHERE term=? AND task_id=?').get('alpha term', id);
    expect(derived?.target).toBe('阿尔法');
  });

  it('queue-service enqueueAll batch-inserts in one go and ignores duplicates', () => {
    const db = storage.db as any;
    const q = createQueueService(db);
    const entries = Array.from({ length: 2000 }, (_, i) => ({ idx: i, sourceHash: `hash-${i}` }));
    const t0 = Date.now();
    q.enqueueAll('queue-batch-task', entries);
    q.enqueueAll('queue-batch-task', entries); // 重复入队应被 IGNORE
    expect(Date.now() - t0).toBeLessThan(5000);
    expect(db.prepare('SELECT COUNT(*) c FROM queue WHERE task_id=?').get('queue-batch-task').c).toBe(2000);
    expect(db.prepare("SELECT COUNT(*) c FROM queue WHERE task_id=? AND status='pending'").get('queue-batch-task').c).toBe(2000);
  });

  it('auto-generates glossary terms on import with a scale-based cap and broadcasts task-term-done', async () => {
    const id = `imp-term-auto-${Date.now()}`;
    trackFile(id);
    const db = storage.db as any;
    // 2000 条词条、150 个候选术语各出现约 13 次：上限 = max(50, ceil(2000/20)) = 100（旧 slice(0,50) 将是 50）
    const makeTerm = (i: number) =>
      'Term' + String.fromCharCode(97 + (i % 26)) + String.fromCharCode(97 + (Math.floor(i / 26) % 26)) + 'x';
    const entries = Array.from({ length: 2000 }, (_, i) => ({
      idx: i,
      source: `entry ${i} mentions ${makeTerm(i % 150)} here`,
    }));
    await callPost({ id, entries }); // 无 target、未 skip：必须自动生成术语，无需前端手动触发
    await ctx.whenImportSettled(id);

    expect(db.prepare('SELECT status FROM tasks WHERE id=?').get(id).status).toBe('pending');
    const glossaryCount = db.prepare("SELECT COUNT(*) c FROM glossary WHERE task_id=? AND term LIKE 'Term%'").get(id).c;
    expect(glossaryCount).toBe(100);

    const doneMsg = wsMessages.find((m) => m.type === 'task-term-done' && m.id === id);
    expect(doneMsg).toBeTruthy();
    expect(doneMsg.terms).toBe(100);

    const ckpt = JSON.parse(db.prepare('SELECT data FROM checkpoint WHERE task_id=?').get(id).data);
    expect(ckpt.terms).toBe(100);
    expect(ckpt.termSkipped).toBe(false);
    expect(ckpt.termsError).toBeUndefined();

    const importedMsg = wsMessages.find((m) => m.type === 'task-imported' && m.id === id);
    expect(importedMsg.termSkipped).toBe(false);
    expect(importedMsg.terms).toBe(100);
  });

  it('broadcasts task-term-done with terms=0 when no candidates are extracted (not skipped, just empty)', async () => {
    const id = `imp-term-empty-${Date.now()}`;
    trackFile(id);
    const db = storage.db as any;
    const entries = [0, 1, 2].map((i) => ({ idx: i, source: `plain lowercase entry ${i}` }));
    await callPost({ id, entries });
    await ctx.whenImportSettled(id);

    expect(db.prepare('SELECT status FROM tasks WHERE id=?').get(id).status).toBe('pending');
    const doneMsg = wsMessages.find((m) => m.type === 'task-term-done' && m.id === id);
    expect(doneMsg).toBeTruthy();
    expect(doneMsg.terms).toBe(0);
    const ckpt = JSON.parse(db.prepare('SELECT data FROM checkpoint WHERE task_id=?').get(id).data);
    expect(ckpt.terms).toBe(0);
    expect(ckpt.termSkipped).toBe(false);
  });

  it('marks termSkipped in checkpoint and task-imported when skipTermAnalysis is set', async () => {
    const id = `imp-term-skip-${Date.now()}`;
    trackFile(id);
    const db = storage.db as any;
    const entries = [0, 1].map((i) => ({ idx: i, source: `Zephyr flies ${i}` }));
    await callPost({ id, entries, skipTermAnalysis: true });
    await ctx.whenImportSettled(id);

    const ckpt = JSON.parse(db.prepare('SELECT data FROM checkpoint WHERE task_id=?').get(id).data);
    expect(ckpt.termSkipped).toBe(true);
    expect(ckpt.terms).toBe(0);
    expect(wsMessages.some((m) => m.type === 'task-term-done' && m.id === id)).toBe(false);
    const importedMsg = wsMessages.find((m) => m.type === 'task-imported' && m.id === id);
    expect(importedMsg.termSkipped).toBe(true);
  });

  it('term extraction failure is recorded and broadcast but does not fail the import', async () => {
    const id = `imp-term-fail-${Date.now()}`;
    trackFile(id);
    const db = storage.db as any;
    // 令术语阶段的 glossary 查询必然失败（表不存在），验证失败被独立捕获而非拖垮导入
    db.exec('ALTER TABLE glossary RENAME TO glossary_gone');
    try {
      const entries = [0, 1, 2].map((i) => ({ idx: i, source: 'Zephyr flies over the harbor' }));
      await callPost({ id, entries });
      await ctx.whenImportSettled(id);

      // 导入本身成功完成（status=pending、ledger 已写入），仅术语缺失
      expect(db.prepare('SELECT status FROM tasks WHERE id=?').get(id).status).toBe('pending');
      expect(db.prepare('SELECT COUNT(*) c FROM ledger WHERE task_id=?').get(id).c).toBe(3);
      expect(wsMessages.some((m) => m.type === 'task-import-error' && m.id === id)).toBe(false);

      const errMsg = wsMessages.find((m) => m.type === 'task-term-error' && m.id === id);
      expect(errMsg).toBeTruthy();
      expect(typeof errMsg.error).toBe('string');
      expect(errMsg.error.length).toBeGreaterThan(0);

      const ckpt = JSON.parse(db.prepare('SELECT data FROM checkpoint WHERE task_id=?').get(id).data);
      expect(ckpt.stage).toBe('done');
      expect(typeof ckpt.termsError).toBe('string');
      expect(ckpt.termsError.length).toBeGreaterThan(0);
      expect(ckpt.terms).toBe(0);

      const importedMsg = wsMessages.find((m) => m.type === 'task-imported' && m.id === id);
      expect(importedMsg.termsError).toBe(ckpt.termsError);
    } finally {
      db.exec('ALTER TABLE glossary_gone RENAME TO glossary');
    }
  });

  it('marks pure-number/code entries as no-translation: not queued, counted separately, exported as-is', async () => {
    const id = `imp-notrans-${Date.now()}`;
    trackFile(id);
    const db = storage.db as any;
    const numericSources = ['42', '-3.14', '1,234', '50%', '2024-01-15', '1-2-3', '00123'];
    const normalSources = ['hello world', 'translate me please', 'another normal entry'];
    const entries = [...numericSources, ...normalSources].map((source, idx) => ({ idx, source }));
    await callPost({ id, entries, skipTermAnalysis: true });
    await ctx.whenImportSettled(id);

    // 状态落点：channel=no-translation、ok=1、target=原文；未入队
    const ntRows = db.prepare("SELECT idx, source, target, ok FROM ledger WHERE task_id=? AND channel='no-translation' ORDER BY idx").all(id);
    expect(ntRows.length).toBe(7);
    expect(ntRows.map((r: any) => r.target)).toEqual(numericSources);
    expect(ntRows.every((r: any) => r.ok === 1)).toBe(true);
    expect(db.prepare("SELECT COUNT(*) c FROM queue WHERE task_id=? AND status='pending'").get(id).c).toBe(3);
    expect(db.prepare('SELECT status FROM tasks WHERE id=?').get(id).status).toBe('pending');

    // 统计/进度单独计数：checkpoint、导入广播、progress 端点
    const ckpt = JSON.parse(db.prepare('SELECT data FROM checkpoint WHERE task_id=?').get(id).data);
    expect(ckpt.noTranslation).toBe(7);
    expect(ckpt.pending).toBe(3);
    const importedMsg = wsMessages.find((m) => m.type === 'task-imported' && m.id === id);
    expect(importedMsg.noTranslation).toBe(7);

    const progressHandler = handlers.get('GET /tasks/:id/progress');
    const progress = await progressHandler({ params: { id } }, fakeReply());
    expect(progress.noTranslation).toBe(7);
    expect(progress.done).toBe(7);
    expect(progress.total).toBe(10);

    // 导出语义一致：纯数字条目以 target=原文导出，未完成条目不导出
    const exportHandler = handlers.get('GET /tasks/:id/export');
    const exported = await exportHandler({ params: { id } }, fakeReply());
    const exportedByIdx = new Map(exported.map((r: any) => [r.idx, r]));
    for (let i = 0; i < numericSources.length; i++) {
      expect(exportedByIdx.get(i)?.target).toBe(numericSources[i]);
      expect(exportedByIdx.get(i)?.channel).toBe('no-translation');
    }
    expect(exportedByIdx.has(7)).toBe(false);
    expect(exportedByIdx.has(8)).toBe(false);
    expect(exportedByIdx.has(9)).toBe(false);
    try { unlinkSync(join(process.cwd(), 'data', 'output', `${id}.json`)); } catch {}
  });

  it('all-numeric import completes as done with an empty queue', async () => {
    const id = `imp-notrans-all-${Date.now()}`;
    trackFile(id);
    const db = storage.db as any;
    const entries = ['100', '2.5%', '1,000'].map((source, idx) => ({ idx, source }));
    await callPost({ id, entries, skipTermAnalysis: true });
    await ctx.whenImportSettled(id);

    expect(db.prepare('SELECT status FROM tasks WHERE id=?').get(id).status).toBe('done');
    expect(db.prepare('SELECT COUNT(*) c FROM queue WHERE task_id=?').get(id).c).toBe(0);
    expect(db.prepare("SELECT COUNT(*) c FROM ledger WHERE task_id=? AND channel='no-translation' AND ok=1").get(id).c).toBe(3);
    const ckpt = JSON.parse(db.prepare('SELECT data FROM checkpoint WHERE task_id=?').get(id).data);
    expect(ckpt.noTranslation).toBe(3);
    expect(ckpt.pending).toBe(0);
  });

  it('queue-service enqueueAll skips no-translation entries when source is provided', () => {
    const db = storage.db as any;
    const q = createQueueService(db);
    q.enqueueAll('queue-notrans-task', [
      { idx: 0, sourceHash: 'h0', source: '42' },
      { idx: 1, sourceHash: 'h1', source: 'hello world' },
      { idx: 2, sourceHash: 'h2', source: '1-2-3' },
      { idx: 3, sourceHash: 'h3' }, // 未提供 source：旧调用方行为不变，仍入队
    ]);
    const idxs = db.prepare('SELECT idx FROM queue WHERE task_id=? ORDER BY idx').all('queue-notrans-task').map((r: any) => r.idx);
    expect(idxs).toEqual([1, 3]);
  });
});
