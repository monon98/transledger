import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createFakeTaskImportHarness, fakeReply, type FakeTaskImportHarness } from '../../helpers/test-app.js';

describe('glossary upsert frequency', () => {
  let h: FakeTaskImportHarness;

  beforeAll(() => {
    h = createFakeTaskImportHarness();
  });

  afterAll(() => h.cleanup());

  it('recomputes manual frequency on edit and preserves extracted frequency on inline edit', async () => {
    const db = h.storage.db;
    const postTerm = h.handlers.get('POST /glossary/:term')!;
    const insL = db.prepare('INSERT INTO ledger (task_id, idx, source_hash, source, target, origin, state, created_at) VALUES (?,?,?,?,?,?,?,?)');
    const now = Date.now();
    ['Aldereye arrives', "Aldereye's sword", 'AldereyeX', 'aldereye lower', 'Aldereye returns']
      .forEach((source, i) => insL.run('T-FREQ', i + 1, '', source, source, 'free', 'translated', now));

    const added = await postTerm({ params: { term: 'Aldereye' }, body: { kind: 'fixed', target: '奥尔德眼', taskId: 'T-FREQ', source: 'manual', confirmLowFrequency: true } }, fakeReply());
    expect(added.ok).toBe(true);
    expect(db.prepare("SELECT count, source FROM glossary WHERE term='Aldereye' AND task_id='T-FREQ'").get()).toMatchObject({ count: 5, source: 'manual' });

    // 复现：历史错误 data 被写成 1 后，再通过添加框以 manual 保存应重算为真实命中数
    db.prepare("UPDATE glossary SET count=1 WHERE term='Aldereye' AND task_id='T-FREQ'").run();
    await postTerm({ params: { term: 'Aldereye' }, body: { kind: 'fixed', target: '奥尔德眼', taskId: 'T-FREQ', source: 'manual', confirmLowFrequency: true } }, fakeReply());
    expect(db.prepare("SELECT count FROM glossary WHERE term='Aldereye' AND task_id='T-FREQ'").get()).toMatchObject({ count: 5 });

    // 内联编辑（不传 source/count）：既有 manual 行保持 manual 并重算；既有 extracted 行保留来源与频次
    db.prepare("INSERT INTO glossary (term, kind, target, task_id, retranslate, count, created_at, source) VALUES ('Extracted','fixed','旧译','T-FREQ',0,18,?,'extracted')").run(now);
    await postTerm({ params: { term: 'Extracted' }, body: { kind: 'fixed', target: '新译', taskId: 'T-FREQ' } }, fakeReply());
    expect(db.prepare("SELECT count, source FROM glossary WHERE term='Extracted' AND task_id='T-FREQ'").get()).toMatchObject({ count: 18, source: 'extracted' });
    await postTerm({ params: { term: 'Aldereye' }, body: { kind: 'fixed', target: '奥尔德眼2', taskId: 'T-FREQ' } }, fakeReply());
    expect(db.prepare("SELECT count, source FROM glossary WHERE term='Aldereye' AND task_id='T-FREQ'").get()).toMatchObject({ count: 5, source: 'manual' });

    // 显式 count 优先
    await postTerm({ params: { term: 'Aldereye' }, body: { kind: 'fixed', target: '奥尔德眼2', taskId: 'T-FREQ', count: 10 } }, fakeReply());
    expect(db.prepare("SELECT count FROM glossary WHERE term='Aldereye' AND task_id='T-FREQ'").get()).toMatchObject({ count: 10 });
  });

  it('uses case-insensitive substring hit count for new low-frequency manual term confirmation', async () => {
    const db = h.storage.db;
    const postTerm = h.handlers.get('POST /glossary/:term')!;
    const insL = db.prepare('INSERT INTO ledger (task_id, idx, source_hash, source, target, origin, state, created_at) VALUES (?,?,?,?,?,?,?,?)');
    const now = Date.now();
    ['RareTerm once', 'RareTerm twice', 'rareterm ignored'].forEach((source, i) => insL.run('T-LOW', i + 1, '', source, source, 'free', 'translated', now));

    const blocked = await postTerm({ params: { term: 'RareTerm' }, body: { kind: 'fixed', target: '稀有', taskId: 'T-LOW', source: 'manual' } }, fakeReply());
    expect(blocked).toMatchObject({ ok: false, lowFrequency: true, count: 3, needsConfirm: true });
    expect(db.prepare("SELECT 1 FROM glossary WHERE term='RareTerm' AND task_id='T-LOW'").get()).toBeUndefined();

    const confirmed = await postTerm({ params: { term: 'RareTerm' }, body: { kind: 'fixed', target: '稀有', taskId: 'T-LOW', source: 'manual', confirmLowFrequency: true } }, fakeReply());
    expect(confirmed.ok).toBe(true);
    expect(db.prepare("SELECT count, source FROM glossary WHERE term='RareTerm' AND task_id='T-LOW'").get()).toMatchObject({ count: 3, source: 'manual' });
  });

  it('blocks duplicate add with createOnly and reports existing term via frequency preview', async () => {
    const db = h.storage.db;
    const postTerm = h.handlers.get('POST /glossary/:term')!;
    const frequency = h.handlers.get('GET /glossary/:term/frequency')!;
    const insL = db.prepare('INSERT INTO ledger (task_id, idx, source_hash, source, target, origin, state, created_at) VALUES (?,?,?,?,?,?,?,?)');
    const now = Date.now();
    ['Katelyn walks', 'Katelyn runs', 'katelyn lower'].forEach((source, i) => insL.run('T-DUP', i + 1, '', source, source, 'free', 'translated', now));

    const before = await frequency({ params: { term: 'Katelyn' }, query: { taskId: 'T-DUP' } }, fakeReply());
    expect(before).toMatchObject({ ok: true, exists: false, existing: null, count: 3, lowFrequency: true });

    const created = await postTerm({ params: { term: 'Katelyn' }, body: { kind: 'fixed', target: '凯特琳', taskId: 'T-DUP', source: 'manual', confirmLowFrequency: true, createOnly: true } }, fakeReply());
    expect(created.ok).toBe(true);

    // 预检接口标记已存在，并返回既有行信息供前端提示
    const after = await frequency({ params: { term: 'Katelyn' }, query: { taskId: 'T-DUP' } }, fakeReply());
    expect(after).toMatchObject({ ok: true, exists: true, existing: { kind: 'fixed', target: '凯特琳', source: 'manual', count: 3 } });

    // 新增入口（createOnly）在同范围重复添加时拒绝，且不覆盖既有 kind/target/source
    const dup = await postTerm({ params: { term: 'Katelyn' }, body: { kind: 'keep', target: null, taskId: 'T-DUP', source: 'manual', confirmLowFrequency: true, createOnly: true } }, fakeReply());
    expect(dup).toMatchObject({ ok: false, error: 'exists', existing: { kind: 'fixed', target: '凯特琳', source: 'manual' } });
    expect(db.prepare("SELECT kind, target, source FROM glossary WHERE term='Katelyn' AND task_id='T-DUP'").get()).toMatchObject({ kind: 'fixed', target: '凯特琳', source: 'manual' });

    // 其他作用域不受影响：全局范围仍可新增同名术语
    const globalAdd = await postTerm({ params: { term: 'Katelyn' }, body: { kind: 'keep', source: 'manual', confirmLowFrequency: true, createOnly: true } }, fakeReply());
    expect(globalAdd.ok).toBe(true);

    // 内联编辑不传 createOnly，仍按 upsert 更新
    const edited = await postTerm({ params: { term: 'Katelyn' }, body: { kind: 'fixed', target: '凯瑟琳', taskId: 'T-DUP' } }, fakeReply());
    expect(edited.ok).toBe(true);
    expect(db.prepare("SELECT target, source FROM glossary WHERE term='Katelyn' AND task_id='T-DUP'").get()).toMatchObject({ target: '凯瑟琳', source: 'manual' });
  });

  it('counts Unicode case-insensitive substring hits across all tasks for global scope', async () => {
    const db = h.storage.db;
    const frequency = h.handlers.get('GET /glossary/:term/frequency')!;
    const insL = db.prepare('INSERT INTO ledger (task_id, idx, source_hash, source, target, origin, state, created_at) VALUES (?,?,?,?,?,?,?,?)');
    const now = Date.now();
    insL.run('T-G1', 1, '', 'Éclair shop', 'x', 'free', 'translated', now);
    insL.run('T-G2', 1, '', 'éclair café', 'x', 'free', 'translated', now);
    insL.run('T-G2', 2, '', 'other', 'x', 'free', 'translated', now);
    expect(await frequency({ params: { term: 'ÉCLAIR' }, query: { taskId: 'global' } }, fakeReply())).toMatchObject({ ok: true, count: 2 });
    expect(await frequency({ params: { term: 'éclair' }, query: {} }, fakeReply())).toMatchObject({ ok: true, count: 2 });
    expect(await frequency({ params: { term: 'Éclair' }, query: { taskId: 'T-G1' } }, fakeReply())).toMatchObject({ ok: true, count: 1 });
  });
});
