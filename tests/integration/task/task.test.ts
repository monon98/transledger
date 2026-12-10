import { describe, it, expect } from 'vitest';
import { mkdtempSync, rmSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createTaskContext } from '../../../src/application/task/task-context.js';
import { cleanupTaskFiles, canDeleteTask } from '../../../src/application/task/cleanup.js';

describe('task isolation (WP3.3)', () => {
  it('two tasks have independent workDirs and queues', () => {
    const base = mkdtempSync(join(tmpdir(), 'ts-'));
    const a = createTaskContext(base, 'task-a');
    const b = createTaskContext(base, 'task-b');
    expect(a.workDir).not.toBe(b.workDir);
    expect(a.dbPath).not.toBe(b.dbPath);
    expect(a.logPath).not.toBe(b.logPath);
    rmSync(base, { recursive: true, force: true });
  });
});

describe('task cleanup (WP3.5)', () => {
  it('cleanup removes process files but keeps output', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ts-'));
    const work = join(dir, 'work', 't1');
    mkdirSync(join(work, 'queue'), { recursive: true });
    mkdirSync(join(work, 'checkpoint'), { recursive: true });
    mkdirSync(join(work, 'intermediate'), { recursive: true });
    mkdirSync(join(work, 'output'), { recursive: true });
    writeFileSync(join(work, 'output', 'out.json'), '{}');
    await cleanupTaskFiles(work, true);
    expect(existsSync(join(work, 'queue'))).toBe(false);
    expect(existsSync(join(work, 'checkpoint'))).toBe(false);
    expect(existsSync(join(work, 'intermediate'))).toBe(false);
    expect(existsSync(join(work, 'output', 'out.json'))).toBe(true);
    rmSync(dir, { recursive: true, force: true });
  });

  it('canDeleteTask blocks without export', () => {
    expect(canDeleteTask(false).ok).toBe(false);
    expect(canDeleteTask(true).ok).toBe(true);
  });
});
