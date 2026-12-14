import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { mkdtempSync, rmSync, existsSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createFakeTaskImportHarness, fakeReply, loginToken, authHeaders, type FakeTaskImportHarness } from '../../helpers/test-app.js';
import { buildServer } from '../../../src/runtime/daemon/server.js';

describe('task import inheritance and auto validation', () => {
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
  it('inherits glossary and supplements term analysis when creating from a base task', { timeout: 30000 }, async () => {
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
    // 轮询等待自动校验收尾后的终态（settle 后个别状态仍可能在收敛，重载下直读会假阴性）
    await vi.waitFor(() => {
      const r0 = db.prepare('SELECT state, state_reason FROM ledger WHERE task_id=? AND idx=0').get(id);
      expect(r0.state).toBe('needs_retranslate');
      expect(r0.state_reason).toBe('term');
      // 两态收敛后补充提取术语默认 keep：Zephyr 成 keep 术语，idx1/idx2 译文缺词同样判 needs_retranslate/term
      const r1 = db.prepare('SELECT state, state_reason FROM ledger WHERE task_id=? AND idx=1').get(id);
      expect(r1.state).toBe('needs_retranslate');
      expect(r1.state_reason).toBe('term');
      const r2 = db.prepare('SELECT state, state_reason FROM ledger WHERE task_id=? AND idx=2').get(id);
      expect(r2.state).toBe('needs_retranslate');
      expect(r2.state_reason).toBe('term');
    }, { timeout: 10000, interval: 50 });
    // 重译标记端点给复用词条补 queue 行（此前无 queue 行则 UPDATE 0 行、/run 直接停止）
    const markedHandler = handlers.get('POST /tasks/:id/retranslate-marked');
    const markedRes = await markedHandler({ params: { id } }, fakeReply());
    expect(markedRes.ok).toBe(true);
    await vi.waitFor(() => {
      const q0 = db.prepare("SELECT status, avoid_node FROM queue WHERE task_id=? AND idx=0").get(id);
      expect(q0?.status).toBe('pending');
      expect(q0?.avoid_node).toBe('bing');
    }, { timeout: 10000, interval: 50 });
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
