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
    // 大小写敏感匹配：术语为 FixedTerm，源文须含同样的 FixedTerm
    const entries = [0, 1].map((i) => ({ idx: i, source: `FixedTerm entry ${i}` }));
    await callPost({ id, entries, skipTermAnalysis: true });
    await ctx.whenImportSettled(id);
    // 设计§3：未译(untranslated)条目设为需重译不变；先置为翻译完成，删除术语才应标记 needs_retranslate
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
    // 两态联动：删除任意术语都重置命中已结算词条（含翻译完成 idx3），仅 manual_keep 豁免
    expect(res.resetKept).toBe(3);
    expect(res.reset).toBe(3);
    const rows = db.prepare("SELECT idx,state,state_reason,target FROM ledger WHERE task_id=? ORDER BY idx").all(id);
    expect(rows[0]).toMatchObject({ state: 'needs_retranslate', state_reason: 'glossary', target: 'ZephyrKeepDel entry 0' });
    expect(rows[1]).toMatchObject({ state: 'needs_retranslate', state_reason: 'glossary', target: 'ZephyrKeepDel entry 1' });
    expect(rows[2]).toMatchObject({ state: 'kept_original', state_reason: 'manual_keep' });
    expect(rows[3]).toMatchObject({ state: 'needs_retranslate', state_reason: 'glossary', target: '泽斐尔条目' });
    const q = db.prepare("SELECT COUNT(*) c FROM queue WHERE task_id=? AND status='pending' AND idx IN (0,1,3)").get(id).c;
    expect(q).toBe(3);
  });

  it('glossary create/change/delete resets hit settled entries; unchanged upsert does not', async () => {
    const id = `imp-gloss-link-${Date.now()}`;
    trackFile(id);
    const db = storage.db as any;
    const entries = [0, 1, 2, 3].map((i) => ({ idx: i, source: `LinkTerm entry ${i}` }));
    await callPost({ id, entries, skipTermAnalysis: true });
    await ctx.whenImportSettled(id);
    // 全部设为翻译完成（target 保留译文）；idx3 为人工条目应豁免
    db.prepare("UPDATE ledger SET state='translated', target='译文' || idx WHERE task_id=? AND idx IN (0,1,2)").run(id);
    db.prepare("UPDATE ledger SET state='translated', origin='manual', target='手工译文' WHERE task_id=? AND idx=3").run(id);
    const postTerm = handlers.get('POST /glossary/:term');
    const delHandler = handlers.get('DELETE /glossary/:term');
    const states = () => db.prepare("SELECT idx,state,state_reason FROM ledger WHERE task_id=? ORDER BY idx").all(id);

    // 新增 fixed 术语 → 命中翻译完成条目重置（人工豁免）
    const add = await postTerm({ params: { term: 'LinkTerm' }, body: { kind: 'fixed', target: '链接词', taskId: id } }, fakeReply());
    expect(add.ok).toBe(true);
    expect(add.reset).toBe(3);
    expect(states().map((r: any) => r.state)).toEqual(['needs_retranslate', 'needs_retranslate', 'needs_retranslate', 'translated']);
    expect(states()[0]).toMatchObject({ state_reason: 'glossary' });

    // 完全未变再保存 → 不重置（重置回翻译完成后校验）
    db.prepare("UPDATE ledger SET state='translated', state_reason=NULL WHERE task_id=? AND idx IN (0,1,2)").run(id);
    db.prepare("DELETE FROM queue WHERE task_id=?").run(id);
    const same = await postTerm({ params: { term: 'LinkTerm' }, body: { kind: 'fixed', target: '链接词', taskId: id } }, fakeReply());
    expect(same.reset).toBe(0);
    expect(states().map((r: any) => r.state)).toEqual(['translated', 'translated', 'translated', 'translated']);

    // 修改 fixed 译文 → 重置
    const changed = await postTerm({ params: { term: 'LinkTerm' }, body: { kind: 'fixed', target: '新链接词', taskId: id } }, fakeReply());
    expect(changed.reset).toBe(3);
    expect(states().map((r: any) => r.state)).toEqual(['needs_retranslate', 'needs_retranslate', 'needs_retranslate', 'translated']);

    // 切回 keep → 重置（此时条目已是 needs_retranslate，先恢复为翻译完成再切换）
    db.prepare("UPDATE ledger SET state='translated', state_reason=NULL WHERE task_id=? AND idx IN (0,1,2)").run(id);
    const switched = await postTerm({ params: { term: 'LinkTerm' }, body: { kind: 'keep', taskId: id } }, fakeReply());
    expect(switched.reset).toBe(3);

    // 同步删除（无 async 参数）→ 立即重置并在响应中报告
    db.prepare("UPDATE ledger SET state='translated', state_reason=NULL WHERE task_id=? AND idx IN (0,1,2)").run(id);
    const del = await delHandler({ params: { term: 'LinkTerm' }, query: { taskId: id }, body: {} }, fakeReply());
    expect(del.ok).toBe(true);
    expect(del.reset).toBe(3);
    expect(states().map((r: any) => r.state)).toEqual(['needs_retranslate', 'needs_retranslate', 'needs_retranslate', 'translated']);
  });

  it('glossary change skips entries whose current target already conforms to the new term', async () => {
    const id = `imp-gloss-conform-${Date.now()}`;
    trackFile(id);
    const db = storage.db as any;
    const entries = [0, 1, 2, 3].map((i) => ({ idx: i, source: `ConformTerm entry ${i}` }));
    await callPost({ id, entries, skipTermAnalysis: true });
    await ctx.whenImportSettled(id);
    // idx0 译文已包含新 fixed 译文 → 不重置；idx1/idx3 未包含 → 重置；idx2 含 keep 词本身（切换 keep 时验证跳过）
    db.prepare("UPDATE ledger SET state='translated', target='使用符合词的译文' WHERE task_id=? AND idx=0").run(id);
    db.prepare("UPDATE ledger SET state='translated', target='普通译文' WHERE task_id=? AND idx=1").run(id);
    db.prepare("UPDATE ledger SET state='translated', target='保留 ConformTerm 原词' WHERE task_id=? AND idx=2").run(id);
    db.prepare("UPDATE ledger SET state='translated', target='另一条译文' WHERE task_id=? AND idx=3").run(id);
    const postTerm = handlers.get('POST /glossary/:term');
    const states = () => db.prepare('SELECT idx,state,state_reason FROM ledger WHERE task_id=? ORDER BY idx').all(id);

    // 新增 fixed（目标译文「符合词」）：idx0 已符合跳过，其余 3 条重置
    const add = await postTerm({ params: { term: 'ConformTerm' }, body: { kind: 'fixed', target: '符合词', taskId: id } }, fakeReply());
    expect(add.ok).toBe(true);
    expect(add.reset).toBe(3);
    expect(states().map((r: any) => r.state)).toEqual(['translated', 'needs_retranslate', 'needs_retranslate', 'needs_retranslate']);

    // 切为 keep：idx2 译文已含 keep 词 → 不重置；idx0/idx1/idx3 译文不含 → 重置
    db.prepare("UPDATE ledger SET state='translated', state_reason=NULL WHERE task_id=? AND idx IN (1,2,3)").run(id);
    const switched = await postTerm({ params: { term: 'ConformTerm' }, body: { kind: 'keep', taskId: id } }, fakeReply());
    expect(switched.ok).toBe(true);
    expect(switched.reset).toBe(3);
    expect(states().map((r: any) => r.state)).toEqual(['needs_retranslate', 'needs_retranslate', 'translated', 'needs_retranslate']);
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
    // 人工加入术语：POST /glossary/:term 对不存在的术语即新建并可指定类型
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
      // 经真实路由人工加入一个全局术语（两态模型下默认 keep）
      const add = await app.inject({ headers: authHeaders(token), method: 'POST', url: '/glossary/LowRoute', payload: { kind: 'candidate' } });
      expect(add.statusCode).toBe(200);
      expect(JSON.parse(add.payload).ok).toBe(true);
      // 批量删除端点（仅清理存量 candidate 行）：应命中静态 batch-delete 路由，而不是把 batch-delete 插入为术语
      const del = await app.inject({ headers: authHeaders(token), method: 'POST', url: '/glossary/batch-delete', payload: { scope: 'global', maxCount: 20 } });
      expect(del.statusCode).toBe(200);
      const delBody = JSON.parse(del.payload);
      expect(delBody.ok).toBe(true);
      const page = await app.inject({ headers: authHeaders(token), method: 'GET', url: '/glossary?scope=global&page=1&pageSize=10' });
      const pageBody = JSON.parse(page.payload);
      expect(pageBody.rows.map((r: any) => r.term)).not.toContain('batch-delete');
      // keep 行不属于 batch-delete 的清理范围，应仍在
      expect(pageBody.rows.map((r: any) => r.term)).toContain('LowRoute');
    } finally {
      await app.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
