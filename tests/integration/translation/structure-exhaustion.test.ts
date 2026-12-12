/**
 * t13 F1 接线集成测试：结构耗尽必须经 runTask 生产路径可达 untranslatable/structure。
 * 假 google-free 适配器：批文本按 \n####\n 切分后每段回「译文」（丢弃 {0} 占位符），
 * 结构检查恒失败；DB 只启用 google-free 一个节点，换节点无可用节点后循环耗尽，
 * 断言两条 ledger 落 state='untranslatable' / state_reason='structure' / target=source。
 */
import { describe, it, expect, afterAll, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pino from 'pino';
import { createStorage } from '../../../src/infrastructure/storage/storage.js';
import { createRunTranslationService } from '../../../src/application/translation/run-translation.js';
import { createProxyPool } from '../../../src/application/proxy/proxy-pool.js';

vi.mock('../../../src/infrastructure/nodes/free/google-node.js', () => ({
  GoogleFreeNode: class {
    id = 'google-free';
    type = 'google-free';
    enabled = true;
    maxChars = 5000;
    adult = false;
    async translate(req: { text: string }) {
      const text = req.text.split('\n####\n').map(() => '译文').join('\n####\n');
      return { ok: true, text };
    }
  },
}));

const TASK_ID = 'tstruct1';

describe('runTask structure exhaustion wiring (t13 F1)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tstruct-'));
  let storage: ReturnType<typeof createStorage> | undefined;

  afterAll(() => {
    try { storage?.db.close(); } catch { /* 已关闭 */ }
    rmSync(join(process.cwd(), 'data', 'output', `${TASK_ID}.json`), { force: true });
    rmSync(dir, { recursive: true, force: true });
  });

  it('batch structure failures exhaust nodes then settle untranslatable/structure', async () => {
    storage = createStorage(join(dir, 'test.db'));
    const db = storage.db;

    // 只启用 google-free（batch=1）：唯一的节点即耗尽边界
    db.prepare('UPDATE nodes SET enabled=0').run();
    const upd = db.prepare("UPDATE nodes SET enabled=1, batch=1 WHERE id='google-free'").run();
    if (Number((upd as { changes?: unknown }).changes ?? 0) === 0) {
      db.prepare("INSERT INTO nodes (id,type,enabled,priority,max_chars,batch,adult,config) VALUES ('google-free','google-free',1,0,5000,1,0,'{}')").run();
    }

    const now = Date.now();
    db.prepare('INSERT INTO tasks (id, profile, status, created_at, updated_at, name, display_name) VALUES (?,?,?,?,?, ?, ?)')
      .run(TASK_ID, 'txt', 'pending', now, now, TASK_ID, TASK_ID);
    const sources = ['Hello {0} world', 'Goodbye {0} moon'];
    sources.forEach((source, idx) => {
      db.prepare('INSERT INTO ledger (task_id, idx, source_hash, source, target, channel, node_id, attempts, error, state, state_reason, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)')
        .run(TASK_ID, idx, `h${idx}`, source, null, null, null, 0, null, 'untranslated', null, now);
      db.prepare('INSERT INTO queue (task_id, idx, source_hash, status, priority) VALUES (?,?,?, ?, ?)')
        .run(TASK_ID, idx, `h${idx}`, 'pending', 0);
    });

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

    await svc.runTask(TASK_ID);
    // runTask 内部为后台 IIFE：轮询直到 runningTasks 清空
    const deadline = Date.now() + 15000;
    while (runningTasks.has(TASK_ID) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(runningTasks.has(TASK_ID)).toBe(false);

    const rows = db.prepare('SELECT idx, source, target, state, state_reason FROM ledger WHERE task_id=? ORDER BY idx').all(TASK_ID) as Array<Record<string, unknown>>;
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(row.state, `idx=${String(row.idx)}`).toBe('untranslatable');
      expect(row.state_reason, `idx=${String(row.idx)}`).toBe('structure');
      expect(row.target).toBe(row.source);
    }
    const queueLeft = Number((db.prepare('SELECT COUNT(*) c FROM queue WHERE task_id=?').get(TASK_ID) as { c?: unknown }).c ?? 0);
    expect(queueLeft).toBe(0);
  }, 30000);
});
