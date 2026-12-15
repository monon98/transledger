/**
 * 同批同 hash 去重（19 号清单 #13）集成测试：
 * 同一任务两条原文相同（同 source_hash）的待译词条同批认领时只送节点一份，
 * 另一条留队列，下一批由运行复用缓存/兄弟行直接复用，不再送节点。
 */
import { describe, it, expect, afterAll, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pino from 'pino';
import { createStorage } from '../../../src/infrastructure/storage/storage.js';
import { createRunTranslationService } from '../../../src/application/translation/run-translation.js';
import { createProxyPool } from '../../../src/application/proxy/proxy-pool.js';

const ctl = vi.hoisted(() => ({ attackSegments: 0 }));

vi.mock('../../../src/infrastructure/nodes/free/google-node.js', () => ({
  GoogleFreeNode: class {
    id = 'google-free';
    type = 'google-free';
    enabled = true;
    maxChars = 5000;
    adult = false;
    async translate(req: { text: string }) {
      const mapSeg = (seg: string) => {
        if (seg.includes('Attack')) ctl.attackSegments++;
        return seg.replace(/Attack/g, '攻击').replace(/now/g, '现在');
      };
      const text = req.text.split('\n####\n').map(mapSeg).join('\n####\n');
      return { ok: true, text };
    }
  },
}));

type Storage = ReturnType<typeof createStorage>;

function makeSvc(storage: Storage) {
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
  });
  return { svc, runningTasks };
}

describe('same-batch same-hash dedup', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ts-dedup-'));
  const storages: Storage[] = [];
  afterAll(() => {
    for (const s of storages) { try { s.db.close(); } catch { /* 已关闭 */ } }
    rmSync(join(process.cwd(), 'data', 'output', 'dedup-task.json'), { force: true });
    rmSync(dir, { recursive: true, force: true });
  });

  it('sends duplicate-hash entries to the node only once within a batch', async () => {
    ctl.attackSegments = 0;
    const storage = createStorage(join(dir, 'dedup.db'));
    storages.push(storage);
    const db = storage.db;
    const now = Date.now();
    const taskId = 'dedup-task';
    db.prepare('UPDATE nodes SET enabled=0').run();
    const upd = db.prepare("UPDATE nodes SET enabled=1, batch=1 WHERE id='google-free'").run();
    if (Number((upd as { changes?: unknown }).changes ?? 0) === 0) {
      db.prepare("INSERT INTO nodes (id,type,enabled,priority,max_chars,batch,adult,config) VALUES ('google-free','google-free',1,0,5000,1,0,'{}')").run();
    }
    db.prepare('INSERT INTO tasks (id, profile, status, created_at, updated_at, name, display_name) VALUES (?,?,?,?,?, ?, ?)')
      .run(taskId, 'txt', 'pending', now, now, taskId, taskId);
    const source = 'Attack now';
    for (const idx of [0, 1]) {
      db.prepare('INSERT INTO ledger (task_id, idx, source_hash, source, target, channel, node_id, attempts, error, state, state_reason, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)')
        .run(taskId, idx, 'hdup', source, null, null, null, 0, null, 'untranslated', null, now);
      db.prepare('INSERT INTO queue (task_id, idx, source_hash, status, priority) VALUES (?,?,?, ?, ?)')
        .run(taskId, idx, 'hdup', 'pending', 0);
    }
    const { svc, runningTasks } = makeSvc(storage);
    await svc.runTask(taskId);
    await vi.waitFor(() => { expect(runningTasks.has(taskId)).toBe(false); }, { timeout: 15000, interval: 50 });
    const rows = db.prepare('SELECT idx,target,state FROM ledger WHERE task_id=? ORDER BY idx').all(taskId) as Array<{ idx: number; target: string; state: string }>;
    expect(rows).toHaveLength(2);
    expect(rows[0]!.state).toBe('translated');
    expect(rows[1]!.state).toBe('translated');
    expect(rows[0]!.target).toBe('攻击 现在');
    expect(rows[1]!.target).toBe(rows[0]!.target);
    // 同 hash 在同批只送节点一次，第二条走复用不再送节点
    expect(ctl.attackSegments).toBe(1);
  }, 30000);
});
