import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, rmSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify from 'fastify';
import pino from 'pino';
import { createStorage } from '../../../src/infrastructure/storage/storage.js';
import { registerTasksRoutes } from '../../../src/presentation/http/routes/tasks-routes.js';
import { sanitizeName, errMsg, rowCount, getRetentionDays } from '../../../src/presentation/http/http-helpers.js';

describe('task delete export resolution', () => {
  let app: ReturnType<typeof Fastify>;
  let storage: ReturnType<typeof createStorage>;
  let tmpDir: string;
  const runningTasks = new Set<string>();

  beforeAll(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), 'task-delete-'));
    storage = createStorage(join(tmpDir, 'test.db'));
    app = Fastify();
    registerTasksRoutes({
      app, storage,
      broadcast: () => {},
      log: pino({ enabled: false }),
      sanitizeName, errMsg, rowCount,
      runStats: new Map(), taskStopFlags: new Map(), runningTasks,
      importingTasks: new Set(), cancelledImports: new Set(),
      getTermAnalysisState: () => ({ complete: true, skipped: false, terms: 0, error: null }),
      getRetentionDays,
    });
    await app.ready();
  });

  afterAll(async () => {
    try { await app.close(); } catch {}
    try { storage.close(); } catch {}
    for (const id of ['TD1', 'TD2']) {
      try { rmSync(join('data', 'output', `${id}.json`), { force: true }); } catch {}
      try { rmSync(join('data', 'tasks', `${id}.json`), { force: true }); } catch {}
    }
    try { rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  });

  function seedTask(id: string, status: string) {
    const db = storage.db;
    const now = Date.now();
    db.prepare('INSERT INTO tasks (id, profile, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?)').run(id, '', status, now, now);
    return { db, now };
  }

  it('delete with translations exports selected-first resolved targets and marks pending delete', async () => {
    const { db, now } = seedTask('TD1', 'paused');
    const insL = db.prepare('INSERT INTO ledger (task_id, idx, source_hash, source, target, origin, state, created_at) VALUES (?,?,?,?,?,?,?,?)');
    insL.run('TD1', 1, '', '第一条原文', '旧译文一', 'free', 'translated', now);
    insL.run('TD1', 2, '', '第二条原文', '旧译文二', 'free', 'translated', now);
    insL.run('TD1', 3, '', '第三条原文', '', 'free', 'untranslated', now);
    const insV = db.prepare('INSERT INTO entry_versions (task_id, idx, target, node_id, selected, created_at) VALUES (?,?,?,?,?,?)');
    insV.run('TD1', 1, '版本一旧译文', 'free', 0, now + 1);
    insV.run('TD1', 1, '选中版本译文', 'free', 1, now + 2);
    insV.run('TD1', 2, '最新版本译文', 'free', 0, now + 3);

    const res = await app.inject({ method: 'DELETE', url: '/tasks/TD1' });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.payload);
    expect(body).toMatchObject({ ok: true, pendingDelete: true });
    const outPath = join('data', 'output', 'TD1.json');
    expect(existsSync(outPath)).toBe(true);
    const exported = JSON.parse(readFileSync(outPath, 'utf8')) as Record<string, string>;
    // idx1 选中版本优先于最新版本；idx2 无选中版本取最新版本
    expect(exported['第一条原文']).toBe('选中版本译文');
    expect(exported['第二条原文']).toBe('最新版本译文');
    const st = db.prepare("SELECT status FROM tasks WHERE id='TD1'").get() as { status: string };
    expect(st.status).toBe('pending_delete');
  });

  it('delete pending task without translations deletes immediately', async () => {
    const { db, now } = seedTask('TD2', 'pending');
    db.prepare('INSERT INTO ledger (task_id, idx, source_hash, source, target, origin, state, created_at) VALUES (?,?,?,?,?,?,?,?)')
      .run('TD2', 1, '', '未译原文', '', 'free', 'untranslated', now);
    db.prepare('INSERT INTO glossary (term, kind, target, task_id, created_at) VALUES (?,?,?,?,?)')
      .run('未译术语', 'keep', null, 'TD2', now);
    db.prepare('INSERT INTO entry_versions (task_id, idx, target, node_id, selected, created_at) VALUES (?,?,?,?,?,?)')
      .run('TD2', 1, '旧译文', 'free', 0, now);
    db.prepare('INSERT INTO entry_backups (task_id, idx, target, node_id, created_at) VALUES (?,?,?,?,?)')
      .run('TD2', 1, '保留原文前旧译文', 'free', now);
    const res = await app.inject({ method: 'DELETE', url: '/tasks/TD2' });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.payload);
    expect(body).toMatchObject({ ok: true, deleted: true, immediate: true });
    const gone = db.prepare("SELECT COUNT(*) AS c FROM tasks WHERE id='TD2'").get() as { c: number };
    expect(Number(gone.c)).toBe(0);
    const ledgerLeft = db.prepare("SELECT COUNT(*) AS c FROM ledger WHERE task_id='TD2'").get() as { c: number };
    expect(Number(ledgerLeft.c)).toBe(0);
    const glossaryLeft = db.prepare("SELECT COUNT(*) AS c FROM glossary WHERE task_id='TD2'").get() as { c: number };
    expect(Number(glossaryLeft.c)).toBe(0);
    const versionsLeft = db.prepare("SELECT COUNT(*) AS c FROM entry_versions WHERE task_id='TD2'").get() as { c: number };
    expect(Number(versionsLeft.c)).toBe(0);
    const backupsLeft = db.prepare("SELECT COUNT(*) AS c FROM entry_backups WHERE task_id='TD2'").get() as { c: number };
    expect(Number(backupsLeft.c)).toBe(0);
  });

  it('delete rejects active running tasks without changing status', async () => {
    seedTask('TD3', 'running');
    runningTasks.add('TD3');
    const res = await app.inject({ method: 'DELETE', url: '/tasks/TD3' });
    const body = JSON.parse(res.payload);
    expect(body).toMatchObject({ ok: false, error: 'already running' });
    expect((storage.db.prepare("SELECT status FROM tasks WHERE id='TD3'").get() as { status: string }).status).toBe('running');
  });

  it('delete rejects DB running tasks without an in-memory worker', async () => {
    seedTask('TD4', 'running');
    const res = await app.inject({ method: 'DELETE', url: '/tasks/TD4' });
    const body = JSON.parse(res.payload);
    expect(body).toMatchObject({ ok: false, error: 'already running' });
    expect((storage.db.prepare("SELECT status FROM tasks WHERE id='TD4'").get() as { status: string }).status).toBe('running');
  });
});
