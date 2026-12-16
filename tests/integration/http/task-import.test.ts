import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { mkdtempSync, rmSync, existsSync, unlinkSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createFakeTaskImportHarness, fakeReply, loginToken, authHeaders, type FakeTaskImportHarness } from '../../helpers/test-app.js';
import { buildServer } from '../../../src/runtime/daemon/server.js';
import { createQueueService } from '../../../src/application/queue/queue-service.js';

describe('async task import (POST /tasks)', () => {
  let h: FakeTaskImportHarness;
  let storage: FakeTaskImportHarness['storage'];
  let ctx: FakeTaskImportHarness['ctx'];
  let handlers: FakeTaskImportHarness['handlers'];
  let wsMessages: any[];
  const trackFile = (id: string) => h.trackFile(id);
  const callPost = (body: any) => h.callPost(body);
  const postHandler = () => handlers.get('POST /tasks');
  const runHandler = () => handlers.get('POST /tasks/:id/run');

  beforeAll(() => {
    h = createFakeTaskImportHarness();
    storage = h.storage;
    ctx = h.ctx;
    handlers = h.handlers;
    wsMessages = h.wsMessages;
  });

  afterAll(() => h.cleanup());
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
    expect(db.prepare("SELECT COUNT(*) c FROM ledger WHERE task_id=? AND state='translated' AND origin='imported'").get(id).c).toBe(3);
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
      .run('alpha term', 'fixed', '阿尔法', '', 0, 1, Date.now(), 'alpha term');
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

    // 状态落点：state='no_translation'、target=原文、origin 不写 no-translation（纯溯源）；未入队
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
    const exportReply = fakeReply();
    await exportHandler({ params: { id } }, exportReply);
    // 映射导出改为流式写盘后经 reply.send(文件流)：读 payload 流还原 JSON 文本
    const exportedText = exportReply.payload && typeof exportReply.payload.on === 'function'
      ? await new Promise<string>((res, rej) => { let s = ''; exportReply.payload.on('data', (c: any) => { s += String(c); }); exportReply.payload.on('end', () => res(s)); exportReply.payload.on('error', rej); })
      : String(exportReply.payload ?? '');
    const exported = JSON.parse(exportedText);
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
      "INSERT INTO glossary (term, kind, target, task_id, retranslate, count, created_at, normalized_key) VALUES ('SomeTerm','keep',NULL,?,0,3,?,'someterm')",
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
    // 全局术语：PresentTerm 在文本中以完全相同大小写出现；AbsentTerm 不出现；Appear 仅是 Apples 的子串（非词元），不应误派生
    db.prepare("INSERT OR IGNORE INTO glossary (term, kind, target, task_id, retranslate, count, created_at, normalized_key) VALUES ('PresentTerm','fixed','已出现术语','',0,1,?,'presentterm')").run(Date.now());
    db.prepare("INSERT OR IGNORE INTO glossary (term, kind, target, task_id, retranslate, count, created_at, normalized_key) VALUES ('AbsentTerm','fixed','未出现术语','',0,1,?,'absentterm')").run(Date.now());
    db.prepare("INSERT OR IGNORE INTO glossary (term, kind, target, task_id, retranslate, count, created_at, normalized_key) VALUES ('Appear','fixed','子串','',0,1,?,'appear')").run(Date.now());
    const entries = Array.from({ length: 30 }, (_, i) => ({ idx: i, source: `the PresentTerm and Apples occupy entry ${i}` }));
    await callPost({ id, entries });
    await ctx.whenImportSettled(id);
    const terms = db.prepare('SELECT term FROM glossary WHERE task_id=?').all(id).map((r: any) => r.term);
    expect(terms).toContain('PresentTerm');
    expect(terms).not.toContain('AbsentTerm');
    expect(terms).not.toContain('Appear');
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
    let delta = '';
    await vi.waitFor(() => {
      if (existsSync(logPath)) {
        const buf = readFileSync(logPath);
        if (buf.length >= offsetBefore) delta = buf.subarray(offsetBefore).toString('utf-8');
      }
      expect(delta.includes('task import accepted') && delta.includes('term extraction started')).toBe(true);
    }, { timeout: 10000, interval: 50 });
    expect(delta).toContain('task import accepted');
    expect(delta).toContain('term extraction started');
    expect(delta).toContain(id);
  });
});
