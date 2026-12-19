/**
 * 批量分隔符观测统计集成测试：
 * 节点级 nodeStats.separatorStats 记录批量回包的 matched / mismatched（tooFew/tooMany）、
 * 空响应与失败响应；失败/空响应不能混入分隔符错误统计。
 */
import { describe, it, expect, afterAll, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pino from 'pino';
import { createStorage } from '../../../src/infrastructure/storage/storage.js';
import { createRunTranslationService } from '../../../src/application/translation/run-translation.js';
import { createProxyPool } from '../../../src/application/proxy/proxy-pool.js';

type Mode = 'matched' | 'tooFew' | 'tooMany' | 'empty' | 'failed';
const ctl = vi.hoisted(() => ({ mode: 'matched' as Mode, calls: [] as string[] }));

vi.mock('../../../src/infrastructure/nodes/free/google-node.js', () => ({
  GoogleFreeNode: class {
    id = 'google-free';
    type = 'google-free';
    enabled = true;
    maxChars = 5000;
    adult = false;
    async translate(req: { text: string }) {
      ctl.calls.push(req.text);
      const isBatch = req.text.includes('\n####\n');
      const mapSeg = (seg: string) => seg.replace(/Attack/g, '攻击').replace(/Walk/g, '走').replace(/now/g, '现在');
      if (!isBatch) return { ok: true, text: mapSeg(req.text) };
      if (ctl.mode === 'failed') return { ok: false, text: '', error: 'rate limited' };
      if (ctl.mode === 'empty') return { ok: true, text: '' };
      const segs = req.text.split('\n####\n').map(mapSeg);
      if (ctl.mode === 'tooFew') return { ok: true, text: segs.join('\n') };
      if (ctl.mode === 'tooMany') return { ok: true, text: `${segs.join('\n####\n')}\n####\nEXTRA` };
      return { ok: true, text: segs.join('\n####\n') };
    }
  },
}));

type Storage = ReturnType<typeof createStorage>;
type SeparatorStats = {
  attempts: number;
  matched: number;
  mismatched: number;
  tooFew: number;
  tooMany: number;
  emptySegments: number;
  emptyResponses: number;
  failedResponses: number;
};

function makeSvc(storage: Storage, logs: Record<string, unknown>[]) {
  const runningTasks = new Set<string>();
  const svc = createRunTranslationService({
    storage,
    runningTasks,
    importingTasks: new Set<string>(),
    taskStopFlags: new Map(),
    runStats: new Map(),
    broadcast: () => {},
    log: pino({ level: 'info' }, { write(line: string) { logs.push(JSON.parse(line) as Record<string, unknown>); } }),
    errMsg: (e) => (e instanceof Error ? e.message : String(e)),
    rowCount: (v) => (typeof v === 'number' ? v : Number((v as { c?: unknown } | undefined)?.c ?? 0) || 0),
    proxyPool: createProxyPool(false),
    applyProxySettingsSnapshot: () => {},
    getEntryConcurrency: () => 1,
    getTermAnalysisState: () => ({ complete: true, skipped: false, terms: 0, error: null }),
    sanitizeName: (s) => String(s ?? ''),
    getRetentionDays: () => 7,
  });
  return { svc, runningTasks };
}

function seedTask(db: Storage['db'], taskId: string) {
  const now = Date.now();
  db.prepare('UPDATE nodes SET enabled=0').run();
  const upd = db.prepare("UPDATE nodes SET enabled=1, batch=1, max_chars=5000, priority=10 WHERE id='google-free'").run();
  if (Number((upd as { changes?: unknown }).changes ?? 0) === 0) {
    db.prepare("INSERT INTO nodes (id,type,enabled,priority,max_chars,batch,adult,config) VALUES ('google-free','google-free',1,10,5000,1,0,'{}')").run();
  }
  db.prepare('INSERT INTO tasks (id, profile, status, created_at, updated_at, name, display_name) VALUES (?,?,?,?,?, ?, ?)')
    .run(taskId, 'txt', 'pending', now, now, taskId, taskId);
  for (const [idx, source, hash] of [[0, 'Attack now', 'hsep0'], [1, 'Walk now', 'hsep1']] as Array<[number, string, string]>) {
    db.prepare('INSERT INTO ledger (task_id, idx, source_hash, source, target, origin, node_id, attempts, error, state, state_reason, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)')
      .run(taskId, idx, hash, source, null, null, null, 0, null, 'untranslated', null, now);
    db.prepare('INSERT INTO queue (task_id, idx, source_hash, status, priority) VALUES (?,?,?, ?, ?)')
      .run(taskId, idx, hash, 'pending', 0);
  }
}

describe('batch separator observability stats', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bsep-'));
  const storages: Storage[] = [];
  afterAll(() => {
    for (const s of storages) { try { s.db.close(); } catch { /* 已关闭 */ } }
    for (const t of ['bsep-match', 'bsep-few', 'bsep-many', 'bsep-empty', 'bsep-failed']) {
      rmSync(join(process.cwd(), 'data', 'output', `${t}.json`), { force: true });
    }
    rmSync(dir, { recursive: true, force: true });
  });

  async function runCase(taskId: string, mode: Mode) {
    ctl.mode = mode;
    ctl.calls.length = 0;
    const storage = createStorage(join(dir, `${taskId}.db`));
    storages.push(storage);
    seedTask(storage.db, taskId);
    const logs: Record<string, unknown>[] = [];
    const { svc, runningTasks } = makeSvc(storage, logs);
    await svc.runTask(taskId);
    await vi.waitFor(() => { expect(runningTasks.has(taskId)).toBe(false); }, { timeout: 20000, interval: 50 });
    const done = logs.find((l) => l.msg === 'task run done' || l.msg === 'task run finished with failed entries');
    const nodeStats = done?.nodeStats as Array<{ nodeId: string; calls: number; ok: number; fail: number; separatorStats: SeparatorStats }> | undefined;
    const stats = nodeStats?.find((n) => n.nodeId === 'google-free');
    return { logs, stats };
  }

  it('records matched separators for a successful batch', async () => {
    const { logs, stats } = await runCase('bsep-match', 'matched');
    expect(stats?.separatorStats).toMatchObject({ attempts: 1, matched: 1, mismatched: 0, tooFew: 0, tooMany: 0, emptySegments: 0, emptyResponses: 0, failedResponses: 0 });
    expect(logs.some((l) => l.msg === 'batch separator count mismatch, falling back to sequential per-item translation')).toBe(false);
  }, 30000);

  it('records too_few mismatches and fallback warning', async () => {
    const { logs, stats } = await runCase('bsep-few', 'tooFew');
    expect(stats?.separatorStats).toMatchObject({ attempts: 1, matched: 0, mismatched: 1, tooFew: 1, tooMany: 0, emptyResponses: 0, failedResponses: 0 });
    const warn = logs.find((l) => l.msg === 'batch separator count mismatch, falling back to sequential per-item translation');
    expect(warn).toMatchObject({ nodeId: 'google-free', batchSize: 2, partsLength: 1, expectedParts: 2, actualParts: 1, mismatchType: 'too_few' });
  }, 30000);

  it('records too_many mismatches and fallback warning', async () => {
    const { logs, stats } = await runCase('bsep-many', 'tooMany');
    expect(stats?.separatorStats).toMatchObject({ attempts: 1, matched: 0, mismatched: 1, tooFew: 0, tooMany: 1, emptyResponses: 0, failedResponses: 0 });
    const warn = logs.find((l) => l.msg === 'batch separator count mismatch, falling back to sequential per-item translation');
    expect(warn).toMatchObject({ expectedParts: 2, actualParts: 3, mismatchType: 'too_many' });
  }, 30000);

  it('separates empty responses from separator mismatches', async () => {
    const { logs, stats } = await runCase('bsep-empty', 'empty');
    expect(stats?.separatorStats).toMatchObject({ attempts: 1, matched: 0, mismatched: 0, emptyResponses: 1, failedResponses: 0 });
    expect(logs.some((l) => l.msg === 'batch separator count mismatch, falling back to sequential per-item translation')).toBe(false);
    expect(logs.find((l) => l.msg === 'batch response unavailable, falling back to sequential per-item translation')).toMatchObject({ ok: true, hasText: false, textLength: 0 });
    expect(stats?.calls).toBe(3);
  }, 30000);

  it('separates failed responses from separator mismatches', async () => {
    const { logs, stats } = await runCase('bsep-failed', 'failed');
    expect(stats?.separatorStats).toMatchObject({ attempts: 1, matched: 0, mismatched: 0, emptyResponses: 0, failedResponses: 1 });
    expect(logs.some((l) => l.msg === 'batch separator count mismatch, falling back to sequential per-item translation')).toBe(false);
    expect(logs.find((l) => l.msg === 'batch response unavailable, falling back to sequential per-item translation')).toMatchObject({ ok: false, hasText: false, textLength: 0 });
    expect(stats?.calls).toBe(3);
    expect(stats?.fail).toBe(1);
  }, 30000);
});
