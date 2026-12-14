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
});
