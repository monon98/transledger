import { describe, it, expect, beforeEach } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import {
  countLedgerAggregatesByTasks,
  countLedgerDoneAltByTask,
  markLedgerRetranslate,
  markLedgerNeedsRetranslate,
} from '../../../src/infrastructure/storage/repositories/ledger.js';

/** 最小 schema：台账标记与聚合查询涉及的表（tasks 状态回置需要 tasks 表）。 */
function makeDb(): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE tasks (
      id TEXT PRIMARY KEY, status TEXT NOT NULL DEFAULT 'pending',
      created_at INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL DEFAULT 0,
      name TEXT, display_name TEXT, profile TEXT DEFAULT ''
    );
    CREATE TABLE ledger (
      task_id TEXT NOT NULL, idx INTEGER NOT NULL, source_hash TEXT NOT NULL DEFAULT '',
      target TEXT, source TEXT, channel TEXT, node_id TEXT,
      attempts INTEGER DEFAULT 0, error TEXT, duration_ms INTEGER,
      ok INTEGER NOT NULL DEFAULT 0, state TEXT NOT NULL DEFAULT 'untranslated',
      state_reason TEXT, created_at INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (task_id, idx)
    );
    CREATE TABLE queue (
      task_id TEXT NOT NULL DEFAULT '', idx INTEGER NOT NULL DEFAULT 0,
      source_hash TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'pending',
      failed_source TEXT, preferred_node TEXT, priority INTEGER NOT NULL DEFAULT 0,
      avoid_node TEXT
    );
    CREATE TABLE entry_versions (
      id INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT NOT NULL DEFAULT '',
      idx INTEGER NOT NULL DEFAULT 0, target TEXT, node_id TEXT,
      selected INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL DEFAULT 0
    );
  `);
  return db;
}

function insertTask(db: DatabaseSync, id: string, status: string): void {
  db.prepare('INSERT INTO tasks (id, status) VALUES (?,?)').run(id, status);
}

function insertEntry(db: DatabaseSync, idx: number, state: string, target: string | null): void {
  db.prepare('INSERT INTO ledger (task_id, idx, source, target, state, source_hash) VALUES (?,?,?,?,?,?)')
    .run('T', idx, 'src' + idx, target, state, 'h' + idx);
}

function taskStatus(db: DatabaseSync): string {
  const row = db.prepare("SELECT status FROM tasks WHERE id='T'").get() as { status?: unknown } | undefined;
  return String(row?.status ?? '');
}

function ledgerState(db: DatabaseSync, idx: number): string {
  const row = db.prepare('SELECT state FROM ledger WHERE task_id=? AND idx=?').get('T', idx) as { state?: unknown } | undefined;
  return String(row?.state ?? '');
}

describe('ledger progress aggregate: 已结算口径', () => {
  let db: DatabaseSync;
  beforeEach(() => {
    db = makeDb();
    insertTask(db, 'T', 'done');
    insertEntry(db, 1, 'translated', '译1');
    insertEntry(db, 2, 'translated', '译2');
    insertEntry(db, 3, 'needs_retranslate', '旧译3');
    insertEntry(db, 4, 'no_translation', 'src4');
    insertEntry(db, 5, 'kept_original', 'src5');
    insertEntry(db, 6, 'retranslated', '译6');
    insertEntry(db, 7, 'untranslated', null);
  });

  it('done 只计 translated/no_translation/kept_original（需重译与待选择不计）', () => {
    const agg = countLedgerAggregatesByTasks(db, ['T']).get('T')!;
    expect(agg.total).toBe(7);
    expect(agg.done).toBe(4);
    expect(agg.needsRetranslate).toBe(1);
    expect(agg.pendingSelection).toBe(1);
    expect(agg.noTranslation).toBe(1);
  });

  it('countLedgerDoneAltByTask 与聚合 done 同口径', () => {
    expect(countLedgerDoneAltByTask(db, 'T')).toBe(4);
  });
});

describe('标记重译回置任务状态', () => {
  let db: DatabaseSync;
  beforeEach(() => {
    db = makeDb();
    insertEntry(db, 1, 'translated', '译1');
  });

  it('markLedgerRetranslate 把 done 任务回置 pending 并入队', () => {
    insertTask(db, 'T', 'done');
    expect(markLedgerRetranslate(db, 'T', 1)).toBe(1);
    expect(ledgerState(db, 1)).toBe('needs_retranslate');
    expect(taskStatus(db)).toBe('pending');
    const q = db.prepare("SELECT COUNT(*) c FROM queue WHERE task_id='T' AND idx=1 AND status='pending'").get() as { c?: unknown };
    expect(Number(q?.c ?? 0)).toBe(1);
  });

  it('markLedgerNeedsRetranslate（校验路径）同样回置 done', () => {
    insertTask(db, 'T', 'done');
    expect(markLedgerNeedsRetranslate(db, 'T', 1, 'qa')).toBe(1);
    expect(taskStatus(db)).toBe('pending');
  });

  it('运行中任务不被回置', () => {
    insertTask(db, 'T', 'running');
    expect(markLedgerRetranslate(db, 'T', 1)).toBe(1);
    expect(taskStatus(db)).toBe('running');
  });

  it('无标记生效时不回置（状态门禁拒绝）', () => {
    insertTask(db, 'T', 'done');
    insertEntry(db, 2, 'no_translation', 'src2');
    expect(markLedgerRetranslate(db, 'T', 2)).toBe(0);
    expect(taskStatus(db)).toBe('done');
  });

  it('显式 includeNoTranslation 可强制重置 no_translation 并入队/回置 done', () => {
    insertTask(db, 'T', 'done');
    insertEntry(db, 2, 'no_translation', 'src2');
    expect(markLedgerRetranslate(db, 'T', 2, 'manual', { includeNoTranslation: true })).toBe(1);
    const row = db.prepare("SELECT state, state_reason, target FROM ledger WHERE task_id='T' AND idx=2").get() as { state: string; state_reason: string | null; target: string | null };
    expect(row).toMatchObject({ state: 'needs_retranslate', state_reason: 'manual', target: 'src2' });
    expect(taskStatus(db)).toBe('pending');
    const q = db.prepare("SELECT COUNT(*) c FROM queue WHERE task_id='T' AND idx=2 AND status='pending'").get() as { c?: unknown };
    expect(Number(q?.c ?? 0)).toBe(1);
  });
});
