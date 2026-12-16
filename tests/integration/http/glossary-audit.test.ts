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
});
