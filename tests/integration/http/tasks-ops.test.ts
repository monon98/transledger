import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify from 'fastify';
import pino from 'pino';
import { createStorage } from '../../../src/infrastructure/storage/storage.js';
import { registerTasksRoutes } from '../../../src/presentation/http/routes/tasks-routes.js';
import { insertImportingTask, setTaskStatus, deleteTask } from '../../../src/infrastructure/storage/repositories/tasks.js';
import { listActiveArtifacts, listExpiredOrDeletedArtifacts, upsertArtifact } from '../../../src/infrastructure/storage/repositories/artifacts.js';
import { sanitizeName, errMsg, rowCount, getRetentionDays } from '../../../src/presentation/http/http-helpers.js';

describe('tasks ops: pause-all, export by original structure, dynamic retention', () => {
  let app: ReturnType<typeof Fastify>;
  let storage: ReturnType<typeof createStorage>;
  let tmpDir: string;
  const taskStopFlags = new Map<string, 'paused' | 'cancelled'>();

  beforeAll(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), 'tasks-ops-'));
    storage = createStorage(join(tmpDir, 'test.db'));
    app = Fastify();
    registerTasksRoutes({
      app, storage,
      broadcast: () => {},
      log: pino({ enabled: false }),
      sanitizeName, errMsg, rowCount,
      runStats: new Map(), taskStopFlags,
      runningTasks: new Set(), importingTasks: new Set(), cancelledImports: new Set(),
      getTermAnalysisState: () => ({ complete: true, skipped: false, terms: 0, error: null }),
      getRetentionDays,
    });
    await app.ready();
    const now = Date.now();
    for (const [id, st] of [['ops-run', 'running'], ['ops-pend', 'pending'], ['ops-done', 'done']] as const) {
      insertImportingTask(storage.db, { id, profile: 'test', name: id, now });
      setTaskStatus(storage.db, id, st, now);
    }
    storage.db.prepare('INSERT INTO ledger (task_id, idx, source_hash, source, target, channel, state, created_at) VALUES (?,?,?,?,?,?,?,?)')
      .run('ops-run', 0, '', 'Hello', '你好', 'reused', 'translated', now);
    mkdirSync('data/tasks', { recursive: true });
    writeFileSync('data/tasks/ops-run.rvpacker.json', JSON.stringify({
      format: 'rvpacker-txt', separator: '<#>', eol: '\n',
      lines: [
        { kind: 'raw', raw: '<!>comment' },
        { kind: 'entry', idx: 0, prefix: '', segments: ['Hello', 'old'], hasSeparator: true },
      ],
    }));
  });

  afterAll(async () => {
    try { await app.close(); } catch {}
    try { storage.close(); } catch {}
    for (const id of ['ops-run', 'ops-pend', 'ops-done']) {
      try { deleteTask(storage.db, id); } catch {}
      try { storage.db.prepare('DELETE FROM ledger WHERE task_id=?').run(id); } catch {}
    }
    for (const f of ['data/tasks/ops-run.rvpacker.json', 'data/output/ops-run.txt', 'data/output/ops-run.json']) {
      try { unlinkSync(f); } catch {}
    }
    try { rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  });

  it('pause-all pauses running/importing/pending only', async () => {
    const res = await app.inject({ method: 'POST', url: '/tasks/pause-all', payload: {} });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.payload);
    expect(body).toMatchObject({ ok: true, affected: 2 });
    expect(taskStopFlags.get('ops-run')).toBe('paused');
    expect(taskStopFlags.get('ops-pend')).toBe('paused');
    const done = storage.db.prepare("SELECT status FROM tasks WHERE id='ops-done'").get() as { status: string };
    expect(done.status).toBe('done');
  });

  it('export without format follows original txt structure when template exists', async () => {
    const res = await app.inject({ method: 'GET', url: '/tasks/ops-run/export' });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain('text/plain');
    expect(res.payload).toContain('<!>comment');
    expect(res.payload).toContain('Hello<#>你好');
    expect(res.payload).not.toContain('old');
  });

  it('retention is dynamic from created_at, ignoring stored expires_at', () => {
    const now = Date.now();
    upsertArtifact(storage.db, { id: 'art-old', taskId: 'ops-run', taskName: 'x', fileName: 'old.json', filePath: 'data/output/old.json', kind: 'final', targetLang: 'zh', sizeBytes: 1, sourceFileName: 'old.json', createdAt: now - 2 * 86400000, expiresAt: now + 5 * 86400000, deletedAt: null });
    upsertArtifact(storage.db, { id: 'art-new', taskId: 'ops-run', taskName: 'x', fileName: 'new.json', filePath: 'data/output/new.json', kind: 'final', targetLang: 'zh', sizeBytes: 1, sourceFileName: 'new.json', createdAt: now - 3600000, expiresAt: now + 86400000, deletedAt: null });
    const active = listActiveArtifacts(storage.db, now, 1).map((r) => String(r.id));
    expect(active).toContain('art-new');
    expect(active).not.toContain('art-old');
    const expired = listExpiredOrDeletedArtifacts(storage.db, now, 1).map((r) => r.id);
    expect(expired).toContain('art-old');
    expect(expired).not.toContain('art-new');
  });
});
