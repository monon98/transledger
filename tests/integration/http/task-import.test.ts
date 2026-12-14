import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, rmSync, existsSync, mkdirSync, unlinkSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createStorage } from '../../../src/infrastructure/storage/storage.js';
import { registerRoutes, type RouteContext } from '../../../src/presentation/http/routes.js';
import { createQueueService } from '../../../src/application/queue/queue-service.js';
import { buildServer } from '../../../src/runtime/daemon/server.js';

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

async function loginToken(app: any): Promise<string> {
  const res = await app.inject({ method: 'POST', url: '/auth/login', payload: { username: 'admin', password: 'admin' } });
  expect(res.statusCode).toBe(200);
  const body = JSON.parse(res.payload);
  expect(body.token).toBeTruthy();
  expect(body.token).toHaveLength(64);
  return body.token;
}

function authHeaders(token: string) {
  return { authorization: `Bearer ${token}` };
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
    expect(db.prepare("SELECT COUNT(*) c FROM ledger WHERE task_id=? AND state='translated' AND channel='imported'").get(id).c).toBe(3);
    expect(db.prepare('SELECT COUNT(*) c FROM queue WHERE task_id=?').get(id).c).toBe(0);
  });

  it('ordinary JSON import preserves shape on export (array objects, string array, map)', async () => {
    const skeleton1 = '[\n  {\n    "source": "Cat",\n    "target": "猫",\n    "note": "n"\n  },\n  {\n    "source": "Dog"\n  }\n]';
    const id1 = `imp-shape-arr-${Date.now()}`;
    await callPost({ id: id1, entries: [{ idx: 0, source: 'Cat', target: '猫' }, { idx: 1, source: 'Dog', target: '狗' }], fileName: 'arr.json', jsonSkeleton: skeleton1, jsonKind: 'json-array' });
    await ctx.whenImportSettled(id1);
    const exportHandler = handlers.get('GET /tasks/:id/export');
    const res1 = await exportHandler({ params: { id: id1 } }, fakeReply());
    const text1 = typeof res1?.payload === 'string' ? res1.payload : JSON.stringify(res1?.payload ?? res1);
    expect(text1).toContain('"note": "n"');
    expect(text1).toContain('"source": "Dog"');
    expect(text1).toContain('"target": "狗"');
    expect(text1).not.toContain('"Dog":');
    const id2 = `imp-shape-str-${Date.now()}`;
    await callPost({ id: id2, entries: [{ idx: 0, source: 'Cat', target: '猫' }, { idx: 1, source: 'Dog', target: '狗' }], fileName: 'str.json', jsonSkeleton: '["Cat", "Dog"]', jsonKind: 'json-array' });
    await ctx.whenImportSettled(id2);
    const res2 = await exportHandler({ params: { id: id2 } }, fakeReply());
    expect(JSON.parse(typeof res2?.payload === 'string' ? res2.payload : JSON.stringify(res2?.payload ?? res2))).toEqual(['猫', '狗']);
    const id3 = `imp-shape-map-${Date.now()}`;
    await callPost({ id: id3, entries: [{ idx: 0, source: 'Cat', target: '猫' }], fileName: 'map.json', jsonSkeleton: '{"Cat": "旧译"}', jsonKind: 'json-map' });
    await ctx.whenImportSettled(id3);
    const res3 = await exportHandler({ params: { id: id3 } }, fakeReply());
    expect(JSON.parse(typeof res3?.payload === 'string' ? res3.payload : JSON.stringify(res3?.payload ?? res3))).toEqual({ Cat: '猫' });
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
    const entries = [0, 1, 2].map((i) => ({ idx: i, source: `alpha term model ${i} training pipeline` }));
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

    // 状态落点：state='no_translation'、target=原文、channel 不写 no-translation（纯溯源）；未入队
    const ntRows = db.prepare("SELECT idx, source, target, state FROM ledger WHERE task_id=? AND state='no_translation' ORDER BY idx").all(id);
    expect(ntRows.length).toBe(7);
    expect(ntRows.map((r: any) => r.target)).toEqual(numericSources);
    expect(ntRows.every((r: any) => r.state === 'no_translation')).toBe(true);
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

    // 导出语义一致：{原文: 译文} 映射，纯数字条目译文=原文导出，未完成条目不导出
    const exportHandler = handlers.get('GET /tasks/:id/export');
    const exported = await exportHandler({ params: { id } }, fakeReply());
    expect(Array.isArray(exported)).toBe(false);
    for (let i = 0; i < numericSources.length; i++) {
      expect(exported[numericSources[i]]).toBe(numericSources[i]);
    }
    expect(exported[entries[7].source]).toBeUndefined();
    expect(exported[entries[8].source]).toBeUndefined();
    expect(exported[entries[9].source]).toBeUndefined();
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
    expect(db.prepare("SELECT COUNT(*) c FROM ledger WHERE task_id=? AND state='no_translation'").get(id).c).toBe(3);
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

  it('blocks /run when term analysis is incomplete and allows it after term re-extraction', async () => {
    const id = `imp-term-gate-${Date.now()}`;
    trackFile(id);
    const db = storage.db as any;
    const entries = Array.from({ length: 60 }, (_, i) => ({
      idx: i,
      source: `DeepSeek database migration guide section ${i} explains DeepSeek database`,
    }));
    await callPost({ id, entries, skipTermAnalysis: true });
    await ctx.whenImportSettled(id);

    // 模拟术语分析未完成（存量任务：无 checkpoint、无术语行）
    db.prepare('DELETE FROM checkpoint WHERE task_id=?').run(id);
    db.prepare('DELETE FROM glossary WHERE task_id=?').run(id);
    const progressHandler = handlers.get('GET /tasks/:id/progress');
    const before = await progressHandler({ params: { id } }, fakeReply());
    expect(before.terms.complete).toBe(false);

    const blocked = await runHandler()({ params: { id }, body: {} }, fakeReply());
    expect(blocked.ok).toBe(false);
    expect(blocked.error).toBe('terms-not-ready');

    // 重新术语分析后状态变为完成（不实际调用 /run 成功路径，避免启动真实翻译循环）
    const extractHandler = handlers.get('POST /tasks/:id/terms/extract');
    const ext = await extractHandler({ params: { id } }, fakeReply());
    expect(ext.ok).toBe(true);
    expect(ext.terms).toBeGreaterThan(0);

    const ckpt = JSON.parse(db.prepare('SELECT data FROM checkpoint WHERE task_id=?').get(id).data);
    expect(ckpt.terms).toBe(ext.terms);
    expect(ckpt.termSkipped).toBe(false);

    const after = await progressHandler({ params: { id } }, fakeReply());
    expect(after.terms.complete).toBe(true);
    expect(after.terms.terms).toBe(ext.terms);
  });

  it('treats tasks without a completed checkpoint as term analysis incomplete', async () => {
    const id = `imp-term-nockpt-${Date.now()}`;
    trackFile(id);
    const db = storage.db as any;
    await callPost({ id, entries: [{ idx: 0, source: 'entry text' }], skipTermAnalysis: true });
    await ctx.whenImportSettled(id);
    db.prepare('DELETE FROM checkpoint WHERE task_id=?').run(id);
    db.prepare('DELETE FROM glossary WHERE task_id=?').run(id);
    db.prepare(
      "INSERT INTO glossary (term, kind, target, task_id, retranslate, count, created_at, normalized_key) VALUES ('SomeTerm','candidate',NULL,?,0,3,?,'someterm')",
    ).run(id, Date.now());
    const progressHandler = handlers.get('GET /tasks/:id/progress');
    const prog = await progressHandler({ params: { id } }, fakeReply());
    expect(prog.terms.complete).toBe(false);
    expect(prog.terms.terms).toBe(0);
  });

  it('derives only global glossary terms that actually appear in the task text', async () => {
    const id = `imp-global-derive-${Date.now()}`;
    trackFile(id);
    const db = storage.db as any;
    // 全局术语：PresentTerm 在文本中以小写词元出现；AbsentTerm 不出现；Appear 仅是 Apples 的子串（非词元），不应误派生
    db.prepare("INSERT OR IGNORE INTO glossary (term, kind, target, task_id, retranslate, count, created_at, normalized_key) VALUES ('PresentTerm','fixed','已出现术语','',0,1,?,'presentterm')").run(Date.now());
    db.prepare("INSERT OR IGNORE INTO glossary (term, kind, target, task_id, retranslate, count, created_at, normalized_key) VALUES ('AbsentTerm','fixed','未出现术语','',0,1,?,'absentterm')").run(Date.now());
    db.prepare("INSERT OR IGNORE INTO glossary (term, kind, target, task_id, retranslate, count, created_at, normalized_key) VALUES ('Appear','fixed','子串','',0,1,?,'appear')").run(Date.now());
    const entries = Array.from({ length: 30 }, (_, i) => ({ idx: i, source: `the presentterm and Apples occupy entry ${i}` }));
    await callPost({ id, entries });
    await ctx.whenImportSettled(id);
    const terms = db.prepare('SELECT term FROM glossary WHERE task_id=?').all(id).map((r: any) => r.term);
    expect(terms).toContain('PresentTerm');
    expect(terms).not.toContain('AbsentTerm');
    expect(terms).not.toContain('Appear');
  });

  it('inherits glossary and supplements term analysis when creating from a base task', async () => {
    const baseId = `imp-base-${Date.now()}`;
    const id = `imp-from-base-${Date.now()}`;
    trackFile(baseId);
    trackFile(id);
    const db = storage.db as any;
    const baseEntries = [0, 1, 2].map((i) => ({ idx: i, source: i === 0 ? 'base entry 0 InheritedKeep' : `base entry ${i} Zephyr`, target: `基译 ${i}` }));
    await callPost({ id: baseId, entries: baseEntries, skipTermAnalysis: true });
    await ctx.whenImportSettled(baseId);
    db.prepare("INSERT OR IGNORE INTO glossary (term, kind, target, task_id, retranslate, count, created_at, normalized_key) VALUES ('InheritedTerm','fixed','继承术语',?,0,5,?,'inheritedterm')").run(baseId, Date.now());
    db.prepare("INSERT OR IGNORE INTO glossary (term, kind, target, task_id, retranslate, count, created_at, normalized_key) VALUES ('InheritedKeep','keep',NULL,?,0,2,?,'inheritedkeep')").run(baseId, Date.now());
    // 基任务条目重译标记应透传到复用行，而不是清零（idx0 待重译、idx1 已重译）
    db.prepare("UPDATE ledger SET state='needs_retranslate', state_reason='term' WHERE task_id=? AND idx=0").run(baseId);
    db.prepare("UPDATE ledger SET state='retranslated', state_reason='reused' WHERE task_id=? AND idx=1").run(baseId);
    // 基任务原词条状态：翻译节点/次数/耗时与历史版本应透传到复用行
    db.prepare("UPDATE ledger SET node_id='bing', attempts=2, duration_ms=1234 WHERE task_id=? AND idx=0").run(baseId);
    db.prepare("INSERT INTO entry_versions (task_id, idx, target, node_id, selected, created_at) VALUES (?,0,'基译 0','bing',1,978307200000)").run(baseId);

    const entries = [0, 1, 2].map((i) => ({ idx: i, source: i === 0 ? 'base entry 0 InheritedKeep' : `base entry ${i} Zephyr` }));
    await callPost({ id, entries, baseTaskId: baseId });
    await ctx.whenImportSettled(id);

    const terms = db.prepare('SELECT term, target FROM glossary WHERE task_id=? ORDER BY term').all(id);
    // 继承基任务术语行 + 对新文本补跑一轮提取：继承项必须在，补充候选可多不可少
    expect(terms.map((r: any) => r.term)).toEqual(expect.arrayContaining(['InheritedKeep', 'InheritedTerm']));
    expect(terms.find((r: any) => r.term === 'InheritedTerm')?.target).toBe('继承术语');
    const ckpt = JSON.parse(db.prepare('SELECT data FROM checkpoint WHERE task_id=?').get(id).data);
    expect(ckpt.termSkipped).toBe(false);
    expect(ckpt.terms).toBeGreaterThanOrEqual(2);
    // 增量复用仍生效：相同 source_hash 的条目复用基任务译文
    const reused = db.prepare("SELECT COUNT(*) c FROM ledger WHERE task_id=? AND channel='reused'").get(id).c;
    expect(reused).toBe(3);
    // 复用行须带原文（检查翻译/导出按原文展示，否则原文为空）
    const reusedRow0 = db.prepare("SELECT source, node_id, attempts, duration_ms FROM ledger WHERE task_id=? AND idx=0").get(id);
    expect(reusedRow0.source).toBe('base entry 0 InheritedKeep');
    // 原词条状态透传：翻译节点/次数/耗时与历史版本一并继承
    expect(reusedRow0.node_id).toBe('bing');
    expect(reusedRow0.attempts).toBe(2);
    expect(reusedRow0.duration_ms).toBe(1234);
    const copiedVers = db.prepare('SELECT target, node_id, selected FROM entry_versions WHERE task_id=? AND idx=0').all(id);
    expect(copiedVers.length).toBe(1);
    expect(copiedVers[0].node_id).toBe('bing');
    // 重译标记透传：retranslate/retranslated 与基任务一致，无标记条目保持 0
    // idx0 原文含 keep 术语 InheritedKeep 而译文缺失，导入自动全量校验判术语门禁失败，维持 needs_retranslate/term
    const r0 = db.prepare('SELECT state, state_reason FROM ledger WHERE task_id=? AND idx=0').get(id);
    expect(r0.state).toBe('needs_retranslate');
    expect(r0.state_reason).toBe('term');
    const r1 = db.prepare('SELECT state, state_reason FROM ledger WHERE task_id=? AND idx=1').get(id);
    expect(r1.state).toBe('retranslated');
    expect(r1.state_reason).toBe('reused');
    const r2 = db.prepare('SELECT state, state_reason FROM ledger WHERE task_id=? AND idx=2').get(id);
    expect(r2.state).toBe('translated');
    expect(r2.state_reason).toBeNull();
    // 重译标记端点给复用词条补 queue 行（此前无 queue 行则 UPDATE 0 行、/run 直接停止）
    const markedHandler = handlers.get('POST /tasks/:id/retranslate-marked');
    const markedRes = await markedHandler({ params: { id } }, fakeReply());
    expect(markedRes.ok).toBe(true);
    const q0 = db.prepare("SELECT status, avoid_node FROM queue WHERE task_id=? AND idx=0").get(id);
    expect(q0?.status).toBe('pending');
    expect(q0?.avoid_node).toBe('bing');
  });

  it('reuses translations from a legacy base task without manifest (unknown format wildcard)', async () => {
    const baseId = `imp-legacy-base-${Date.now()}`;
    const id = `imp-legacy-from-${Date.now()}`;
    trackFile(baseId);
    trackFile(id);
    const db = storage.db as any;
    const baseEntries = [0, 1, 2].map((i) => ({ idx: i, source: `legacy txt entry ${i} Orb`, target: `旧译 ${i}` }));
    await callPost({ id: baseId, format: 'txt', entries: baseEntries, skipTermAnalysis: true });
    await ctx.whenImportSettled(baseId);
    // 模拟存量基任务：删掉 data/tasks/<base> 目录（无 manifest.json 也无 .rvpacker.json sidecar）
    rmSync(join(process.cwd(), 'data', 'tasks', baseId), { recursive: true, force: true });

    const entries = [0, 1, 2, 3].map((i) => ({ idx: i, source: i < 3 ? `legacy txt entry ${i} Orb` : 'brand new entry Wisp' }));
    await callPost({ id, format: 'txt', entries, baseTaskId: baseId, skipTermAnalysis: true });
    await ctx.whenImportSettled(id);

    // 基任务格式未知时通配放行：source_hash 精确命中的 3 条应复用带入（旧「默认仅 json」行为下 txt 复用全灭）
    const reused = db.prepare("SELECT COUNT(*) c FROM ledger WHERE task_id=? AND channel='reused'").get(id).c;
    expect(reused).toBe(3);
    const row0 = db.prepare("SELECT target, state FROM ledger WHERE task_id=? AND idx=0").get(id);
    expect(row0.target).toBe('旧译 0');
    expect(row0.state).toBe('translated');
  });

  it('async glossary delete marks affected entries in the background', { timeout: 20000 }, async () => {
    const id = `imp-del-async-${Date.now()}`;
    trackFile(id);
    const db = storage.db as any;
    const entries = [0, 1].map((i) => ({ idx: i, source: `fixedterm entry ${i}` }));
    await callPost({ id, entries, skipTermAnalysis: true });
    await ctx.whenImportSettled(id);
    // 设计§3：未译(untranslated)条目置重译不变；先置为已译，删除术语才应标记 needs_retranslate
    db.prepare("UPDATE ledger SET state='translated', target='译文' || idx WHERE task_id=?").run(id);
    db.prepare("INSERT OR IGNORE INTO glossary (term, kind, target, task_id, retranslate, count, created_at, normalized_key) VALUES ('FixedTerm','fixed','固定译','',0,1,?,'fixedterm')").run(Date.now());
    const delHandler = handlers.get('DELETE /glossary/:term');
    const res = await delHandler({ params: { term: 'FixedTerm' }, query: { taskId: id, retranslateAffected: '1', async: '1' }, body: {} }, fakeReply());
    expect(res.ok).toBe(true);
    expect(res.async).toBe(true);
    // 术语行已同步删除，后台标记稍后完成（轮询等待）
    expect(db.prepare("SELECT COUNT(*) c FROM glossary WHERE term='FixedTerm' AND task_id=?").get(id).c).toBe(0);
    const deadline = Date.now() + 15000;
    let marked = 0;
    while (Date.now() < deadline) {
      marked = db.prepare("SELECT COUNT(*) c FROM ledger WHERE task_id=? AND state='needs_retranslate'").get(id).c;
      if (marked === 2) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(marked).toBe(2);
  });

  it('deleting a keep term resets auto-kept entries to needs_retranslate without changing targets', async () => {
    const id = `imp-del-keep-${Date.now()}`;
    trackFile(id);
    const db = storage.db as any;
    const entries = [0, 1, 2, 3].map((i) => ({ idx: i, source: `ZephyrKeepDel entry ${i}` }));
    await callPost({ id, entries, skipTermAnalysis: true });
    await ctx.whenImportSettled(id);
    db.prepare("INSERT OR IGNORE INTO glossary (term, kind, target, task_id, retranslate, count, created_at, normalized_key) VALUES ('ZephyrKeepDel','keep',NULL,'',0,1,?,'zephyrkeepdel')").run(Date.now());
    db.prepare("UPDATE ledger SET state='kept_original', state_reason='keep_original', target=source WHERE task_id=? AND idx IN (0,1)").run(id);
    db.prepare("UPDATE ledger SET state='kept_original', state_reason='manual_keep', target=source WHERE task_id=? AND idx=2").run(id);
    db.prepare("UPDATE ledger SET state='translated', target='泽斐尔条目' WHERE task_id=? AND idx=3").run(id);
    const delHandler = handlers.get('DELETE /glossary/:term');
    const res = await delHandler({ params: { term: 'ZephyrKeepDel' }, query: {}, body: {} }, fakeReply());
    expect(res.ok).toBe(true);
    expect(res.resetKept).toBe(2);
    const rows = db.prepare("SELECT idx,state,state_reason,target FROM ledger WHERE task_id=? ORDER BY idx").all(id);
    expect(rows[0]).toMatchObject({ state: 'needs_retranslate', state_reason: 'glossary', target: 'ZephyrKeepDel entry 0' });
    expect(rows[1]).toMatchObject({ state: 'needs_retranslate', state_reason: 'glossary', target: 'ZephyrKeepDel entry 1' });
    expect(rows[2]).toMatchObject({ state: 'kept_original', state_reason: 'manual_keep' });
    expect(rows[3]).toMatchObject({ state: 'translated', target: '泽斐尔条目' });
    const q = db.prepare("SELECT COUNT(*) c FROM queue WHERE task_id=? AND status='pending' AND idx IN (0,1)").get(id).c;
    expect(q).toBe(2);
  });

  it('glossary pagination slices pages and batch-delete removes low-count candidates only', async () => {
    const id = `imp-gloss-page-${Date.now()}`;
    trackFile(id);
    const db = storage.db as any;
    const entries = [{ idx: 0, source: 'pagination entry' }];
    await callPost({ id, entries, skipTermAnalysis: true });
    await ctx.whenImportSettled(id);
    const ins = db.prepare('INSERT OR IGNORE INTO glossary (term, kind, target, task_id, retranslate, count, created_at, normalized_key) VALUES (?,?,?,?,0,?,978307200000,?)');
    ins.run('LowFive', 'candidate', '', id, 5, 'lowfive');
    ins.run('LowTen', 'candidate', '', id, 10, 'lowten');
    ins.run('HighFifty', 'candidate', '', id, 50, 'highfifty');
    ins.run('ManualLow', 'fixed', '手工', id, 3, 'manuallow');
    const getHandler = handlers.get('GET /glossary');
    const page1 = await getHandler({ query: { scope: id, page: '1', pageSize: '2' } });
    expect(page1.total).toBe(4);
    expect(page1.rows.map((r: any) => r.term)).toEqual(['HighFifty', 'LowTen']);
    const page2 = await getHandler({ query: { scope: id, page: '2', pageSize: '2' } });
    expect(page2.rows.map((r: any) => r.term)).toEqual(['LowFive', 'ManualLow']);
    const batch = handlers.get('POST /glossary/batch-delete');
    const res = await batch({ body: { scope: id, maxCount: 20 } });
    expect(res.ok).toBe(true);
    expect(res.deleted).toBe(2);
    const remaining = db.prepare('SELECT term FROM glossary WHERE task_id=? ORDER BY term').all(id).map((r: any) => r.term);
    expect(remaining).toEqual(['HighFifty', 'ManualLow']);
    // 手动加入术语：POST /glossary/:term 对不存在的术语即新建并可指定类型
    const postTerm = handlers.get('POST /glossary/:term');
    const addRes = await postTerm({ params: { term: 'Julia' }, body: { kind: 'keep', target: null, taskId: id } });
    expect(addRes.ok).toBe(true);
    const julia = db.prepare('SELECT kind FROM glossary WHERE term=? AND task_id=?').get('Julia', id);
    expect(julia.kind).toBe('keep');
  });

  it('real Fastify routing: POST /glossary/batch-delete is not captured by /glossary/:term', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ts-route-'));
    const app = await buildServer(join(dir, 'route.db'));
    try {
      const token = await loginToken(app);
      // 经真实路由手动加入一个全局低频候选术语
      const add = await app.inject({ headers: authHeaders(token), method: 'POST', url: '/glossary/LowRoute', payload: { kind: 'candidate' } });
      expect(add.statusCode).toBe(200);
      expect(JSON.parse(add.payload).ok).toBe(true);
      // 批量删除全局 ≤20：应命中静态 batch-delete 路由删除 LowRoute，而不是把 batch-delete 插入为术语
      const del = await app.inject({ headers: authHeaders(token), method: 'POST', url: '/glossary/batch-delete', payload: { scope: 'global', maxCount: 20 } });
      expect(del.statusCode).toBe(200);
      const delBody = JSON.parse(del.payload);
      expect(delBody.ok).toBe(true);
      expect(delBody.deleted).toBeGreaterThanOrEqual(1);
      const page = await app.inject({ headers: authHeaders(token), method: 'GET', url: '/glossary?scope=global&page=1&pageSize=10' });
      const pageBody = JSON.parse(page.payload);
      expect(pageBody.rows.map((r: any) => r.term)).not.toContain('batch-delete');
      expect(pageBody.rows.map((r: any) => r.term)).not.toContain('LowRoute');
    } finally {
      await app.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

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
      const deadline = Date.now() + 5000;
      let ready = false;
      while (Date.now() < deadline) {
        const prog = JSON.parse((await app.inject({ headers: authHeaders(token), method: 'GET', url: `/tasks/${taskId}/progress` })).payload);
        if (prog?.terms?.complete) { ready = true; break; }
        await new Promise((r) => setTimeout(r, 50));
      }
      expect(ready).toBe(true);
      const run = await app.inject({ headers: authHeaders(token), method: 'POST', url: `/tasks/${taskId}/run`, payload: {} });
      expect(JSON.parse(run.payload).ok).toBe(true);
      const after = JSON.parse((await app.inject({ headers: authHeaders(token), method: 'GET', url: '/proxy/settings' })).payload);
      expect(after.pending).toBe(false);
      expect(after.maxParallel).toBe(7);
      // 等待 /run 后台 worker 跑完（纯数字条目无需翻译节点），避免 app.close 后 worker 再写已关闭的 DB
      const deadline2 = Date.now() + 5000;
      while (Date.now() < deadline2) {
        const list = JSON.parse((await app.inject({ headers: authHeaders(token), method: 'GET', url: '/tasks' })).payload);
        const t = Array.isArray(list) ? list.find((x: any) => x.id === taskId) : null;
        if (t && (t.status === 'done' || t.status === 'failed')) break;
        await new Promise((r) => setTimeout(r, 50));
      }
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
    const row = db.prepare('SELECT source, target, channel, state, state_reason FROM ledger WHERE task_id=? AND idx=0').get(id);
    expect(row.target).toBe(row.source);
    expect(row.channel).not.toBe('no-translation');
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
    const res = await handler({ params: { id } }, fakeReply());
    expect(Array.isArray(res)).toBe(false);
    expect(res).toEqual({ 'Hello World': '你好世界', 'Good Morning': '早上好' });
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

  it('import and term extraction write key-behavior logs to daemon.log', async () => {
    const id = `imp-log-${Date.now()}`;
    trackFile(id);
    const logPath = process.env.LOG_PATH ?? join(process.cwd(), 'data', 'daemon.log');
    const offsetBefore = existsSync(logPath) ? statSync(logPath).size : 0;
    const entries = [0, 1, 2].map((i) => ({ idx: i, source: `Zephyr Quantum Leap entry ${i}` }));
    await callPost({ id, entries });
    await ctx.whenImportSettled(id);
    // pino 文件流可能异步落盘，轮询等待关键行为日志出现
    const deadline = Date.now() + 5000;
    let delta = '';
    while (Date.now() < deadline) {
      if (existsSync(logPath)) {
        const buf = readFileSync(logPath);
        if (buf.length >= offsetBefore) delta = buf.subarray(offsetBefore).toString('utf-8');
      }
      if (delta.includes('task import accepted') && delta.includes('term extraction started')) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(delta).toContain('task import accepted');
    expect(delta).toContain('term extraction started');
    expect(delta).toContain(id);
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
      const deadline = Date.now() + 8000;
      let lines: string[] = [];
      while (Date.now() < deadline) {
        // 当天日志可能超过 500 行（端点按时间升序分页）——先取 total 再读最后一页
        const head = await app.inject({ headers: authHeaders(token), method: 'GET', url: `/logs?date=${today}&limit=1&offset=0` });
        const total = JSON.parse(head.payload).total ?? 0;
        const res = await app.inject({ headers: authHeaders(token), method: 'GET', url: `/logs?date=${today}&limit=500&offset=${Math.max(0, total - 500)}` });
        const body = JSON.parse(res.payload);
        lines = Array.isArray(body.lines) ? body.lines : [];
        if (lines.some((l) => l.includes(taskId) && l.includes('task import accepted')) && lines.some((l) => l.includes(taskId) && l.includes('term extraction'))) break;
        await new Promise((r) => setTimeout(r, 100));
      }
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

  it('fresh import auto-runs full validation: dispositions, needs_retranslate and checkpoint summary', async () => {
    const id = `imp-autoval-${Date.now()}`;
    trackFile(id);
    const db = storage.db as any;
    const entries = [
      { idx: 0, source: 'Hello World', target: '你好世界' },
      { idx: 1, source: 'Hello brave new world', target: 'Hello brave new world' },
      { idx: 2, source: '$gold', target: '$gold' },
      { idx: 3, source: 'WOW WOW WOW!', target: 'WOW WOW WOW!' },
      { idx: 4, source: 'Untranslated line here' },
    ];
    await callPost({ id, entries, skipTermAnalysis: true });
    await ctx.whenImportSettled(id);
    const rows = db.prepare('SELECT idx, state, state_reason, error FROM ledger WHERE task_id=? ORDER BY idx').all(id);
    const byIdx = new Map(rows.map((r: any) => [r.idx, r]));
    expect(byIdx.get(0)?.state).toBe('translated');
    expect(byIdx.get(1)).toMatchObject({ state: 'needs_retranslate', state_reason: 'qa' });
    expect(String(byIdx.get(1)?.error ?? '')).toContain('english-residue');
    expect(byIdx.get(2)).toMatchObject({ state: 'no_translation', state_reason: 'code' });
    expect(byIdx.get(3)).toMatchObject({ state: 'kept_original', state_reason: 'keep_original' });
    expect(byIdx.get(4)?.state).toBe('untranslated');
    const ckpt = JSON.parse(db.prepare('SELECT data FROM checkpoint WHERE task_id=?').get(id).data);
    expect(ckpt.pending).toBe(2);
    expect(ckpt.noTranslation).toBe(1);
    expect(ckpt.validation).toMatchObject({ needsRetranslate: 1 });
    expect(ckpt.validation.byDisposition).toMatchObject({ toNoTranslation: 1, toKeptOriginal: 1 });
    const task = db.prepare('SELECT status FROM tasks WHERE id=?').get(id);
    expect(task.status).toBe('pending');
    const audit = db.prepare("SELECT result, meta FROM audit_log WHERE task_id=? AND action='ledger.validate-all' ORDER BY CAST(meta AS TEXT)").all(id);
    expect(audit.length).toBeGreaterThanOrEqual(1);
  });
});
