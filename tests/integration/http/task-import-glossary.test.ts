import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { mkdtempSync, rmSync, existsSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createFakeTaskImportHarness, fakeReply, loginToken, authHeaders, type FakeTaskImportHarness } from '../../helpers/test-app.js';
import { buildServer } from '../../../src/runtime/daemon/server.js';

describe('glossary deletion and pagination (async task import)', () => {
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
    await vi.waitFor(() => {
      expect(db.prepare("SELECT COUNT(*) c FROM ledger WHERE task_id=? AND state='needs_retranslate'").get(id).c).toBe(2);
    }, { timeout: 15000, interval: 50 });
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
});
