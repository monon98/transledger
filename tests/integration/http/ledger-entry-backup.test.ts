import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify from 'fastify';
import pino from 'pino';
import { createStorage } from '../../../src/infrastructure/storage/storage.js';
import { registerLedgerRoutes } from '../../../src/presentation/http/routes/ledger-routes.js';
import { registerTasksRoutes } from '../../../src/presentation/http/routes/tasks-routes.js';
import { sanitizeName, errMsg, rowCount, getRetentionDays } from '../../../src/presentation/http/http-helpers.js';

/**
 * G1：人工保留原文前旧译文备份到 entry_backups（独立于候选版本），
 * 重译标记/校验不删除备份，可经 restore-backup 找回并消耗；/tasks/:id/versions 暴露 backupTarget。
 */
describe('manual keep-original backup and restore', () => {
  let app: ReturnType<typeof Fastify>;
  let storage: ReturnType<typeof createStorage>;
  let tmpDir: string;

  beforeAll(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), 'ledger-backup-'));
    storage = createStorage(join(tmpDir, 'test.db'));
    app = Fastify();
    registerLedgerRoutes({ app, storage });
    registerTasksRoutes({
      app, storage,
      broadcast: () => {},
      log: pino({ enabled: false }),
      sanitizeName, errMsg, rowCount,
      runStats: new Map(), taskStopFlags: new Map(), runningTasks: new Set(),
      importingTasks: new Set(), cancelledImports: new Set(),
      getTermAnalysisState: () => ({ complete: true, skipped: false, terms: 0, error: null }),
      getRetentionDays,
    });
    await app.ready();
    const db = storage.db;
    const now = Date.now();
    db.prepare('INSERT INTO tasks (id, profile, status, created_at, updated_at) VALUES (?,?,?,?,?)').run('T', '', 'pending', now, now);
    const insL = db.prepare('INSERT INTO ledger (task_id, idx, source_hash, source, target, origin, state, state_reason, created_at) VALUES (?,?,?,?,?,?,?,?,?)');
    insL.run('T', 1, '', 'Hello world', '你好世界', 'free', 'translated', null, now);
    insL.run('T', 2, '', 'Good night', 'Good night', 'free', 'retranslated', 'gate', now);
    insL.run('T', 3, '', 'No translation', 'No translation', 'free', 'no_translation', 'skip', now);
    db.prepare('INSERT INTO queue (task_id, idx, source_hash, status, priority) VALUES (?,?,?,?,?)').run('T', 1, '', 'pending', 1);
    db.prepare('INSERT INTO entry_versions (task_id, idx, target, node_id, selected, created_at) VALUES (?,?,?,?,?,?)').run('T', 1, '候选旧译文', 'n1', 0, now);
    db.prepare('INSERT INTO entry_backups (task_id, idx, target, node_id, created_at) VALUES (?,?,?,?,?)').run('T', 2, '待选择旧译文', 'bing', now);
  });

  afterAll(async () => {
    try { await app.close(); } catch {}
    try { storage.close(); } catch {}
    try { rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  });

  const row = (idx: number) => storage.db.prepare('SELECT state, target, origin, state_reason FROM ledger WHERE task_id=? AND idx=?').get('T', idx) as { state: string; target: string; origin: string; state_reason: string | null };
  const backup = (idx: number) => storage.db.prepare('SELECT target FROM entry_backups WHERE task_id=? AND idx=?').get('T', idx) as { target: string } | undefined;

  it('single keep-original backs up old target, clears versions/queue and logs audit', async () => {
    const res = await app.inject({ method: 'POST', url: '/ledger/T/1/retranslate', payload: { keepOriginal: true } });
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.payload)).toMatchObject({ ok: true, keepOriginal: true, backupSaved: true, backupTarget: '你好世界' });
    expect(row(1)).toMatchObject({ state: 'kept_original', target: 'Hello world', state_reason: 'manual_keep' });
    expect(backup(1)).toEqual({ target: '你好世界' });
    expect(storage.db.prepare("SELECT COUNT(*) AS c FROM entry_versions WHERE task_id='T' AND idx=1").get()).toEqual({ c: 0 });
    expect(storage.db.prepare("SELECT COUNT(*) AS c FROM queue WHERE task_id='T' AND idx=1").get()).toEqual({ c: 0 });
    const audit = storage.db.prepare("SELECT meta FROM audit_log WHERE action='ledger.keep-original' AND target='T#1'").get() as { meta: string };
    expect(JSON.parse(audit.meta)).toMatchObject({ state: 'kept_original', prevTarget: '你好世界', backup: true, batch: false });
    const page = await app.inject({ method: 'GET', url: '/ledger?taskId=T&paged=1&pageSize=10' });
    const pageJson = JSON.parse(page.payload) as { rows: Array<{ idx: number; backup_target: string | null }> };
    expect(pageJson.rows.find((r) => Number(r.idx) === 1)?.backup_target).toBe('你好世界');
  });

  it('repeated keep-original keeps existing backup; retranslate mark keeps backup', async () => {
    const again = await app.inject({ method: 'POST', url: '/ledger/T/1/retranslate', payload: { keepOriginal: true } });
    expect(JSON.parse(again.payload)).toMatchObject({ ok: true, backupSaved: false });
    expect(backup(1)).toEqual({ target: '你好世界' });
    const marked = await app.inject({ method: 'POST', url: '/ledger/T/1/retranslate', payload: { retranslate: true } });
    expect(JSON.parse(marked.payload)).toMatchObject({ ok: true });
    expect(row(1).state).toBe('needs_retranslate');
    expect(backup(1)).toEqual({ target: '你好世界' });
  });

  it('restore-backup consumes backup, sets manual translated target and logs audit', async () => {
    const res = await app.inject({ method: 'POST', url: '/ledger/T/1/restore-backup', payload: {} });
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.payload)).toMatchObject({ ok: true, target: '你好世界' });
    expect(row(1)).toMatchObject({ state: 'translated', target: '你好世界', origin: 'manual' });
    expect(backup(1)).toBeUndefined();
    expect(storage.db.prepare("SELECT COUNT(*) AS c FROM queue WHERE task_id='T' AND idx=1").get()).toEqual({ c: 0 });
    const audit = storage.db.prepare("SELECT meta FROM audit_log WHERE action='ledger.restore-backup' AND target='T#1'").get() as { meta: string };
    expect(JSON.parse(audit.meta)).toMatchObject({ state: 'translated', target: '你好世界' });
    const missing = await app.inject({ method: 'POST', url: '/ledger/T/1/restore-backup', payload: {} });
    expect(JSON.parse(missing.payload)).toMatchObject({ error: 'backup not found' });
  });

  it('no_translation keep-original stays unchanged and creates no backup', async () => {
    const res = await app.inject({ method: 'POST', url: '/ledger/T/3/retranslate', payload: { keepOriginal: true } });
    expect(JSON.parse(res.payload)).toMatchObject({ ok: true, skipped: true, backupSaved: false });
    expect(row(3).state).toBe('no_translation');
    expect(backup(3)).toBeUndefined();
  });

  it('no_translation 默认拒绝重译标记，显式 includeNoTranslation 才强制重置并入队', async () => {
    const rejected = await app.inject({ method: 'POST', url: '/ledger/T/3/retranslate', payload: { retranslate: true } });
    expect(rejected.statusCode).toBe(200);
    expect(JSON.parse(rejected.payload)).toMatchObject({ ok: true, changed: 0 });
    expect(row(3).state).toBe('no_translation');
    const queueBefore = Number((storage.db.prepare("SELECT COUNT(*) c FROM queue WHERE task_id='T' AND idx=3").get() as { c: number }).c);
    expect(queueBefore).toBe(0);

    const forced = await app.inject({ method: 'POST', url: '/ledger/T/3/retranslate', payload: { retranslate: true, includeNoTranslation: true } });
    expect(forced.statusCode).toBe(200);
    expect(JSON.parse(forced.payload)).toMatchObject({ ok: true, changed: 1 });
    expect(row(3)).toMatchObject({ state: 'needs_retranslate', state_reason: 'manual', target: 'No translation' });
    const queueAfter = Number((storage.db.prepare("SELECT COUNT(*) c FROM queue WHERE task_id='T' AND idx=3 AND status='pending'").get() as { c: number }).c);
    expect(queueAfter).toBe(1);
  });

  it('managed versions API exposes backupTarget for restore UI', async () => {
    const res = await app.inject({ method: 'GET', url: '/tasks/T/versions?managed=1' });
    expect(res.statusCode).toBe(200);
    const json = JSON.parse(res.payload) as { entries: Array<{ idx: number; state: string; backupTarget: string | null }> };
    const e = json.entries.find((x) => Number(x.idx) === 2);
    expect(e).toMatchObject({ idx: 2, state: 'retranslated', backupTarget: '待选择旧译文' });
  });

  it('manual apply backs up prior auto target and restore returns it with the active node', async () => {
    const db = storage.db;
    const now = Date.now();
    db.prepare('INSERT INTO ledger (task_id, idx, source_hash, source, target, origin, node_id, state, state_reason, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)')
      .run('T2', 1, 'h1', 'Hello', '旧自动译', 'free', 'bing', 'translated', null, now);
    db.prepare('INSERT INTO queue (task_id, idx, source_hash, status, priority) VALUES (?,?,?,?,?)').run('T2', 1, 'h1', 'pending', 1);

    const applied = await app.inject({ method: 'POST', url: '/ledger/T2/1/apply-translation', payload: { text: '你好' } });
    expect(applied.statusCode).toBe(200);
    expect(JSON.parse(applied.payload)).toMatchObject({ ok: true });
    expect(db.prepare("SELECT target, origin, node_id, state FROM ledger WHERE task_id='T2' AND idx=1").get()).toMatchObject({ target: '你好', origin: 'manual', node_id: 'manual', state: 'translated' });
    expect(db.prepare("SELECT target, node_id FROM entry_backups WHERE task_id='T2' AND idx=1").get()).toEqual({ target: '旧自动译', node_id: 'bing' });
    expect(db.prepare("SELECT COUNT(*) AS c FROM queue WHERE task_id='T2' AND idx=1").get()).toEqual({ c: 0 });
    const applyAudit = db.prepare("SELECT meta FROM audit_log WHERE action='ledger.apply-translation' AND target='T2#1'").get() as { meta: string };
    expect(JSON.parse(applyAudit.meta)).toMatchObject({ prevTarget: '旧自动译', newTarget: '你好', backup: true });

    const restored = await app.inject({ method: 'POST', url: '/ledger/T2/1/restore-backup', payload: {} });
    expect(restored.statusCode).toBe(200);
    expect(JSON.parse(restored.payload)).toMatchObject({ ok: true, target: '旧自动译' });
    expect(db.prepare("SELECT target, origin, node_id, state FROM ledger WHERE task_id='T2' AND idx=1").get()).toMatchObject({ target: '旧自动译', origin: 'manual', node_id: 'bing', state: 'translated' });
    expect(db.prepare("SELECT COUNT(*) AS c FROM entry_backups WHERE task_id='T2' AND idx=1").get()).toEqual({ c: 0 });
  });
});
