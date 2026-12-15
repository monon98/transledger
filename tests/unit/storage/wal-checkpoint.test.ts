import { describe, it, expect } from 'vitest';
import { openDb, checkpointWal } from '../../../src/infrastructure/storage/db.js';

describe('checkpointWal', () => {
  it('内存库返回检查点计数且不抛错', () => {
    const db = openDb(':memory:');
    try {
      db.exec('CREATE TABLE t (x)');
      db.prepare('INSERT INTO t VALUES (?)').run(1);
      const cp = checkpointWal(db);
      expect(cp).not.toBeNull();
      expect(cp!.busy).toBe(0);
      expect(typeof cp!.log).toBe('number');
      expect(typeof cp!.checkpointed).toBe('number');
    } finally {
      db.close();
    }
  });

  it('连续两次检查点均成功', () => {
    const db = openDb(':memory:');
    try {
      expect(checkpointWal(db)).not.toBeNull();
      expect(checkpointWal(db)).not.toBeNull();
    } finally {
      db.close();
    }
  });
});
