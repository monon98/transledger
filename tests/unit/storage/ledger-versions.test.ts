import { describe, it, expect } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { listLedgerVersionRowsByStates } from '../../../src/infrastructure/storage/repositories/ledger.js';

function makeDb(): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE ledger (
      task_id TEXT NOT NULL, idx INTEGER NOT NULL, source_hash TEXT NOT NULL DEFAULT '',
      target TEXT, source TEXT, channel TEXT, node_id TEXT,
      attempts INTEGER DEFAULT 0, error TEXT, duration_ms INTEGER,
      ok INTEGER NOT NULL DEFAULT 0, state TEXT NOT NULL DEFAULT 'untranslated',
      state_reason TEXT, created_at INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (task_id, idx)
    );
  `);
  const ins = db.prepare('INSERT INTO ledger (task_id, idx, source, target, state, state_reason, error) VALUES (?,?,?,?,?,?,?)');
  ins.run('T', 1, 'src1', '旧译1', 'needs_retranslate', 'term', 'term_mismatch');
  ins.run('T', 2, 'src2', '译2', 'retranslated', null, null);
  ins.run('T', 3, 'src3', '译3', 'translated', null, null);
  return db;
}

describe('listLedgerVersionRowsByStates', () => {
  it('按状态过滤并透传标记原因与失败检查', () => {
    const db = makeDb();
    const rows = listLedgerVersionRowsByStates(db, 'T', ['retranslated', 'needs_retranslate']);
    expect(rows.map((r) => r.idx)).toEqual([1, 2]);
    expect(rows[0].state).toBe('needs_retranslate');
    expect(rows[0].state_reason).toBe('term');
    expect(rows[0].error).toBe('term_mismatch');
    expect(rows[1].state).toBe('retranslated');
    expect(rows[1].state_reason ?? null).toBeNull();
  });
});
