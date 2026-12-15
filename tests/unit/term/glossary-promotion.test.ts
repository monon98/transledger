import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createStorage } from '../../../src/infrastructure/storage/storage.js';
import { insertGlossaryRow, listGlossaryByTask, promoteGlossaryTerm } from '../../../src/infrastructure/storage/repositories/glossary.js';

describe('promoteGlossaryTerm (19 号清单 #2)', () => {
  let dir: string | null = null;
  let storage: ReturnType<typeof createStorage> | null = null;

  const open = () => {
    dir = mkdtempSync(join(tmpdir(), 'ts-gloss-promote-'));
    storage = createStorage(join(dir, 'test.db'));
    return storage.db;
  };

  afterEach(() => {
    try { storage?.close(); } catch {}
    storage = null;
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = null;
  });

  it('does not promote a term that exists in only one task', () => {
    const db = open();
    insertGlossaryRow(db, { term: 'Zephyr', kind: 'fixed', target: '泽菲尔', taskId: 'task-a', retranslate: 0, count: 3, createdAt: 100, source: 'extracted' });
    expect(promoteGlossaryTerm(db, 'Zephyr', 999)).toBe(false);
    expect(listGlossaryByTask(db, '')).toHaveLength(0);
  });

  it('promotes to a global fixed row once a second task has the term', () => {
    const db = open();
    insertGlossaryRow(db, { term: 'Zephyr', kind: 'keep', target: '', taskId: 'task-a', retranslate: 0, count: 2, createdAt: 100, source: 'extracted' });
    insertGlossaryRow(db, { term: 'Zephyr', kind: 'fixed', target: '泽菲尔之刃', taskId: 'task-b', retranslate: 0, count: 4, createdAt: 200, source: 'manual' });
    expect(promoteGlossaryTerm(db, 'Zephyr', 999)).toBe(true);
    const global = listGlossaryByTask(db, '');
    expect(global).toHaveLength(1);
    expect(global[0]!.kind).toBe('fixed');
    expect(global[0]!.target).toBe('泽菲尔之刃');
    expect(global[0]!.count).toBe(6);
    expect(global[0]!.source).toBe('manual');
    // 已有全局行后不再重复提升
    expect(promoteGlossaryTerm(db, 'Zephyr', 1000)).toBe(false);
    expect(listGlossaryByTask(db, '')).toHaveLength(1);
  });

  it('promotes keep-only terms as a global keep row with empty target', () => {
    const db = open();
    insertGlossaryRow(db, { term: 'Aether', kind: 'keep', target: '', taskId: 'task-a', retranslate: 0, count: 1, createdAt: 100, source: 'extracted' });
    insertGlossaryRow(db, { term: 'Aether', kind: 'keep', target: '', taskId: 'task-b', retranslate: 0, count: 5, createdAt: 200, source: 'extracted' });
    expect(promoteGlossaryTerm(db, 'Aether', 999)).toBe(true);
    const global = listGlossaryByTask(db, '');
    expect(global).toHaveLength(1);
    expect(global[0]!.kind).toBe('keep');
    expect(global[0]!.target ?? '').toBe('');
    expect(global[0]!.count).toBe(6);
    expect(global[0]!.source).toBe('extracted');
  });
});
