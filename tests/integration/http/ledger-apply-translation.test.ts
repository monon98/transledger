import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify from 'fastify';
import { createStorage } from '../../../src/infrastructure/storage/storage.js';
import { registerLedgerRoutes } from '../../../src/presentation/http/routes/ledger-routes.js';
import { insertEntryVersion } from '../../../src/infrastructure/storage/repositories/versions.js';

/**
 * 方案A 收敛：手动 apply-translation 应用/选用即采纳——一律落 translated，
 * 统一口径清除全部版本行（版本行只为待选择候选存在），ledger.target=本次文本。
 * 不再因前置 needs_retranslate/retranslated 或有历史版本落待选择（retranslated）。
 */
describe('ledger apply-translation manual adoption (方案A)', () => {
  let app: ReturnType<typeof Fastify>;
  let storage: ReturnType<typeof createStorage>;
  let tmpDir: string;

  beforeAll(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), 'ledger-apply-'));
    storage = createStorage(join(tmpDir, 'test.db'));
    app = Fastify();
    registerLedgerRoutes({ app, storage });
    await app.ready();
    const db = storage.db;
    const ins = db.prepare('INSERT INTO ledger (task_id, idx, source_hash, source, target, origin, state, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
    const now = Date.now();
    // idx1: 需重译（带旧译文 + 2 条历史版本）
    ins.run('T', 1, '', 'Hello world', '旧译文一', 'free', 'needs_retranslate', now);
    // idx2: 待选择（target 为源文 + 2 条候选版本）
    ins.run('T', 2, '', 'Good night', 'Good night', 'free', 'retranslated', now);
    // idx3: 已翻译无版本行（手工改译场景）
    ins.run('T', 3, '', 'Thank you', '谢谢', 'free', 'translated', now);
    // idx4: 需重译，手动应用源文（保留原文分支，不在本方案范围）
    ins.run('T', 4, '', 'Keep me', '旧译文四', 'free', 'needs_retranslate', now);
    insertEntryVersion(db, { taskId: 'T', idx: 1, target: '旧版本A', nodeId: 'n1', selected: 0, createdAt: now });
    insertEntryVersion(db, { taskId: 'T', idx: 1, target: '旧译文一', nodeId: 'n1', selected: 0, createdAt: now + 1 });
    insertEntryVersion(db, { taskId: 'T', idx: 2, target: '候选译文甲', nodeId: 'n2', selected: 0, createdAt: now });
    insertEntryVersion(db, { taskId: 'T', idx: 2, target: '候选译文乙', nodeId: 'n2', selected: 0, createdAt: now + 1 });
  });

  afterAll(async () => {
    try { await app.close(); } catch {}
    try { storage.close(); } catch {}
    try { rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  });

  const ledgerRow = (idx: number) => storage.db.prepare('SELECT state, target FROM ledger WHERE task_id=? AND idx=?').get('T', idx) as { state: string; target: string };
  const versionRows = (idx: number) => storage.db.prepare('SELECT target, selected FROM entry_versions WHERE task_id=? AND idx=? ORDER BY id').all('T', idx) as Array<{ target: string; selected: number }>;

  it('needs_retranslate entry: manual apply adopts as translated, clears history versions', async () => {
    const res = await app.inject({ method: 'POST', url: '/ledger/T/1/apply-translation', payload: { text: '手动新译文' } });
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.payload)).toMatchObject({ ok: true });
    expect(ledgerRow(1)).toEqual({ state: 'translated', target: '手动新译文' });
    // 版本译文清空：统一口径删除全部版本行
    expect(versionRows(1)).toEqual([]);
    // origin 记 manual（复核页手动角标/联动豁免识别）+ 审计留痕
    const originRow = storage.db.prepare("SELECT origin FROM ledger WHERE task_id='T' AND idx=1").get() as { origin: string };
    expect(originRow.origin).toBe('manual');
    const auditRows = storage.db.prepare("SELECT action, target, meta FROM audit_log WHERE action='ledger.apply-translation' AND target='T#1'").all() as Array<{ action: string; target: string; meta: string }>;
    expect(auditRows.length).toBe(1);
    expect(JSON.parse(auditRows[0].meta)).toMatchObject({ state: 'translated', nodeId: 'manual', prevTarget: '旧译文一', newTarget: '手动新译文' });
  });

  it('retranslated (pending selection) entry: choosing a version text adopts immediately', async () => {
    const res = await app.inject({ method: 'POST', url: '/ledger/T/2/apply-translation', payload: { text: '候选译文乙', nodeId: 'n2' } });
    expect(res.statusCode).toBe(200);
    expect(ledgerRow(2)).toEqual({ state: 'translated', target: '候选译文乙' });
    expect(versionRows(2)).toEqual([]);
  });

  it('translated entry without versions: manual edit keeps zero version rows', async () => {
    const res = await app.inject({ method: 'POST', url: '/ledger/T/3/apply-translation', payload: { text: '感谢你' } });
    expect(res.statusCode).toBe(200);
    expect(ledgerRow(3)).toEqual({ state: 'translated', target: '感谢你' });
    expect(versionRows(3)).toEqual([]);
  });

  it('applying source text keeps kept_original, backs up old target and can restore it', async () => {
    const res = await app.inject({ method: 'POST', url: '/ledger/T/4/apply-translation', payload: { text: 'Keep me' } });
    expect(res.statusCode).toBe(200);
    expect(ledgerRow(4).state).toBe('kept_original');
    expect(versionRows(4)).toEqual([]);
    const backup = storage.db.prepare("SELECT target, node_id FROM entry_backups WHERE task_id='T' AND idx=4").get() as { target: string; node_id: string };
    expect(backup.target).toBe('旧译文四');
    const applyAudit = storage.db.prepare("SELECT meta FROM audit_log WHERE action='ledger.apply-translation' AND target='T#4'").get() as { meta: string };
    expect(JSON.parse(applyAudit.meta)).toMatchObject({ state: 'kept_original', backup: true, prevTarget: '旧译文四' });

    const restored = await app.inject({ method: 'POST', url: '/ledger/T/4/restore-backup', payload: {} });
    expect(restored.statusCode).toBe(200);
    expect(JSON.parse(restored.payload)).toMatchObject({ ok: true, target: '旧译文四' });
    expect(ledgerRow(4)).toEqual({ state: 'translated', target: '旧译文四' });
    expect(storage.db.prepare("SELECT COUNT(*) AS c FROM entry_backups WHERE task_id='T' AND idx=4").get()).toEqual({ c: 0 });
    const restoreAudit = storage.db.prepare("SELECT meta FROM audit_log WHERE action='ledger.restore-backup' AND target='T#4'").get() as { meta: string };
    expect(JSON.parse(restoreAudit.meta)).toMatchObject({ state: 'translated', target: '旧译文四' });
  });
});
