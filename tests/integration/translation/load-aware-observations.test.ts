/**
 * 负载感知观测接线集成测试：运行路径要把适配器调用、批分隔符结果、占位符校验结果上报给 Scheduler/NodeLoadTracker。
 */
import { afterAll, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pino from 'pino';
import { createStorage } from '../../../src/infrastructure/storage/storage.js';
import { createRunTranslationService } from '../../../src/application/translation/run-translation.js';
import { createProxyPool } from '../../../src/application/proxy/proxy-pool.js';
import { NodeLoadTracker } from '../../../src/application/scheduler/load-tracker.js';

const ctl = vi.hoisted(() => ({
  batchMode: 'matched' as 'matched' | 'mismatch',
  placeholderMode: 'preserve' as 'preserve' | 'strip',
}));

vi.mock('../../../src/infrastructure/nodes/free/google-node.js', () => ({
  GoogleFreeNode: class {
    id = 'google-free';
    type = 'google-free';
    enabled = true;
    maxChars = 5000;
    adult = false;
    async translate(req: { text: string }) {
      const mapSeg = (seg: string) => {
        let out = seg.replace(/Attack/g, '攻击').replace(/Walk/g, '走').replace(/now/g, '现在');
        if (ctl.placeholderMode === 'strip') out = out.replaceAll('⟦', '').replaceAll('⟧', '');
        return out;
      };
      const isBatch = req.text.includes('\n####\n');
      const segs = req.text.split('\n####\n').map(mapSeg);
      if (isBatch && ctl.batchMode === 'mismatch') return { ok: true, text: segs[0] ?? '' };
      return { ok: true, text: segs.join('\n####\n') };
    }
  },
}));

type Storage = ReturnType<typeof createStorage>;

function makeSvc(storage: Storage, tracker: NodeLoadTracker) {
  const runningTasks = new Set<string>();
  const svc = createRunTranslationService({
    storage,
    runningTasks,
    importingTasks: new Set<string>(),
    taskStopFlags: new Map(),
    runStats: new Map(),
    broadcast: () => {},
    log: pino({ level: 'silent' }),
    errMsg: (e) => (e instanceof Error ? e.message : String(e)),
    rowCount: (v) => (typeof v === 'number' ? v : Number((v as { c?: unknown } | undefined)?.c ?? 0) || 0),
    proxyPool: createProxyPool(false),
    applyProxySettingsSnapshot: () => {},
    getEntryConcurrency: () => 1,
    getTermAnalysisState: () => ({ complete: true, skipped: false, terms: 0, error: null }),
    sanitizeName: (s) => String(s ?? ''),
    getRetentionDays: () => 7,
    nodeLoadTracker: tracker,
  });
  return { svc, runningTasks };
}

function seedTask(db: Storage['db'], taskId: string, sources: string[]) {
  const now = Date.now();
  db.prepare('UPDATE nodes SET enabled=0').run();
  db.prepare("UPDATE nodes SET enabled=1, batch=1, max_chars=5000 WHERE id='google-free'").run();
  db.prepare('INSERT INTO tasks (id, profile, status, created_at, updated_at, name, display_name) VALUES (?,?,?,?,?, ?, ?)')
    .run(taskId, 'txt', 'pending', now, now, taskId, taskId);
  sources.forEach((source, idx) => {
    const hash = `hla${idx}`;
    db.prepare('INSERT INTO ledger (task_id, idx, source_hash, source, target, origin, node_id, attempts, error, state, state_reason, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)')
      .run(taskId, idx, hash, source, null, null, null, 0, null, 'untranslated', null, now);
    db.prepare('INSERT INTO queue (task_id, idx, source_hash, status, priority) VALUES (?,?,?, ?, ?)')
      .run(taskId, idx, hash, 'pending', 0);
  });
}

describe('load-aware observation wiring', () => {
  const dir = mkdtempSync(join(tmpdir(), 'loadobs-'));
  const storages: Storage[] = [];
  afterAll(() => {
    for (const s of storages) { try { s.db.close(); } catch { /* 已关闭 */ } }
    for (const t of ['loadobs-batch', 'loadobs-placeholder-preserve', 'loadobs-placeholder-strip']) {
      rmSync(join(process.cwd(), 'data', 'output', `${t}.json`), { force: true });
    }
    rmSync(dir, { recursive: true, force: true });
  });

  it('reports batch call and separator mismatch observations to the tracker', async () => {
    ctl.batchMode = 'mismatch';
    ctl.placeholderMode = 'preserve';
    const tracker = new NodeLoadTracker();
    const storage = createStorage(join(dir, 'batch.db'));
    storages.push(storage);
    seedTask(storage.db, 'loadobs-batch', ['Attack now', 'Walk now']);
    const { svc, runningTasks } = makeSvc(storage, tracker);
    await svc.runTask('loadobs-batch');
    await vi.waitFor(() => { expect(runningTasks.has('loadobs-batch')).toBe(false); }, { timeout: 15000, interval: 50 });

    const snapshot = tracker.snapshot('google-free');
    expect(snapshot?.calls).toBe(3); // 1 批调用 + 2 条回退逐条调用
    expect(snapshot?.latencySamples).toBe(3);
    expect(snapshot?.batchSamples).toBe(1);
    expect(snapshot?.batchMatchRate).toBeLessThan(1);
  }, 30000);

  it('reports placeholder validation outcomes to the tracker', async () => {
    ctl.batchMode = 'matched';
    ctl.placeholderMode = 'preserve';
    const passTracker = new NodeLoadTracker();
    const passStorage = createStorage(join(dir, 'placeholder-pass.db'));
    storages.push(passStorage);
    seedTask(passStorage.db, 'loadobs-placeholder-preserve', ['Attack the Dragon now']);
    const now = Date.now();
    passStorage.db.prepare('INSERT OR IGNORE INTO glossary (term, kind, target, task_id, retranslate, count, created_at, normalized_key) VALUES (?,?,?,?,0,1,?,?)')
      .run('Dragon', 'keep', null, 'loadobs-placeholder-preserve', now, 'dragon');
    const passSvc = makeSvc(passStorage, passTracker);
    await passSvc.svc.runTask('loadobs-placeholder-preserve');
    await vi.waitFor(() => { expect(passSvc.runningTasks.has('loadobs-placeholder-preserve')).toBe(false); }, { timeout: 15000, interval: 50 });
    expect(passTracker.snapshot('google-free')?.placeholderSamples).toBeGreaterThanOrEqual(1);
    expect(passTracker.snapshot('google-free')?.placeholderRate).toBe(1);

    ctl.placeholderMode = 'strip';
    const failTracker = new NodeLoadTracker();
    const failStorage = createStorage(join(dir, 'placeholder-strip.db'));
    storages.push(failStorage);
    seedTask(failStorage.db, 'loadobs-placeholder-strip', ['Attack the Dragon now']);
    failStorage.db.prepare('INSERT OR IGNORE INTO glossary (term, kind, target, task_id, retranslate, count, created_at, normalized_key) VALUES (?,?,?,?,0,1,?,?)')
      .run('Dragon', 'keep', null, 'loadobs-placeholder-strip', now, 'dragon');
    const failSvc = makeSvc(failStorage, failTracker);
    await failSvc.svc.runTask('loadobs-placeholder-strip');
    await vi.waitFor(() => { expect(failSvc.runningTasks.has('loadobs-placeholder-strip')).toBe(false); }, { timeout: 15000, interval: 50 });
    expect(failTracker.snapshot('google-free')?.placeholderSamples).toBeGreaterThanOrEqual(1);
    expect(failTracker.snapshot('google-free')?.placeholderRate).toBeLessThan(1);
  }, 30000);
});
