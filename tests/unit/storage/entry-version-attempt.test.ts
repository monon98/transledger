import { describe, it, expect, beforeEach } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import {
  recordEntryVersionAttempt,
  listEntryVersionsByTask,
} from '../../../src/infrastructure/storage/repositories/versions.js';

/** 最小 schema：版本入册只涉及 entry_versions（sourceHash 传空串，不查台账）。 */
function makeDb(): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE entry_versions (
      id INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT NOT NULL DEFAULT '',
      idx INTEGER NOT NULL DEFAULT 0, source_hash TEXT NOT NULL DEFAULT '',
      target TEXT, node_id TEXT,
      selected INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL DEFAULT 0
    );
  `);
  return db;
}

describe('recordEntryVersionAttempt 版本入册', () => {
  let db: DatabaseSync;
  beforeEach(() => { db = makeDb(); });

  it('无版本行时首次入册成功，并留痕重译前旧译文（回归：parse(undefined) 抛错吞入册）', () => {
    const inserted = recordEntryVersionAttempt(db, 'T1', 1, '新译文', 'node-a', '旧译文', 'Source text');
    expect(inserted).toBe(true);
    const rows = listEntryVersionsByTask(db, 'T1').filter(r => Number(r.idx) === 1);
    expect(rows.length).toBe(2);
    expect(String(rows[0].target)).toBe('旧译文');
    expect(String(rows[1].target)).toBe('新译文');
    expect(rows.every(r => Number(r.selected ?? 0) === 0)).toBe(true);
    expect(Number(rows[0].created_at)).toBeLessThan(Number(rows[1].created_at));
  });

  it('无版本行且旧译文等于源文（存量待选择形态）时只入册新文本', () => {
    const inserted = recordEntryVersionAttempt(db, 'T1', 2, '候选译文', 'node-a', 'Source two', 'Source two');
    expect(inserted).toBe(true);
    const rows = listEntryVersionsByTask(db, 'T1').filter(r => Number(r.idx) === 2);
    expect(rows.length).toBe(1);
    expect(String(rows[0].target)).toBe('候选译文');
  });

  it('无版本行且无旧译文时只入册新文本', () => {
    expect(recordEntryVersionAttempt(db, 'T1', 3, '译文三', 'node-a', '', 'Source three')).toBe(true);
    expect(listEntryVersionsByTask(db, 'T1').filter(r => Number(r.idx) === 3).length).toBe(1);
  });

  it('已有最新版本且文本相同时不重复入册', () => {
    recordEntryVersionAttempt(db, 'T1', 4, '译文四', 'node-a', '', 'Source four');
    expect(recordEntryVersionAttempt(db, 'T1', 4, '译文四', 'node-b', '', 'Source four')).toBe(false);
    expect(listEntryVersionsByTask(db, 'T1').filter(r => Number(r.idx) === 4).length).toBe(1);
  });

  it('已有最新版本且文本不同时追加新版本', () => {
    recordEntryVersionAttempt(db, 'T1', 5, '第一版', 'node-a', '', 'Source five');
    expect(recordEntryVersionAttempt(db, 'T1', 5, '第二版', 'node-b', '', 'Source five')).toBe(true);
    const rows = listEntryVersionsByTask(db, 'T1').filter(r => Number(r.idx) === 5);
    expect(rows.length).toBe(2);
    expect(String(rows[1].target)).toBe('第二版');
    expect(String(rows[1].node_id)).toBe('node-b');
  });

  it('空白文本不入册', () => {
    expect(recordEntryVersionAttempt(db, 'T1', 6, '  ', 'node-a', '旧译文', 'Source six')).toBe(false);
    expect(listEntryVersionsByTask(db, 'T1').length).toBe(0);
  });
});
