/**
 * 任务生命周期门禁：待删除/取消/残留 running 不可再次启动；
 * 暂停请求由 worker 在批次边界落 paused，且不被 done/failed 覆盖。
 */
import { describe, it, expect, afterAll, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pino from 'pino';
import { createStorage } from '../../../src/infrastructure/storage/storage.js';
import { createRunTranslationService } from '../../../src/application/translation/run-translation.js';
import { createProxyPool } from '../../../src/application/proxy/proxy-pool.js';

const ctl = vi.hoisted(() => ({
  started: false,
  release: null as null | (() => void),
}));

vi.mock('../../../src/infrastructure/nodes/free/google-node.js', () => ({
  GoogleFreeNode: class {
    id = 'google-free';
    type = 'google-free';
    enabled = true;
    maxChars = 5000;
    adult = false;
    async translate() {
      ctl.started = true;
      await new Promise<void>((resolve) => { ctl.release = resolve; });
      return { ok: true, text: '译文' };
    }
  },
}));

const TASK_ID = 'tlife-stop';
const dir = mkdtempSync(join(tmpdir(), 'tlife-'));
let storage: ReturnType<typeof createStorage> | undefined;

afterAll(() => {
  try { storage?.db.close(); } catch { /* 已关闭 */ }
  rmSync(join(process.cwd(), 'data', 'output', `${TASK_ID}.json`), { force: true });
  rmSync(dir, { recursive: true, force: true });
});

describe('task run lifecycle gates', () => {
  it('persists paused after a stop request and rejects terminal/pending-delete restarts', async () => {
    storage = createStorage(join(dir, 'test.db'));
    const db = storage.db;
    db.prepare('UPDATE nodes SET enabled=0').run();
    const upd = db.prepare("UPDATE nodes SET enabled=1, batch=1 WHERE id='google-free'").run();
    if (Number((upd as { changes?: unknown }).changes ?? 0) === 0) {
      db.prepare("INSERT INTO nodes (id,type,enabled,priority,max_chars,batch,adult,config) VALUES ('google-free','google-free',1,0,5000,1,0,'{}')").run();
    }
    const now = Date.now();
    db.prepare('INSERT INTO tasks (id, profile, status, created_at, updated_at, name, display_name) VALUES (?,?,?,?,?,?,?)')
      .run(TASK_ID, 'txt', 'pending', now, now, TASK_ID, TASK_ID);
    db.prepare('INSERT INTO ledger (task_id, idx, source_hash, source, target, origin, attempts, state, created_at) VALUES (?,?,?,?,?,?,?,?,?)')
      .run(TASK_ID, 0, 'h0', 'Hello world', null, null, 0, 'untranslated', now);
    db.prepare('INSERT INTO queue (task_id, idx, source_hash, status, priority) VALUES (?,?,?,?,?)')
      .run(TASK_ID, 0, 'h0', 'pending', 0);

    const runningTasks = new Set<string>();
    const taskStopFlags = new Map<string, 'paused' | 'cancelled'>();
    const events: Array<Record<string, unknown>> = [];
    const svc = createRunTranslationService({
      storage,
      runningTasks,
      importingTasks: new Set<string>(),
      taskStopFlags,
      runStats: new Map(),
      broadcast: (msg) => { events.push(msg as Record<string, unknown>); },
      log: pino({ level: 'silent' }),
      errMsg: (e) => (e instanceof Error ? e.message : String(e)),
      rowCount: (v) => (typeof v === 'number' ? v : Number((v as { c?: unknown } | undefined)?.c ?? 0) || 0),
      proxyPool: createProxyPool(false),
      applyProxySettingsSnapshot: () => {},
      getEntryConcurrency: () => 1,
      getTermAnalysisState: () => ({ complete: true, skipped: false, terms: 0, error: null }),
      sanitizeName: (s) => String(s ?? ''),
      getRetentionDays: () => 7,
    });

    expect(await svc.runTask(TASK_ID)).toMatchObject({ ok: true, id: TASK_ID });
    await vi.waitFor(() => { expect(ctl.started).toBe(true); expect(ctl.release).not.toBeNull(); }, { timeout: 15000, interval: 20 });
    const beforeStop = db.prepare('SELECT status FROM tasks WHERE id=?').get(TASK_ID) as { status: string };
    expect(beforeStop.status).toBe('running');
    taskStopFlags.set(TASK_ID, 'paused');
    ctl.release?.();
    await vi.waitFor(() => { expect(runningTasks.has(TASK_ID)).toBe(false); }, { timeout: 15000, interval: 30 });

    const afterStop = db.prepare('SELECT status FROM tasks WHERE id=?').get(TASK_ID) as { status: string };
    expect(afterStop.status).toBe('paused');
    expect(taskStopFlags.has(TASK_ID)).toBe(false);
    expect(events.some((e) => e.type === 'task-paused')).toBe(true);
    expect(events.some((e) => e.type === 'task-done' || e.type === 'task-failed')).toBe(false);

    db.prepare("UPDATE tasks SET status='pending_delete' WHERE id=?").run(TASK_ID);
    const deleted = await svc.runTask(TASK_ID);
    expect(deleted).toMatchObject({ ok: false, error: 'pending-delete' });
    expect((db.prepare('SELECT status FROM tasks WHERE id=?').get(TASK_ID) as { status: string }).status).toBe('pending_delete');

    db.prepare("UPDATE tasks SET status='cancelled' WHERE id=?").run(TASK_ID);
    expect(await svc.runTask(TASK_ID)).toMatchObject({ ok: false, error: 'task-cancelled' });
    db.prepare("UPDATE tasks SET status='running' WHERE id=?").run(TASK_ID);
    expect(await svc.runTask(TASK_ID)).toMatchObject({ ok: false, error: 'already running' });
  }, 30000);
});
