import { describe, it, expect } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createStorage } from '../../../src/infrastructure/storage/storage.js';
import { saveCheckpoint, loadCheckpoint } from '../../../src/infrastructure/storage/checkpoint.js';
import { enqueue, claimNext, markDone } from '../../../src/infrastructure/storage/queue.js';

describe('checkpoint recovery (WP1.8)', () => {
  it('resume from ledger: only unprocessed remain', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ts-'));
    const dbPath = join(dir, 't.sqlite');
    const s = createStorage(dbPath);
    enqueue(s.db, 't1', 0, 'h0');
    enqueue(s.db, 't1', 1, 'h1');
    enqueue(s.db, 't1', 2, 'h2');
    markDone(s.db, 't1', 0);
    markDone(s.db, 't1', 1);
    const next = claimNext(s.db, 't1');
    expect(next?.idx).toBe(2);
    s.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('damaged checkpoint throws checksum mismatch', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ts-'));
    const dbPath = join(dir, 't.sqlite');
    const s = createStorage(dbPath);
    saveCheckpoint(s.db, 't1', { stage: 'prepare', data: { n: 5 } });
    // corrupt data
    s.db.prepare("UPDATE checkpoint SET data='{\"n\":999}' WHERE task_id='t1'").run();
    expect(() => loadCheckpoint(s.db, 't1')).toThrow(/checksum mismatch/);
    s.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('valid checkpoint round-trips', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ts-'));
    const dbPath = join(dir, 't.sqlite');
    const s = createStorage(dbPath);
    saveCheckpoint(s.db, 't1', { stage: 'translate', data: { done: 3 } });
    const cp = loadCheckpoint(s.db, 't1');
    expect(cp?.stage).toBe('translate');
    expect((cp?.data as any).done).toBe(3);
    s.close();
    rmSync(dir, { recursive: true, force: true });
  });
});
