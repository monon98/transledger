import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify from 'fastify';
import { createStorage } from '../../../src/infrastructure/storage/storage.js';
import { registerLedgerRoutes } from '../../../src/presentation/http/routes/ledger-routes.js';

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
    const ins = db.prepare('INSERT INTO ledger (task_id, idx, source_hash, source, target, channel, state, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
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
    expect(body).toMatchObject({ ok: true, total: 7, checked: 5, passed: 2, needsRetranslate: 3, skipped: 2 });
    expect(body.byReason).toEqual({ term: 0, qa: 2, term_qa: 1 });
    const rows = storage.db.prepare("SELECT idx, state, state_reason FROM ledger WHERE task_id='T' ORDER BY idx").all() as Array<{ idx: number; state: string; state_reason: string | null }>;
    const byIdx = new Map(rows.map((r) => [r.idx, r]));
    expect(byIdx.get(2)).toMatchObject({ state: 'needs_retranslate', state_reason: 'term+qa' });
    expect(byIdx.get(3)).toMatchObject({ state: 'needs_retranslate', state_reason: 'qa' });
    expect(byIdx.get(4)).toMatchObject({ state: 'needs_retranslate', state_reason: 'qa' });
    expect(byIdx.get(1)?.state).toBe('translated');
    expect(byIdx.get(7)?.state).toBe('retranslated');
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
    expect(body).toMatchObject({ ok: true, affected: 2 });
    const row1 = storage.db.prepare("SELECT target, state, state_reason FROM ledger WHERE task_id='T' AND idx=1").get() as { target: string; state: string; state_reason: string | null };
    expect(row1).toMatchObject({ target: 'You have 10 mana', state: 'untranslatable', state_reason: 'keep_original' });
    const row5 = storage.db.prepare("SELECT state FROM ledger WHERE task_id='T' AND idx=5").get() as { state: string };
    expect(row5.state).toBe('no_translation');
  });
});
