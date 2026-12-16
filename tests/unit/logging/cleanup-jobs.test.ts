import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync, utimesSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, basename } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { createStorage } from '../../../src/infrastructure/storage/storage.js';
import { runCleanup } from '../../../src/runtime/daemon/cleanup-jobs.js';
import { env } from '../../../src/config/env.js';

describe('runCleanup rotated-log handling', () => {
  let dir: string | null = null;
  let storage: ReturnType<typeof createStorage> | null = null;

  afterEach(() => {
    try { storage?.close(); } catch {}
    storage = null;
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = null;
  });

  it('gzips rotated files older than 1h, deletes expired ones, keeps current log', async () => {
    dir = mkdtempSync(join(tmpdir(), 'ts-cleanup-'));
    storage = createStorage(join(dir, 'test.db'));
    // 在当前 LOG_PATH 同目录工作（env 在导入时求值，改 process.env 不一定生效）
    const logDir = dirname(env.LOG_PATH);
    const base = basename(env.LOG_PATH);
    const stamp = `${Date.now()}`;
    const current = join(logDir, `${base}.${stamp}-current`);
    const oldForGzip = join(logDir, `${base}.${stamp}-gzipme`);
    const expired = join(logDir, `${base}.${stamp}-expired`);
    const gzContent = 'rotated log line\n'.repeat(50);
    writeFileSync(current, 'current log\n');
    writeFileSync(oldForGzip, gzContent);
    writeFileSync(expired, 'expired log\n');
    const twoHoursAgo = new Date(Date.now() - 2 * 3600_000);
    const thirtyOneDaysAgo = new Date(Date.now() - 31 * 86400_000);
    utimesSync(oldForGzip, twoHoursAgo, twoHoursAgo);
    utimesSync(expired, thirtyOneDaysAgo, thirtyOneDaysAgo);

    await runCleanup(storage, () => {}, () => {});

    // 当前日志与伪当前文件保留；过期文件删除；2 小时前文件被 gzip 且原文件移除、内容可解压还原
    expect(existsSync(current)).toBe(true);
    expect(existsSync(expired)).toBe(false);
    expect(existsSync(oldForGzip)).toBe(false);
    expect(existsSync(`${oldForGzip}.gz`)).toBe(true);
    expect(gunzipSync(readFileSync(`${oldForGzip}.gz`)).toString('utf8')).toBe(gzContent);
    rmSync(current, { force: true });
    rmSync(`${oldForGzip}.gz`, { force: true });
  });

  it('cleanup deletes task glossary for expired pending_delete tasks and orphan glossary rows, keeps global rows', async () => {
    dir = mkdtempSync(join(tmpdir(), 'ts-cleanup-'));
    storage = createStorage(join(dir, 'test.db'));
    const db = storage.db;
    const now = Date.now();
    db.prepare('INSERT INTO tasks (id, profile, status, created_at, updated_at) VALUES (?,?,?,?,?)').run('ALIVE', '', 'pending', now, now);
    db.prepare('INSERT INTO tasks (id, profile, status, created_at, updated_at, delete_after) VALUES (?,?,?,?,?,?)')
      .run('DELAYED', '', 'pending_delete', now - 1000, now, now - 1);
    const insG = db.prepare('INSERT INTO glossary (term, kind, target, task_id, created_at) VALUES (?,?,?,?,?)');
    insG.run('保留术语', 'fixed', '保留译文', 'ALIVE', now);
    insG.run('全局术语', 'fixed', '全局译文', '', now);
    insG.run('延迟删除术语', 'fixed', '延迟译文', 'DELAYED', now);
    insG.run('孤儿术语', 'fixed', '孤儿译文', 'GONE', now);
    db.prepare('INSERT INTO entry_versions (task_id, idx, target, node_id, selected, created_at) VALUES (?,?,?,?,?,?)')
      .run('DELAYED', 1, '旧译文', 'free', 0, now);
    const insB = db.prepare('INSERT INTO entry_backups (task_id, idx, target, node_id, created_at) VALUES (?,?,?,?,?)');
    insB.run('DELAYED', 1, '旧译文', 'free', now);
    insB.run('ORPHAN', 1, '孤儿旧译文', 'free', now);

    await runCleanup(storage, () => {}, () => {});

    const taskRow = db.prepare("SELECT COUNT(*) AS c FROM tasks WHERE id='DELAYED'").get() as { c: number };
    expect(Number(taskRow.c)).toBe(0);
    const versionsRow = db.prepare("SELECT COUNT(*) AS c FROM entry_versions WHERE task_id='DELAYED'").get() as { c: number };
    expect(Number(versionsRow.c)).toBe(0);
    const backupsRow = db.prepare('SELECT COUNT(*) AS c FROM entry_backups').get() as { c: number };
    expect(Number(backupsRow.c)).toBe(0);
    const left = db.prepare('SELECT term, task_id FROM glossary').all() as { term: string; task_id: string }[];
    expect(left.map((r) => `${r.term}:${r.task_id}`).sort()).toEqual(['保留术语:ALIVE', '全局术语:'].sort());
  });
});
