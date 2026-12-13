import { describe, it, expect } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { backfillLedgerState, MIGRATIONS } from '../../../src/infrastructure/storage/migrations.js';
import { createStorage } from '../../../src/infrastructure/storage/storage.js';

/** 旧形状 fixture 库（v2 迁移后、回填前）：ledger 带旧列，state 全为默认 untranslated。 */
function makeFixtureDb(): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE ledger (
      task_id TEXT NOT NULL, idx INTEGER NOT NULL, source_hash TEXT NOT NULL DEFAULT '',
      target TEXT, source TEXT, channel TEXT, node_id TEXT,
      attempts INTEGER DEFAULT 0, error TEXT, duration_ms INTEGER,
      ok INTEGER NOT NULL DEFAULT 0, retranslate INTEGER NOT NULL DEFAULT 0,
      retranslated INTEGER NOT NULL DEFAULT 0, retranslate_reason TEXT,
      state TEXT NOT NULL DEFAULT 'untranslated', state_reason TEXT,
      created_at INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (task_id, idx)
    );
    CREATE TABLE queue (
      task_id TEXT NOT NULL DEFAULT '', idx INTEGER NOT NULL DEFAULT 0,
      source_hash TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'pending',
      failed_source TEXT, preferred_node TEXT, priority INTEGER NOT NULL DEFAULT 0, avoid_node TEXT
    );
    CREATE TABLE entry_versions (
      id INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT NOT NULL DEFAULT '',
      idx INTEGER NOT NULL DEFAULT 0, target TEXT, node_id TEXT,
      selected INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL DEFAULT 0
    );
  `);
  const ins = db.prepare(
    'INSERT INTO ledger (task_id, idx, source, target, channel, ok, retranslate, retranslated, retranslate_reason, error, attempts) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
  );
  // idx, source, target, channel, ok, retranslate, retranslated, oldReason, error, attempts
  const rows: Array<[number, string, string | null, string | null, number, number, number, string | null, string | null, number]> = [
    [1, '42', '42', 'no-translation', 1, 0, 0, null, null, 0],
    [2, 'hello', 'hello', 'no-translation', 1, 0, 0, null, null, 0],
    [3, 's3', '译3', 'free', 1, 0, 1, null, null, 1],
    [4, 's4', '译4', 'reused', 1, 1, 0, 'glossary', null, 1],
    [5, 's5', null, 'free', 0, 1, 0, 'none', null, 3],
    [6, 's6', '译6', 'free', 1, 1, 1, null, null, 1],
    [7, 's7', '旧译7', 'free', 0, 0, 0, null, 'boom', 2],
    [8, 's8', null, 'free', 0, 0, 0, null, null, 0],
    [9, 's9', '译9', 'free', 1, 0, 0, null, 'stale-error', 1],
    [10, 's10', null, 'free', 1, 0, 0, null, null, 1],
    [11, 's11', null, null, 0, 0, 0, null, null, 0],
    [12, 's12', null, 'pending', 0, 0, 0, null, null, 0],
    [13, 's13', '译13', 'free', 1, 0, 0, null, null, 1],
  ];
  for (const r of rows) ins.run('T', r[0], r[1], r[2], r[3], r[4], r[5], r[6], r[7], r[8], r[9]);
  const q = db.prepare('INSERT INTO queue (task_id, idx, status) VALUES (?,?,?)');
  q.run('T', 9, 'done');
  q.run('T', 8, 'failed'); // idx8 规则6 经 queue failed 命中
  q.run('T', 11, 'claimed');
  q.run('T', 3, 'pending');
  q.run('T', 4, 'pending');
  q.run('T', 99, 'pending');
  const v = db.prepare('INSERT INTO entry_versions (task_id, idx, target, selected, created_at) VALUES (?,?,?,?,?)');
  v.run('T', 10, '版本译10', 1, 100);
  v.run('T', 13, '版本A', 1, 100);
  v.run('T', 13, '版本B', 1, 200);
  return db;
}

type LedgerRow = { idx: number; state: string; state_reason: string | null; target: string | null; channel: string | null; error: string | null };
function ledgerByIdx(db: DatabaseSync): Map<number, LedgerRow> {
  const rows = db.prepare("SELECT idx, state, state_reason, target, channel, error FROM ledger WHERE task_id='T' ORDER BY idx").all() as LedgerRow[];
  return new Map(rows.map((r) => [r.idx, r]));
}

describe('backfillLedgerState (§5 fixture)', () => {
  it('九条规则映射 + 附带清理', () => {
    const db = makeFixtureDb();
    const report = backfillLedgerState(db);
    expect(report.skipped).toBe(false);
    expect(report.ruleCounts).toEqual({ '1': 1, '2': 1, '3': 1, '4': 2, '5': 1, '6': 2, '7': 2, '8': 1, '9': 2 });
    expect(report.finalStates).toEqual({
      no_translation: 1, kept_original: 1, retranslated: 1,
      needs_retranslate: 3, failed: 2, translated: 3, untranslated: 2,
    });
    expect(report.targetBackfilled).toBe(1);
    expect(report.errorCleared).toBe(1);
    expect(report.channelPendingCleared).toBe(1);
    expect(report.selectedCleared).toBe(1);
    expect(report.queueDeletedTerminal).toBe(2);
    expect(report.queueClaimedToPending).toBe(1);
    expect(report.queueDeletedPendingTerminal).toBe(2);

    const byIdx = ledgerByIdx(db);
    expect(byIdx.get(1)).toMatchObject({ state: 'no_translation', state_reason: 'numeric' });
    expect(byIdx.get(2)).toMatchObject({ state: 'kept_original', state_reason: 'keep_original' });
    expect(byIdx.get(3)).toMatchObject({ state: 'retranslated', state_reason: null });
    expect(byIdx.get(4)).toMatchObject({ state: 'needs_retranslate', state_reason: 'glossary' });
    expect(byIdx.get(5)).toMatchObject({ state: 'needs_retranslate', state_reason: 'manual' });
    expect(byIdx.get(6)).toMatchObject({ state: 'needs_retranslate', state_reason: 'manual' });
    expect(byIdx.get(7)).toMatchObject({ state: 'failed', error: 'boom' });
    expect(byIdx.get(8)).toMatchObject({ state: 'failed' });
    expect(byIdx.get(9)).toMatchObject({ state: 'translated', error: null });
    expect(byIdx.get(10)).toMatchObject({ state: 'translated', target: '版本译10' });
    expect(byIdx.get(11)).toMatchObject({ state: 'untranslated' });
    expect(byIdx.get(12)).toMatchObject({ state: 'untranslated', channel: null });
    expect(byIdx.get(13)).toMatchObject({ state: 'translated' });

    const queueRows = db.prepare("SELECT idx, status FROM queue WHERE task_id='T' ORDER BY idx").all() as Array<{ idx: number; status: string }>;
    expect(queueRows).toEqual([
      { idx: 4, status: 'pending' },
      { idx: 11, status: 'pending' },
    ]);

    const versions13 = db.prepare("SELECT target, selected FROM entry_versions WHERE task_id='T' AND idx=13 ORDER BY created_at").all() as Array<{ target: string; selected: number }>;
    expect(versions13).toEqual([
      { target: '版本A', selected: 0 },
      { target: '版本B', selected: 1 },
    ]);
    db.close();
  });

  it('dryRun 只计算不落盘；重复执行幂等', () => {
    const db = makeFixtureDb();
    const dry = backfillLedgerState(db, { dryRun: true });
    expect(dry.finalStates.translated).toBe(3);
    expect(ledgerByIdx(db).get(9)?.state).toBe('untranslated');
    backfillLedgerState(db);
    const again = backfillLedgerState(db);
    expect(again.finalStates).toEqual(dry.finalStates);
    // 幂等语义：已回填行跳过、state 分布不变；第二跑仅规则9 行（untranslated）重算
    expect(again.ruleCounts).toEqual({ '9': 2 });
    db.close();
  });

  it('v3 迁移按 state_reason 拆分 untranslatable 为 kept_original/gate_failed', () => {
    const db = new DatabaseSync(':memory:');
    db.exec(`CREATE TABLE ledger (task_id TEXT NOT NULL, idx INTEGER NOT NULL, source_hash TEXT NOT NULL DEFAULT '', state TEXT NOT NULL DEFAULT 'untranslated', state_reason TEXT, created_at INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (task_id, idx))`);
    const ins = db.prepare("INSERT INTO ledger (task_id, idx, state, state_reason) VALUES ('T', ?, 'untranslatable', ?)");
    ins.run(0, 'keep_original');
    ins.run(1, 'gate');
    ins.run(2, 'structure');
    ins.run(3, null);
    const v3 = MIGRATIONS.find((m) => m.version === 3);
    expect(v3).toBeTruthy();
    v3?.up(db);
    const rows = db.prepare("SELECT idx, state FROM ledger WHERE task_id='T' ORDER BY idx").all() as Array<{ idx: number; state: string }>;
    expect(rows).toEqual([
      { idx: 0, state: 'kept_original' },
      { idx: 1, state: 'gate_failed' },
      { idx: 2, state: 'gate_failed' },
      { idx: 3, state: 'gate_failed' },
    ]);
    // 幂等：重复执行不报错、不变
    v3?.up(db);
    expect((db.prepare("SELECT COUNT(*) c FROM ledger WHERE state='untranslatable'").get() as { c: number }).c).toBe(0);
    db.close();
  });

  it('新鲜库（无旧列）守卫跳过', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ts-bf-'));
    const s = createStorage(join(dir, 't.sqlite'));
    const report = backfillLedgerState(s.db);
    expect(report.skipped).toBe(true);
    s.close();
    rmSync(dir, { recursive: true, force: true });
  });
});
