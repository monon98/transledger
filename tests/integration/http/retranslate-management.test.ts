import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify from 'fastify';
import pino from 'pino';
import { createStorage } from '../../../src/infrastructure/storage/storage.js';
import { registerLedgerRoutes } from '../../../src/presentation/http/routes/ledger-routes.js';
import { registerTasksRoutes } from '../../../src/presentation/http/routes/tasks-routes.js';
import { sanitizeName, errMsg, rowCount, getRetentionDays } from '../../../src/presentation/http/http-helpers.js';

interface ManagedPage {
  entries: Array<{ idx: number; state: string; versions: unknown[]; backupTarget: string | null }>;
  total: number;
  page: number;
  pageSize: number;
  stateCounts: { retranslated: number; needs_retranslate: number };
}

describe('retranslate management API', () => {
  let app: ReturnType<typeof Fastify>;
  let storage: ReturnType<typeof createStorage>;
  let tmpDir: string;

  beforeAll(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), 'retranslate-management-'));
    storage = createStorage(join(tmpDir, 'test.db'));
    app = Fastify();
    registerLedgerRoutes({ app, storage });
    registerTasksRoutes({
      app, storage,
      broadcast: () => {},
      log: pino({ enabled: false }),
      sanitizeName, errMsg, rowCount, getRetentionDays,
      runStats: new Map(), taskStopFlags: new Map(), runningTasks: new Set(),
      importingTasks: new Set(), cancelledImports: new Set(),
      getTermAnalysisState: () => ({ complete: true, skipped: false, terms: 0, error: null }),
    });
    await app.ready();
    const db = storage.db;
    const now = Date.now();
    const insTask = db.prepare('INSERT INTO tasks (id, profile, status, created_at, updated_at) VALUES (?,?,?,?,?)');
    insTask.run('RP', '', 'pending', now, now);
    insTask.run('CB', '', 'pending', now, now);
    const insLedger = db.prepare('INSERT INTO ledger (task_id, idx, source_hash, source, target, origin, state, state_reason, created_at) VALUES (?,?,?,?,?,?,?,?,?)');
    for (const [idx, state] of [
      [1, 'needs_retranslate'],
      [2, 'retranslated'],
      [3, 'retranslated'],
      [4, 'kept_original'],
      [5, 'needs_retranslate'],
      [6, 'translated'],
    ] as Array<[number, string]>) {
      insLedger.run('RP', idx, '', `source-${idx}`, `target-${idx}`, 'free', state, null, now);
    }
    insLedger.run('CB', 1, '', 'Good night', 'Good night', 'free', 'retranslated', 'gate', now);
    insLedger.run('CB', 2, '', 'No candidates', 'No candidates', 'free', 'needs_retranslate', 'gate', now);
    const insVersion = db.prepare('INSERT INTO entry_versions (task_id, idx, target, node_id, selected, created_at) VALUES (?,?,?,?,?,?)');
    insVersion.run('CB', 1, '旧候选', 'n-old', 1, now - 100);
    insVersion.run('CB', 1, '最新非空候选', 'n-new', 0, now - 50);
    insVersion.run('CB', 1, '   ', 'n-blank', 0, now);
  });

  afterAll(async () => {
    try { await app.close(); } catch {}
    try { storage.close(); } catch {}
    try { rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  });

  it('按状态分页且将待选择排前，分组总数不随页变化', async () => {
    const p1 = await app.inject({ method: 'GET', url: '/tasks/RP/versions?managed=1&paged=1&page=1&pageSize=2' });
    expect(p1.statusCode).toBe(200);
    const first = JSON.parse(p1.payload) as ManagedPage;
    expect(first).toMatchObject({ total: 4, page: 1, pageSize: 2, stateCounts: { retranslated: 2, needs_retranslate: 2 } });
    expect(first.entries.map((e) => [e.idx, e.state])).toEqual([[2, 'retranslated'], [3, 'retranslated']]);
    expect(first.entries.every((e) => e.state === 'retranslated' || e.state === 'needs_retranslate')).toBe(true);

    const p2 = await app.inject({ method: 'GET', url: '/tasks/RP/versions?managed=1&paged=1&page=2&pageSize=2' });
    const second = JSON.parse(p2.payload) as ManagedPage;
    expect(second.entries.map((e) => [e.idx, e.state])).toEqual([[1, 'needs_retranslate'], [5, 'needs_retranslate']]);
    expect(second.stateCounts).toEqual(first.stateCounts);
    expect(second.total).toBe(4);

    const pastEnd = await app.inject({ method: 'GET', url: '/tasks/RP/versions?managed=1&paged=1&page=99&pageSize=2' });
    const empty = JSON.parse(pastEnd.payload) as ManagedPage;
    expect(empty).toMatchObject({ total: 4, page: 99, pageSize: 2, stateCounts: { retranslated: 2, needs_retranslate: 2 } });
    expect(empty.entries).toEqual([]);
  });

  it('保持未分页 managed 接口兼容，同时返回分组统计', async () => {
    const res = await app.inject({ method: 'GET', url: '/tasks/RP/versions?managed=1' });
    const body = JSON.parse(res.payload) as { entries: Array<{ idx: number }>; stateCounts: Record<string, number>; total?: number };
    expect(body.entries.map((e) => e.idx)).toEqual([1, 2, 3, 5]);
    expect(body.stateCounts).toEqual({ retranslated: 2, needs_retranslate: 2 });
    expect(body.total).toBeUndefined();
  });

  it('待选择词条没有台账旧译文时，保留原文会备份最新一条非空候选并可找回', async () => {
    const db = storage.db;
    const kept = await app.inject({ method: 'POST', url: '/ledger/CB/1/retranslate', payload: { keepOriginal: true } });
    expect(kept.statusCode).toBe(200);
    expect(JSON.parse(kept.payload)).toMatchObject({ ok: true, keepOriginal: true, skipped: false, backupSaved: true, backupTarget: '最新非空候选' });
    const ledger = db.prepare("SELECT state, target, state_reason FROM ledger WHERE task_id='CB' AND idx=1").get() as { state: string; target: string; state_reason: string };
    expect(ledger).toMatchObject({ state: 'kept_original', target: 'Good night', state_reason: 'manual_keep' });
    expect(db.prepare("SELECT target, node_id FROM entry_backups WHERE task_id='CB' AND idx=1").get()).toEqual({ target: '最新非空候选', node_id: 'n-new' });
    expect(db.prepare("SELECT COUNT(*) AS c FROM entry_versions WHERE task_id='CB' AND idx=1").get()).toEqual({ c: 0 });
    const audit = db.prepare("SELECT meta FROM audit_log WHERE action='ledger.keep-original' AND target='CB#1'").get() as { meta: string };
    expect(JSON.parse(audit.meta)).toMatchObject({ backup: true, backupSource: 'candidate' });

    const restored = await app.inject({ method: 'POST', url: '/ledger/CB/1/restore-backup', payload: {} });
    expect(JSON.parse(restored.payload)).toMatchObject({ ok: true, target: '最新非空候选' });
    const row = db.prepare("SELECT state, target, origin, node_id FROM ledger WHERE task_id='CB' AND idx=1").get();
    expect(row).toMatchObject({ state: 'translated', target: '最新非空候选', origin: 'manual', node_id: 'n-new' });
    expect(db.prepare("SELECT target FROM entry_backups WHERE task_id='CB' AND idx=1").get()).toBeUndefined();
  });

  it('没有候选译文又无台账旧译文时诚实报告未备份，不编造可找回内容', async () => {
    const res = await app.inject({ method: 'POST', url: '/ledger/CB/2/retranslate', payload: { keepOriginal: true } });
    expect(JSON.parse(res.payload)).toMatchObject({ ok: true, keepOriginal: true, skipped: false, backupSaved: false, backupTarget: null });
    const ledger = storage.db.prepare("SELECT state, target FROM ledger WHERE task_id='CB' AND idx=2").get();
    expect(ledger).toMatchObject({ state: 'kept_original', target: 'No candidates' });
    expect(storage.db.prepare("SELECT target FROM entry_backups WHERE task_id='CB' AND idx=2").get()).toBeUndefined();
  });
});
