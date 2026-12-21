import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify from 'fastify';
import { createStorage } from '../../../src/infrastructure/storage/storage.js';
import { registerLedgerRoutes } from '../../../src/presentation/http/routes/ledger-routes.js';
import { validateAllEntries } from '../../../src/application/quality/validate-all.js';
import { insertEntryVersion } from '../../../src/infrastructure/storage/repositories/versions.js';
import { setCodeSnippetFilterEnabled } from '../../../src/infrastructure/storage/repositories/settings.js';

describe('ledger validate-all + batch-keep-original', () => {
  let app: ReturnType<typeof Fastify>;
  let storage: ReturnType<typeof createStorage>;
  let tmpDir: string;

  beforeAll(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), 'ledger-validate-'));
    storage = createStorage(join(tmpDir, 'test.db'));
    app = Fastify();
    registerLedgerRoutes({ app, storage });
    await app.ready();
    const db = storage.db;
    db.prepare("INSERT INTO glossary (task_id, term, kind, target, created_at) VALUES ('', 'mana', 'fixed', '魔力', ?)").run(Date.now());
    const ins = db.prepare('INSERT INTO ledger (task_id, idx, source_hash, source, target, origin, state, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
    const now = Date.now();
    ins.run('T', 1, '', 'You have 10 mana', '你有10点魔力', 'free', 'translated', now);
    ins.run('T', 2, '', 'You have 10 mana', '你有10点', 'free', 'translated', now);
    ins.run('T', 3, '', 'Hello {name}!', '你好！', 'free', 'translated', now);
    ins.run('T', 4, '', 'Good morning', '', 'free', 'translated', now);
    ins.run('T', 5, '', '42', '42', 'no-translation', 'no_translation', now);
    ins.run('T', 6, '', 'Some text', '已有译文', 'free', 'untranslated', now);
    ins.run('T', 7, '', 'Price is {price} dollars', '价格是{price}美元', 'free', 'retranslated', now);
  });

  afterAll(async () => {
    try { await app.close(); } catch {}
    try { storage.close(); } catch {}
    try { rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  });

  it('validate-all marks term/qa failures as needs_retranslate with reasons', async () => {
    const res = await app.inject({ method: 'POST', url: '/ledger/validate-all', payload: { taskId: 'T' } });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.payload);
    // idx7 为无候选版本的待选择（retranslated）：无法选版，本次转 needs_retranslate
    expect(body).toMatchObject({ ok: true, total: 7, checked: 6, passed: 1, needsRetranslate: 3, existingNeedsRetranslate: 0, releasedZeroCandidate: 1, currentNeedsRetranslate: 3, pendingSelection: 0, untranslatedRemaining: 2, skipped: 1 });
    expect(body.byReason).toEqual({ term: 0, qa: 2, term_qa: 1 });
    const rows = storage.db.prepare("SELECT idx, state, state_reason FROM ledger WHERE task_id='T' ORDER BY idx").all() as Array<{ idx: number; state: string; state_reason: string | null }>;
    const byIdx = new Map(rows.map((r) => [r.idx, r]));
    expect(byIdx.get(2)).toMatchObject({ state: 'needs_retranslate', state_reason: 'term+qa' });
    expect(byIdx.get(3)).toMatchObject({ state: 'needs_retranslate', state_reason: 'qa' });
    expect(byIdx.get(4)).toMatchObject({ state: 'untranslated', state_reason: null });
    expect(byIdx.get(1)?.state).toBe('translated');
    expect(byIdx.get(7)).toMatchObject({ state: 'needs_retranslate', state_reason: 'revalidate' });
    expect(byIdx.get(5)?.state).toBe('no_translation');
  });

  it('batch-keep-original applies keep-original semantics to listed entries', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/ledger/batch-keep-original',
      payload: { entries: [{ taskId: 'T', idx: 1 }, { taskId: 'T', idx: 5 }, { taskId: 'T', idx: 99 }] },
    });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.payload);
    expect(body).toMatchObject({ ok: true, affected: 1, unchanged: 0, skipped: 1, invalid: 1, backupsSaved: 1 });
    const row1 = storage.db.prepare("SELECT target, state, state_reason FROM ledger WHERE task_id='T' AND idx=1").get() as { target: string; state: string; state_reason: string | null };
    expect(row1).toMatchObject({ target: 'You have 10 mana', state: 'kept_original', state_reason: 'manual_keep' });
    // 统一口径：人工保留原文清空候选版本，旧译文写入单条备份表并审计
    const vers1 = storage.db.prepare("SELECT target, selected FROM entry_versions WHERE task_id='T' AND idx=1").all() as Array<{ target: string; selected: number }>;
    expect(vers1).toEqual([]);
    const backup1 = storage.db.prepare("SELECT target FROM entry_backups WHERE task_id='T' AND idx=1").get() as { target: string } | undefined;
    expect(backup1).toEqual({ target: '你有10点魔力' });
    const backup5 = storage.db.prepare("SELECT target FROM entry_backups WHERE task_id='T' AND idx=5").get();
    expect(backup5).toBeUndefined();
    const audit = storage.db.prepare("SELECT action, meta FROM audit_log WHERE action='ledger.keep-original' AND target='T#1'").all() as Array<{ action: string; meta: string }>;
    expect(audit).toHaveLength(1);
    expect(JSON.parse(audit[0].meta)).toMatchObject({ state: 'kept_original', prevTarget: '你有10点魔力', backup: true, batch: true });
    const row5 = storage.db.prepare("SELECT state FROM ledger WHERE task_id='T' AND idx=5").get() as { state: string };
    expect(row5.state).toBe('no_translation');
    const again = JSON.parse((await app.inject({
      method: 'POST',
      url: '/ledger/batch-keep-original',
      payload: { entries: [{ taskId: 'T', idx: 1 }, { taskId: 'T', idx: 5 }, { taskId: 'T', idx: 99 }] },
    })).payload);
    expect(again).toMatchObject({ ok: true, affected: 0, unchanged: 1, skipped: 1, invalid: 1, backupsSaved: 0 });
  });

  it('batch-translated clears needs_retranslate marks to translated (empty target to untranslated)', async () => {
    const db = storage.db;
    const now = Date.now();
    const ins = db.prepare('INSERT INTO ledger (task_id, idx, source_hash, source, target, origin, state, state_reason, error, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
    ins.run('T6', 1, '', 'Hello brave new world', '你好勇敢新世界', 'free', 'needs_retranslate', 'qa', 'english-residue', now);
    ins.run('T6', 2, '', 'Good morning', '', 'free', 'needs_retranslate', 'qa', 'non-empty-target', now);
    ins.run('T6', 3, '', 'Kept line', 'Kept line', 'imported', 'kept_original', 'keep_original', null, now);
    db.prepare("INSERT OR IGNORE INTO queue (task_id, idx, source_hash, status, preferred_node, priority, avoid_node) VALUES ('T6',1,'','pending',NULL,0,NULL),('T6',2,'','pending',NULL,0,NULL)").run();
    const res = await app.inject({
      method: 'POST',
      url: '/ledger/batch-translated',
      payload: { entries: [{ taskId: 'T6', idx: 1 }, { taskId: 'T6', idx: 2 }, { taskId: 'T6', idx: 3 }, { taskId: 'T6', idx: 99 }] },
    });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.payload);
    expect(body).toMatchObject({ ok: true, affected: 2 });
    const rows = db.prepare("SELECT idx, state, state_reason, error FROM ledger WHERE task_id='T6' ORDER BY idx").all() as Array<{ idx: number; state: string; state_reason: string | null; error: string | null }>;
    const byIdx = new Map(rows.map((r) => [r.idx, r]));
    expect(byIdx.get(1)).toMatchObject({ state: 'translated', state_reason: null, error: null });
    expect(byIdx.get(2)).toMatchObject({ state: 'untranslated', state_reason: null, error: null });
    // 非需重译条目不受影响（与逐行置为翻译完成同语义）
    expect(byIdx.get(3)).toMatchObject({ state: 'kept_original', state_reason: 'keep_original' });
    const q1 = Number((db.prepare("SELECT COUNT(*) c FROM queue WHERE task_id='T6' AND idx=1").get() as { c: number }).c);
    const q2 = Number((db.prepare("SELECT COUNT(*) c FROM queue WHERE task_id='T6' AND idx=2").get() as { c: number }).c);
    expect(q1).toBe(0);
    expect(q2).toBe(0);
  });

  it('validate-all recheck releases mis-kept/mis-skipped entries', async () => {
    const db = storage.db;
    db.prepare("INSERT OR IGNORE INTO glossary (task_id, term, kind, target, created_at) VALUES ('', 'Zephyr', 'keep', 'Zephyr', ?)").run(Date.now());
    const ins = db.prepare('INSERT INTO ledger (task_id, idx, source_hash, source, target, origin, state, state_reason, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
    const now = Date.now();
    ins.run('T2', 1, '', 'Hello World', 'Hello World', 'imported', 'kept_original', 'keep_original', now);
    ins.run('T2', 2, '', 'Zephyr rises', 'Zephyr rises', 'imported', 'kept_original', 'keep_original', now);
    ins.run('T2', 3, '', 'Hello World', 'Hello World', 'manual', 'kept_original', 'manual_keep', now);
    ins.run('T2', 5, '', 'Hello World', 'Hello World', 'imported', 'no_translation', 'numeric', now);
    ins.run('T2', 6, '', '42', '42', 'imported', 'no_translation', 'numeric', now);
    ins.run('T2', 7, '', '42', '42', 'manual', 'needs_retranslate', 'manual', now);
    const res = await app.inject({ method: 'POST', url: '/ledger/validate-all', payload: { taskId: 'T2' } });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.payload);
    expect(body).toMatchObject({ ok: true, total: 6, releasedKept: 1, releasedNoTranslation: 1, releasedToNoTranslation: 1 });
    const rows = db.prepare("SELECT idx, state, state_reason FROM ledger WHERE task_id='T2' ORDER BY idx").all() as Array<{ idx: number; state: string; state_reason: string | null }>;
    const byIdx = new Map(rows.map((r) => [r.idx, r]));
    expect(byIdx.get(1)).toMatchObject({ state: 'needs_retranslate', state_reason: 'revalidate' });
    expect(byIdx.get(2)?.state).toBe('kept_original');
    expect(byIdx.get(3)?.state).toBe('kept_original');
    expect(byIdx.get(5)?.state).toBe('untranslated');
    expect(byIdx.get(6)?.state).toBe('no_translation');
    expect(byIdx.get(7)).toMatchObject({ state: 'no_translation', state_reason: 'numeric' });
    const q5 = Number((db.prepare("SELECT COUNT(*) c FROM queue WHERE task_id='T2' AND idx=5").get() as { c: number }).c);
    expect(q5).toBe(1);
  });

  it('validate-all releases untranslated rows matching skip rules to no_translation', async () => {
    const db = storage.db;
    const now = Date.now();
    db.prepare('INSERT INTO ledger (task_id, idx, source_hash, source, target, origin, state, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run('T3', 1, '', 'img/doodads/', null, null, 'untranslated', now);
    db.prepare("INSERT OR IGNORE INTO queue (task_id, idx, source_hash, status, preferred_node, priority, avoid_node) VALUES ('T3', 1, '', 'pending', NULL, 0, NULL)").run();
    const res = await app.inject({ method: 'POST', url: '/ledger/validate-all', payload: { taskId: 'T3' } });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.payload);
    expect(body).toMatchObject({ ok: true, total: 1, releasedToNoTranslation: 1 });
    const row = db.prepare("SELECT state, state_reason, target FROM ledger WHERE task_id='T3' AND idx=1").get() as { state: string; state_reason: string | null; target: string | null };
    expect(row).toMatchObject({ state: 'no_translation', state_reason: 'id', target: 'img/doodads/' });
    const q = Number((db.prepare("SELECT COUNT(*) c FROM queue WHERE task_id='T3' AND idx=1").get() as { c: number }).c);
    expect(q).toBe(0);
  });

  it('validate-all rechecks legacy single-capital-word no_translation rows after rule removal', async () => {
    const db = storage.db;
    const now = Date.now();
    db.prepare('INSERT INTO ledger (task_id, idx, source_hash, source, target, origin, state, state_reason, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run('T7', 1, '', 'Oakshire', 'Oakshire', 'free', 'no_translation', 'command', now);
    const res = await app.inject({ method: 'POST', url: '/ledger/validate-all', payload: { taskId: 'T7' } });
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.payload)).toMatchObject({ ok: true, total: 1, releasedNoTranslation: 1 });
    const row = db.prepare("SELECT state, state_reason, target FROM ledger WHERE task_id='T7' AND idx=1").get() as { state: string; state_reason: string | null; target: string | null };
    expect(row).toMatchObject({ state: 'untranslated', state_reason: null, target: null });
    const q = Number((db.prepare("SELECT COUNT(*) c FROM queue WHERE task_id='T7' AND idx=1 AND status='pending'").get() as { c: number }).c);
    expect(q).toBe(1);
  });

  it('validate-all keeps code-class no_translation rows while the code snippet filter is on (default)', async () => {
    const db = storage.db;
    const now = Date.now();
    db.prepare('INSERT INTO ledger (task_id, idx, source_hash, source, target, origin, state, state_reason, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run('T-CSF-ON', 1, '', 'const x = 1;', 'const x = 1;', 'free', 'no_translation', 'code', now);
    const res = await app.inject({ method: 'POST', url: '/ledger/validate-all', payload: { taskId: 'T-CSF-ON' } });
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.payload)).toMatchObject({ ok: true, total: 1, releasedNoTranslation: 0 });
    const row = db.prepare("SELECT state, state_reason, target FROM ledger WHERE task_id='T-CSF-ON' AND idx=1").get() as { state: string; state_reason: string | null; target: string | null };
    expect(row).toMatchObject({ state: 'no_translation', state_reason: 'code', target: 'const x = 1;' });
    const q = Number((db.prepare("SELECT COUNT(*) c FROM queue WHERE task_id='T-CSF-ON'").get() as { c: number }).c);
    expect(q).toBe(0);
  });

  it('validate-all releases only code-class no_translation rows (to untranslated + pending) when the filter is off', async () => {
    const db = storage.db;
    const now = Date.now();
    const ins = db.prepare('INSERT INTO ledger (task_id, idx, source_hash, source, target, origin, state, state_reason, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
    ins.run('T-CSF-OFF', 1, '', 'const x = 1;', 'const x = 1;', 'free', 'no_translation', 'code', now);
    ins.run('T-CSF-OFF', 2, '', '12345', '12345', 'free', 'no_translation', 'numeric', now);
    ins.run('T-CSF-OFF', 3, '', 'EV001', 'EV001', 'free', 'no_translation', 'id', now);
    ins.run('T-CSF-OFF', 4, '', 'ShowMessage', 'ShowMessage', 'free', 'no_translation', 'command', now);
    setCodeSnippetFilterEnabled(db, false);
    try {
      const res = await app.inject({ method: 'POST', url: '/ledger/validate-all', payload: { taskId: 'T-CSF-OFF' } });
      expect(res.statusCode).toBe(200);
      expect(JSON.parse(res.payload)).toMatchObject({ ok: true, total: 4, releasedNoTranslation: 1 });
      const rows = db.prepare("SELECT idx, state, state_reason, target FROM ledger WHERE task_id='T-CSF-OFF' ORDER BY idx").all() as Array<{ idx: number; state: string; state_reason: string | null; target: string | null }>;
      const byIdx = new Map(rows.map((r) => [r.idx, r]));
      expect(byIdx.get(1)).toMatchObject({ state: 'untranslated', state_reason: null, target: null });
      expect(byIdx.get(2)).toMatchObject({ state: 'no_translation', state_reason: 'numeric' });
      expect(byIdx.get(3)).toMatchObject({ state: 'no_translation', state_reason: 'id' });
      expect(byIdx.get(4)).toMatchObject({ state: 'no_translation', state_reason: 'command' });
      const queued = (db.prepare("SELECT idx FROM queue WHERE task_id='T-CSF-OFF' ORDER BY idx").all() as Array<{ idx: number }>).map((r) => r.idx);
      expect(queued).toEqual([1]);
    } finally {
      setCodeSnippetFilterEnabled(db, true);
    }
  });

  it('validate-all rechecks needs_retranslate rows and exempts manual-final entries', async () => {
    const db = storage.db;
    const now = Date.now();
    const ins = db.prepare('INSERT INTO ledger (task_id, idx, source_hash, source, target, origin, state, state_reason, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
    ins.run('T4', 1, '', 'Hello World', '你好世界', 'free', 'needs_retranslate', 'qa', now);
    ins.run('T4', 2, '', 'Some English residue', 'English residue words here', 'free', 'needs_retranslate', 'qa', now);
    ins.run('T4', 3, '', 'Some English residue', 'English residue words here', 'manual', 'translated', null, now);
    ins.run('T4', 4, '', 'Empty target line', '', 'free', 'needs_retranslate', 'qa', now);
    db.prepare("INSERT OR IGNORE INTO queue (task_id, idx, source_hash, status, preferred_node, priority, avoid_node) VALUES ('T4',1,'','pending',NULL,0,NULL),('T4',2,'','pending',NULL,0,NULL),('T4',4,'','pending',NULL,0,NULL)").run();
    const res = await app.inject({ method: 'POST', url: '/ledger/validate-all', payload: { taskId: 'T4' } });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.payload);
    expect(body).toMatchObject({ ok: true, total: 4, checked: 2, restoredNeeds: 1, resetUntranslated: 1, existingNeedsRetranslate: 1, currentNeedsRetranslate: 1 });
    const rows = db.prepare("SELECT idx, state, state_reason FROM ledger WHERE task_id='T4' ORDER BY idx").all() as Array<{ idx: number; state: string; state_reason: string | null }>;
    const byIdx = new Map(rows.map((r) => [r.idx, r]));
    expect(byIdx.get(1)).toMatchObject({ state: 'translated' });
    expect(byIdx.get(2)).toMatchObject({ state: 'needs_retranslate', state_reason: 'qa' });
    expect(byIdx.get(3)?.state).toBe('translated');
    expect(byIdx.get(4)).toMatchObject({ state: 'untranslated', state_reason: null });
    const q1 = Number((db.prepare("SELECT COUNT(*) c FROM queue WHERE task_id='T4' AND idx=1").get() as { c: number }).c);
    const q4 = Number((db.prepare("SELECT COUNT(*) c FROM queue WHERE task_id='T4' AND idx=4").get() as { c: number }).c);
    expect(q1).toBe(0);
    expect(q4).toBe(1);
  });

  it('validate-all applies text-rule dispositions (R1 no-translation / R2 kept-original) and records failed checks', async () => {
    const db = storage.db;
    const now = Date.now();
    const ins = db.prepare('INSERT INTO ledger (task_id, idx, source_hash, source, target, origin, state, state_reason, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
    // R1 命中（dollar-ref 代码）→ no_translation；R2 同文无可译形态（重复词元）→ kept_original
    ins.run('T5', 1, '', '$gold', '$gold', 'imported', 'translated', null, now);
    ins.run('T5', 2, '', 'WOW WOW WOW!', 'WOW WOW WOW!', 'imported', 'translated', null, now);
    // 真实英文残留 → needs_retranslate/qa，error 列记录失败检查项名
    ins.run('T5', 3, '', 'Hello brave new world', 'Hello brave new world', 'imported', 'translated', null, now);
    ins.run('T5', 4, '', 'Hello World', '你好世界', 'imported', 'translated', null, now);
    const res = await app.inject({ method: 'POST', url: '/ledger/validate-all', payload: { taskId: 'T5' } });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.payload);
    expect(body).toMatchObject({ ok: true, total: 4, needsRetranslate: 1 });
    expect(body.byDisposition).toMatchObject({ toNoTranslation: 1, toKeptOriginal: 1 });
    expect(body.byCheck).toMatchObject({ translated: 1 });
    const rows = db.prepare("SELECT idx, state, state_reason, error FROM ledger WHERE task_id='T5' ORDER BY idx").all() as Array<{ idx: number; state: string; state_reason: string | null; error: string | null }>;
    const byIdx = new Map(rows.map((r) => [r.idx, r]));
    expect(byIdx.get(1)).toMatchObject({ state: 'no_translation', state_reason: 'code' });
    expect(byIdx.get(2)).toMatchObject({ state: 'kept_original', state_reason: 'keep_original' });
    expect(byIdx.get(3)).toMatchObject({ state: 'needs_retranslate', state_reason: 'qa' });
    expect(String(byIdx.get(3)?.error ?? '')).toContain('english-residue');
    expect(byIdx.get(4)?.state).toBe('translated');
  });

  it('validate-all resolves zero-candidate retranslated (needs_retranslate or R1) and keeps candidate retranslated selectable', async () => {
    const db = storage.db;
    const now = Date.now();
    const ins = db.prepare('INSERT INTO ledger (task_id, idx, source_hash, source, target, origin, state, state_reason, error, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
    ins.run('T8', 1, '', 'Price is {price} dollars', 'Price is {price} dollars', 'free', 'retranslated', 'gate', 'term-placeholder', now);
    ins.run('T8', 2, '', 'img/doodads/', 'img/doodads/', 'free', 'retranslated', 'gate', 'term-placeholder', now);
    ins.run('T8', 3, '', 'Keep this candidate', '保留此候选', 'free', 'retranslated', 'gate', 'qa', now);
    insertEntryVersion(db, { taskId: 'T8', idx: 3, target: '保留此候选', nodeId: 'n1', selected: 1, createdAt: now });
    const res = await app.inject({ method: 'POST', url: '/ledger/validate-all', payload: { taskId: 'T8' } });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.payload);
    expect(body).toMatchObject({ ok: true, total: 3, checked: 2, needsRetranslate: 0, releasedZeroCandidate: 1, releasedToNoTranslation: 1, currentNeedsRetranslate: 1, pendingSelection: 1, untranslatedRemaining: 0, skipped: 1 });
    const rows = db.prepare("SELECT idx, state, state_reason, error FROM ledger WHERE task_id='T8' ORDER BY idx").all() as Array<{ idx: number; state: string; state_reason: string | null; error: string | null }>;
    const byIdx = new Map(rows.map((r) => [r.idx, r]));
    expect(byIdx.get(1)).toMatchObject({ state: 'needs_retranslate', state_reason: 'revalidate', error: 'term-placeholder' });
    expect(byIdx.get(2)).toMatchObject({ state: 'no_translation', state_reason: 'id' });
    expect(byIdx.get(3)).toMatchObject({ state: 'retranslated' });
    const q1 = Number((db.prepare("SELECT COUNT(*) c FROM queue WHERE task_id='T8' AND idx=1 AND status='pending'").get() as { c: number }).c);
    const q2 = Number((db.prepare("SELECT COUNT(*) c FROM queue WHERE task_id='T8' AND idx=2").get() as { c: number }).c);
    expect(q1).toBe(1);
    expect(q2).toBe(0);
  });

  it('GET /ledger paged applies status/keyword/regex filters server-side with counts', async () => {
    const db = storage.db;
    const now = Date.now();
    const ins = db.prepare('INSERT INTO ledger (task_id, idx, source_hash, source, target, origin, state, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
    ins.run('TP', 1, '', 'Alpha mana', '阿尔法魔力', 'free', 'translated', now);
    ins.run('TP', 2, '', 'Beta Gamma', 'Beta残留', 'free', 'needs_retranslate', now);
    ins.run('TP', 3, '', 'alpha beta', '阿尔法贝塔', 'free', 'translated', now);

    const page1 = JSON.parse((await app.inject({ method: 'GET', url: '/ledger?taskId=TP&paged=1&page=1&pageSize=2' })).payload);
    expect(page1.total).toBe(3);
    expect(page1.rows.map((r: { idx: number }) => r.idx)).toEqual([1, 2]);
    expect(page1.counts).toMatchObject({ translated: 2, needs_retranslate: 1 });

    const byStatus = JSON.parse((await app.inject({ method: 'GET', url: '/ledger?taskId=TP&paged=1&status=needs_retranslate' })).payload);
    expect(byStatus.total).toBe(1);
    expect(byStatus.rows.map((r: { idx: number }) => r.idx)).toEqual([2]);

    const kw = JSON.parse((await app.inject({ method: 'GET', url: '/ledger?taskId=TP&paged=1&sourceKeyword=alpha&targetKeyword=' + encodeURIComponent('贝塔') })).payload);
    expect(kw.rows.map((r: { idx: number }) => r.idx)).toEqual([3]);

    const re = JSON.parse((await app.inject({ method: 'GET', url: '/ledger?taskId=TP&paged=1&regex=1&sourceKeyword=' + encodeURIComponent('^Alpha') })).payload);
    expect(re.rows.map((r: { idx: number }) => r.idx)).toEqual([1]);

    const bad = await app.inject({ method: 'GET', url: '/ledger?taskId=TP&paged=1&regex=1&sourceKeyword=' + encodeURIComponent('(') });
    expect(bad.statusCode).toBe(400);
  });

  it('GET /ledger unpaged rejects oversized tasks with paged hint', async () => {
    const db = storage.db;
    db.exec(`WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM seq WHERE n < 50001) INSERT INTO ledger (task_id, idx, source_hash, source, target, origin, state, created_at) SELECT 'BIGP', n, '', 's' || n, 't' || n, 'free', 'translated', 0 FROM seq`);
    const res = await app.inject({ method: 'GET', url: '/ledger?taskId=BIGP' });
    expect(res.statusCode).toBe(400);
    const body = JSON.parse(res.payload);
    expect(body.total).toBe(50001);
    expect(String(body.error)).toContain('paged=1');
    const paged = JSON.parse((await app.inject({ method: 'GET', url: '/ledger?taskId=BIGP&paged=1&page=1&pageSize=2' })).payload);
    expect(paged.total).toBe(50001);
    expect(paged.rows).toHaveLength(2);
  });

  it('validate-all async job runs in background and reports progress/result', async () => {
    const start = await app.inject({ method: 'POST', url: '/ledger/validate-all', payload: { taskId: 'T', async: true } });
    expect(start.statusCode).toBe(202);
    const started = JSON.parse(start.payload);
    expect(typeof started.jobId).toBe('string');
    expect(started.status).toBe('running');
    let job: { status?: string; summary?: { checked?: number; total?: number }; processed?: number; total?: number } = {};
    for (let i = 0; i < 200; i++) {
      job = JSON.parse((await app.inject({ method: 'GET', url: '/ledger/validate-all/' + started.jobId })).payload);
      if (job.status === 'done' || job.status === 'failed') break;
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(job.status).toBe('done');
    expect(job.summary?.total).toBe(7);
    expect(typeof job.summary?.checked).toBe('number');
    const missing = JSON.parse((await app.inject({ method: 'GET', url: '/ledger/validate-all/nope' })).payload);
    expect(missing.error).toContain('job not found');
    const current = JSON.parse((await app.inject({ method: 'GET', url: '/ledger/validate-all/current' })).payload);
    expect(current.jobId).toBe(started.jobId);
    expect(typeof current.elapsedMs).toBe('number');
    expect(current.etaMs).toBeNull();
    const cancel = await app.inject({ method: 'POST', url: '/ledger/validate-all/' + started.jobId + '/cancel' });
    expect(JSON.parse(cancel.payload).ok).toBe(false);
  });

  it('validateAllEntries honors shouldAbort before processing any row', async () => {
    const db = storage.db;
    const now = Date.now();
    db.prepare("INSERT OR IGNORE INTO tasks (id, profile, status, created_at, updated_at) VALUES ('TC', '', 'pending', ?, ?)").run(now, now);
    db.prepare("INSERT INTO ledger (task_id, idx, source_hash, source, target, origin, state, created_at) VALUES ('TC',1,'','Hello brave new world','Hello brave new world','free','translated',?)").run(now);
    await expect(validateAllEntries({ db, taskId: 'TC', shouldAbort: () => { throw new Error('validate cancelled'); } })).rejects.toThrow('validate cancelled');
    const row = db.prepare("SELECT state FROM ledger WHERE task_id='TC' AND idx=1").get() as { state: string };
    expect(row.state).toBe('translated');
  });
});
