import { describe, it, expect } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createStorage } from '../../../src/infrastructure/storage/storage.js';
import { appendLedger, getLedger } from '../../../src/infrastructure/storage/ledger.js';
import { enqueue, claimNext, markDone } from '../../../src/infrastructure/storage/queue.js';
import { saveCheckpoint, loadCheckpoint } from '../../../src/infrastructure/storage/checkpoint.js';

describe('storage', () => {
  it('ledger append + get', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ts-'));
    const dbPath = join(dir, 't.sqlite');
    const s = createStorage(dbPath);
    appendLedger(s.db, { taskId: 't1', idx: 0, sourceHash: 'h', target: 'hi', attempts: 1, ok: true });
    const g = getLedger(s.db, 't1', 0);
    expect(g?.target).toBe('hi');
    s.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('queue claim + done', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ts-'));
    const dbPath = join(dir, 't.sqlite');
    const s = createStorage(dbPath);
    enqueue(s.db, 't1', 0, 'h0');
    enqueue(s.db, 't1', 1, 'h1');
    const c = claimNext(s.db, 't1');
    expect(c?.idx).toBe(0);
    markDone(s.db, 't1', 0);
    const c2 = claimNext(s.db, 't1');
    expect(c2?.idx).toBe(1);
    s.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('checkpoint save + load + checksum', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ts-'));
    const dbPath = join(dir, 't.sqlite');
    const s = createStorage(dbPath);
    saveCheckpoint(s.db, 't1', { stage: 'prepare', data: { n: 5 } });
    const cp = loadCheckpoint(s.db, 't1');
    expect(cp?.stage).toBe('prepare');
    expect((cp?.data as any).n).toBe(5);
    s.close();
    rmSync(dir, { recursive: true, force: true });
  });
});
