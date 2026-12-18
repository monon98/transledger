import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createFakeTaskImportHarness, fakeReply, type FakeTaskImportHarness } from '../../helpers/test-app.js';

describe('glossary mutation audit', () => {
  let h: FakeTaskImportHarness;

  beforeAll(() => {
    h = createFakeTaskImportHarness();
  });

  afterAll(() => h.cleanup());

  it('logs upsert, delete, batch-delete and retranslate-affected mutations', async () => {
    const db = h.storage.db;
    const postTerm = h.handlers.get('POST /glossary/:term');
    const delTerm = h.handlers.get('DELETE /glossary/:term');
    const postBatch = h.handlers.get('POST /glossary/batch-delete');
    const postRetranslate = h.handlers.get('POST /glossary/:term/retranslate-affected');

    const added = await postTerm({ params: { term: 'AuditTerm' }, body: { kind: 'fixed', target: '审计译', taskId: 'T', source: 'manual', count: 10 } }, fakeReply());
    expect(added.ok).toBe(true);
    const upsertAudit = db.prepare("SELECT task_id, actor, result, meta FROM audit_log WHERE action='glossary.upsert' AND target='AuditTerm'").get() as { task_id: string; actor: string; result: string; meta: string };
    expect(upsertAudit).toMatchObject({ task_id: 'T', actor: 'user', result: 'ok' });
    expect(JSON.parse(upsertAudit.meta)).toMatchObject({ kind: 'fixed', target: '审计译', scope: 'T', changed: true });

    const deleted = await delTerm({ params: { term: 'AuditTerm' }, query: { taskId: 'T' }, body: {} }, fakeReply());
    expect(deleted.ok).toBe(true);
    const deleteAudit = db.prepare("SELECT task_id, meta FROM audit_log WHERE action='glossary.delete' AND target='AuditTerm'").get() as { task_id: string; meta: string };
    expect(deleteAudit.task_id).toBe('T');
    expect(JSON.parse(deleteAudit.meta)).toMatchObject({ scope: 'T', kind: 'fixed', reset: 0, resetKept: 0 });

    db.prepare("INSERT OR IGNORE INTO glossary (term, kind, target, task_id, retranslate, count, created_at, normalized_key) VALUES ('BatchOld','candidate',NULL,'',0,1,?,'batchold')").run(Date.now());
    const batch = await postBatch({ body: { scope: 'global', maxCount: 20 } }, fakeReply());
    expect(batch).toMatchObject({ ok: true, deleted: 1 });
    const batchAudit = db.prepare("SELECT task_id, meta FROM audit_log WHERE action='glossary.batch-delete'").get() as { task_id: string | null; meta: string };
    expect(batchAudit.task_id).toBeNull();
    expect(JSON.parse(batchAudit.meta)).toMatchObject({ deleted: 1, maxCount: 20, scope: 'global' });

    const marked = await postRetranslate({ params: { term: 'Missing' }, query: { taskId: 'T' }, body: {} }, fakeReply());
    expect(marked).toMatchObject({ ok: true, affected: 0 });
    const markAudit = db.prepare("SELECT task_id, meta FROM audit_log WHERE action='glossary.retranslate-affected' AND target='Missing'").get() as { task_id: string; meta: string };
    expect(markAudit.task_id).toBe('T');
    expect(JSON.parse(markAudit.meta)).toMatchObject({ scope: 'T', affected: 0 });
  });

  it('retranslate-affected re-queues retranslated rows whose fallback target contains the term', async () => {
    const db = h.storage.db;
    const postRetranslate = h.handlers.get('POST /glossary/:term/retranslate-affected');
    const ins = db.prepare('INSERT INTO ledger (task_id, idx, source_hash, source, target, origin, state, state_reason, created_at) VALUES (?,?,?,?,?,?,?,?,?)');
    ins.run('RT', 487, 'h487', 'Where’s Patch?', 'Where’s Patch?', 'reused', 'retranslated', 'gate', Date.now());
    ins.run('RT', 488, 'h488', 'Patch is here', 'Patch 在这里', 'free', 'translated', null, Date.now());
    ins.run('RT', 489, 'h489', 'Patch is here', '帕奇在这里', 'free', 'translated', null, Date.now());
    db.prepare("INSERT INTO entry_versions (task_id, idx, node_id, target, selected, created_at) VALUES ('RT', 487, 'bing', '补丁在哪儿？', 0, ?)").run(Date.now());

    const marked = await postRetranslate({ params: { term: 'Patch' }, query: { taskId: 'RT' }, body: {} }, fakeReply());
    expect(marked).toMatchObject({ ok: true, affected: 2 });

    const pending = db.prepare("SELECT state, state_reason, target FROM ledger WHERE task_id='RT' AND idx=487").get() as { state: string; state_reason: string; target: string };
    expect(pending).toMatchObject({ state: 'needs_retranslate', state_reason: 'manual', target: 'Where’s Patch?' });
    expect(db.prepare("SELECT status FROM queue WHERE task_id='RT' AND idx=487").get()).toMatchObject({ status: 'pending' });
    expect(db.prepare("SELECT COUNT(*) AS c FROM entry_versions WHERE task_id='RT' AND idx=487").get()).toMatchObject({ c: 0 });

    const satisfied = db.prepare("SELECT state FROM ledger WHERE task_id='RT' AND idx=488").get() as { state: string };
    expect(satisfied.state).toBe('translated');
    expect(db.prepare("SELECT COUNT(*) AS c FROM queue WHERE task_id='RT' AND idx=488").get()).toMatchObject({ c: 0 });

    const unsatisfied = db.prepare("SELECT state, state_reason FROM ledger WHERE task_id='RT' AND idx=489").get() as { state: string; state_reason: string };
    expect(unsatisfied).toMatchObject({ state: 'needs_retranslate', state_reason: 'manual' });
  });

  it('retranslate-affected skips no_translation by default and supports explicit includeNoTranslation', async () => {
    const db = h.storage.db;
    const postRetranslate = h.handlers.get('POST /glossary/:term/retranslate-affected');
    db.prepare("INSERT INTO ledger (task_id, idx, source_hash, source, target, origin, state, state_reason, created_at) VALUES ('RT2', 1, 'h1', 'Patch is here', 'Patch is here', 'free', 'no_translation', 'command', ?)").run(Date.now());

    const skipped = await postRetranslate({ params: { term: 'Patch' }, query: { taskId: 'RT2' }, body: {} }, fakeReply());
    expect(skipped).toMatchObject({ ok: true, affected: 0 });
    expect(db.prepare("SELECT state FROM ledger WHERE task_id='RT2' AND idx=1").get()).toEqual({ state: 'no_translation' });

    const forced = await postRetranslate({ params: { term: 'Patch' }, query: { taskId: 'RT2', includeNoTranslation: '1' }, body: {} }, fakeReply());
    expect(forced).toMatchObject({ ok: true, affected: 1 });
    expect(db.prepare("SELECT state, state_reason, target FROM ledger WHERE task_id='RT2' AND idx=1").get()).toMatchObject({ state: 'needs_retranslate', state_reason: 'manual', target: 'Patch is here' });
    expect(db.prepare("SELECT status FROM queue WHERE task_id='RT2' AND idx=1").get()).toEqual({ status: 'pending' });
  });

  it('retranslate-affected 默认跳过人工台账条目，显式 includeManual 才重置', async () => {
    const db = h.storage.db;
    const postRetranslate = h.handlers.get('POST /glossary/:term/retranslate-affected');
    const ins = db.prepare('INSERT INTO ledger (task_id, idx, source_hash, source, target, origin, state, state_reason, created_at) VALUES (?,?,?,?,?,?,?,?,?)');
    const now = Date.now();
    ins.run('RT3', 1, 'h1', 'Patch is here', '人工旧译', 'manual', 'translated', null, now);
    ins.run('RT3', 2, 'h2', 'Patch is here', '人工保留旧译', 'manual', 'kept_original', 'manual_keep', now);
    ins.run('RT3', 3, 'h3', 'Patch is here', '自动旧译', 'free', 'translated', null, now);

    const skipped = await postRetranslate({ params: { term: 'Patch' }, query: { taskId: 'RT3' }, body: {} }, fakeReply());
    expect(skipped).toMatchObject({ ok: true, affected: 1, skippedManual: 2 });
    expect((db.prepare("SELECT state FROM ledger WHERE task_id='RT3' AND idx=1").get() as { state: string }).state).toBe('translated');
    expect((db.prepare("SELECT state FROM ledger WHERE task_id='RT3' AND idx=2").get() as { state: string }).state).toBe('kept_original');
    expect((db.prepare("SELECT state FROM ledger WHERE task_id='RT3' AND idx=3").get() as { state: string }).state).toBe('needs_retranslate');

    const forced = await postRetranslate({ params: { term: 'Patch' }, query: { taskId: 'RT3', includeManual: '1' }, body: {} }, fakeReply());
    expect(forced).toMatchObject({ ok: true, affected: 2 });
    expect(db.prepare("SELECT state, state_reason FROM ledger WHERE task_id='RT3' AND idx=1").get()).toMatchObject({ state: 'needs_retranslate', state_reason: 'manual' });
    expect(db.prepare("SELECT state, state_reason FROM ledger WHERE task_id='RT3' AND idx=2").get()).toMatchObject({ state: 'needs_retranslate', state_reason: 'manual' });
    expect(db.prepare("SELECT status FROM queue WHERE task_id='RT3' AND idx=1").get()).toEqual({ status: 'pending' });
  });

  it('术语修改与删除默认跳过人工台账条目并返回 skippedManual', async () => {
    const db = h.storage.db;
    const postTerm = h.handlers.get('POST /glossary/:term');
    const delTerm = h.handlers.get('DELETE /glossary/:term');
    const now = Date.now();
    db.prepare("INSERT INTO glossary (term, kind, target, task_id, retranslate, count, created_at, normalized_key) VALUES ('SkipTerm','fixed','旧译','ST',0,10,?,'skipterm')").run(now);
    const ins = db.prepare('INSERT INTO ledger (task_id, idx, source_hash, source, target, origin, state, state_reason, created_at) VALUES (?,?,?,?,?,?,?,?,?)');
    ins.run('ST', 1, 'h1', 'SkipTerm here', '旧译', 'manual', 'translated', null, now);
    ins.run('ST', 2, 'h2', 'SkipTerm here', '旧译自动', 'free', 'translated', null, now);

    const updated = await postTerm({ params: { term: 'SkipTerm' }, body: { kind: 'fixed', target: '新译', taskId: 'ST', count: 10 } }, fakeReply());
    expect(updated).toMatchObject({ ok: true, reset: 1, skippedManual: 1 });
    expect(db.prepare("SELECT state FROM ledger WHERE task_id='ST' AND idx=1").get()).toEqual({ state: 'translated' });
    expect(db.prepare("SELECT state FROM ledger WHERE task_id='ST' AND idx=2").get()).toEqual({ state: 'needs_retranslate' });
    expect(db.prepare("SELECT COUNT(*) AS c FROM queue WHERE task_id='ST' AND idx=1").get()).toEqual({ c: 0 });

    const deleted = await delTerm({ params: { term: 'SkipTerm' }, query: { taskId: 'ST' }, body: {} }, fakeReply());
    expect(deleted).toMatchObject({ ok: true, reset: 0, skippedManual: 1 });
    expect(db.prepare("SELECT state FROM ledger WHERE task_id='ST' AND idx=1").get()).toEqual({ state: 'translated' });
  });

  it('batch-retranslate 默认跳过人工台账条目，显式 includeManual 才强制重置', async () => {
    const db = h.storage.db;
    const postBatch = h.handlers.get('POST /ledger/batch-retranslate');
    const ins = db.prepare('INSERT INTO ledger (task_id, idx, source_hash, source, target, origin, state, state_reason, created_at) VALUES (?,?,?,?,?,?,?,?,?)');
    const now = Date.now();
    ins.run('BR', 1, 'h1', 'Hello', '人工译', 'manual', 'translated', null, now);
    ins.run('BR', 2, 'h2', 'Hello', '保留人工译', 'manual', 'kept_original', 'manual_keep', now);
    ins.run('BR', 3, 'h3', 'Hello', '自动译', 'free', 'translated', null, now);

    const skipped = await postBatch({ body: { entries: [{ taskId: 'BR', idx: 1 }, { taskId: 'BR', idx: 2 }, { taskId: 'BR', idx: 3 }] } }, fakeReply());
    expect(skipped).toMatchObject({ ok: true, affected: 1, skippedManual: 2, includeManual: false });
    expect(db.prepare("SELECT state FROM ledger WHERE task_id='BR' AND idx=1").get()).toEqual({ state: 'translated' });
    expect(db.prepare("SELECT state FROM ledger WHERE task_id='BR' AND idx=2").get()).toEqual({ state: 'kept_original' });
    expect(db.prepare("SELECT state FROM ledger WHERE task_id='BR' AND idx=3").get()).toEqual({ state: 'needs_retranslate' });

    const forced = await postBatch({ body: { entries: [{ taskId: 'BR', idx: 1 }], includeManual: true } }, fakeReply());
    expect(forced).toMatchObject({ ok: true, affected: 1, skippedManual: 0, includeManual: true });
    expect(db.prepare("SELECT state FROM ledger WHERE task_id='BR' AND idx=1").get()).toEqual({ state: 'needs_retranslate' });
  });
});
