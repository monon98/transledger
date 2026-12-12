import { describe, it, expect } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createStorage } from '../../../src/infrastructure/storage/storage.js';
import { saveCheckpoint, loadCheckpoint } from '../../../src/infrastructure/storage/checkpoint.js';
import { enqueue, claimNext, deleteQueueEntry } from '../../../src/infrastructure/storage/queue.js';

describe('breakpoint recovery (WP1.8)', () => {
  it('reopens db and resumes remaining queue items', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ts-'));
    const dbPath = join(dir, 't.sqlite');
    const s1 = createStorage(dbPath);
    for (let i = 0; i < 10; i++) enqueue(s1.db, 't1', i, `h${i}`);
    // translate first 5
    for (let i = 0; i < 5; i++) { const c = claimNext(s1.db, 't1'); if (c) deleteQueueEntry(s1.db, 't1', c.idx); }
    saveCheckpoint(s1.db, 't1', { stage: 'translate', data: { done: 5 } });
    s1.close();
    // reopen
    const s2 = createStorage(dbPath);
    const cp = loadCheckpoint(s2.db, 't1');
    expect(cp?.stage).toBe('translate');
    expect((cp?.data as any).done).toBe(5);
    // remaining 5
    let remaining = 0;
    while (claimNext(s2.db, 't1')) remaining++;
    expect(remaining).toBe(5);
    s2.close();
    rmSync(dir, { recursive: true, force: true });
  });
});