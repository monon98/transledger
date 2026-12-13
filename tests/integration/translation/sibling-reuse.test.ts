/**
 * 运行复用接线测试：同任务同 source_hash 已有已译兄弟行时，
 * 待译条目直接复用兄弟译文结算（channel=reused）、不调用节点适配器；
 * 无兄弟条目照常发送翻译。兄弟行本身不被改写。
 */
import { describe, it, expect, afterAll, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pino from 'pino';
import { createStorage } from '../../../src/infrastructure/storage/storage.js';
import { createRunTranslationService } from '../../../src/application/translation/run-translation.js';
import { createProxyPool } from '../../../src/application/proxy/proxy-pool.js';

const translateCalls: string[] = [];
vi.mock('../../../src/infrastructure/nodes/free/google-node.js', () => ({
  GoogleFreeNode: class {
    id = 'google-free';
    type = 'google-free';
    enabled = true;
    maxChars = 5000;
    adult = false;
    async translate(req: { text: string }) {
      translateCalls.push(req.text);
      const text = req.text.split('\n####\n').map(() => '节点译文').join('\n####\n');
      return { ok: true, text };
    }
  },
}));

const TASK_ID = 'treuse1';

describe('runTask sibling reuse (same source_hash)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'treuse-'));
  let storage: ReturnType<typeof createStorage> | undefined;

  afterAll(() => {
    try { storage?.db.close(); } catch { /* 已关闭 */ }
    rmSync(join(process.cwd(), 'data', 'output', `${TASK_ID}.json`), { force: true });
    rmSync(dir, { recursive: true, force: true });
  });

  it('reuses translated sibling target without calling the node', async () => {
    storage = createStorage(join(dir, 'test.db'));
    const db = storage.db;

    db.prepare('UPDATE nodes SET enabled=0').run();
    const upd = db.prepare("UPDATE nodes SET enabled=1, batch=1 WHERE id='google-free'").run();
    if (Number((upd as { changes?: unknown }).changes ?? 0) === 0) {
      db.prepare("INSERT INTO nodes (id,type,enabled,priority,max_chars,batch,adult,config) VALUES ('google-free','google-free',1,0,5000,1,0,'{}')").run();
    }

    const now = Date.now();
    db.prepare('INSERT INTO tasks (id, profile, status, created_at, updated_at, name, display_name) VALUES (?,?,?,?,?, ?, ?)')
      .run(TASK_ID, 'txt', 'pending', now, now, TASK_ID, TASK_ID);
    const insL = db.prepare('INSERT INTO ledger (task_id, idx, source_hash, source, target, channel, node_id, attempts, error, state, state_reason, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)');
    // idx0：已译兄弟行（不被触碰）；idx1/idx2：同 hash 待译；idx3：无兄弟待译
    insL.run(TASK_ID, 0, 'hdup', 'Hello dup', '兄弟译文', 'free', 'google-free', 1, null, 'translated', null, now);
    insL.run(TASK_ID, 1, 'hdup', 'Hello dup', null, null, null, 0, null, 'untranslated', null, now);
    insL.run(TASK_ID, 2, 'hdup', 'Hello dup', null, null, null, 0, null, 'untranslated', null, now);
    insL.run(TASK_ID, 3, 'huniq', 'Unique line here', null, null, null, 0, null, 'untranslated', null, now);
    for (const idx of [1, 2, 3]) {
      db.prepare('INSERT INTO queue (task_id, idx, source_hash, status, priority) VALUES (?,?,?, ?, ?)')
        .run(TASK_ID, idx, idx === 3 ? 'huniq' : 'hdup', 'pending', 0);
    }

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
    const deadline = Date.now() + 15000;
    while (runningTasks.has(TASK_ID) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(runningTasks.has(TASK_ID)).toBe(false);

    const rows = db.prepare('SELECT idx, target, channel, state FROM ledger WHERE task_id=? ORDER BY idx').all(TASK_ID) as Array<Record<string, unknown>>;
    const byIdx = new Map(rows.map((r) => [Number(r.idx), r]));
    // 兄弟行原样不动
    expect(byIdx.get(0)).toMatchObject({ target: '兄弟译文', channel: 'free', state: 'translated' });
    // idx1/idx2 复用兄弟译文结算，未走节点
    expect(byIdx.get(1)).toMatchObject({ target: '兄弟译文', channel: 'reused', state: 'translated' });
    expect(byIdx.get(2)).toMatchObject({ target: '兄弟译文', channel: 'reused', state: 'translated' });
    // idx3 正常翻译
    expect(byIdx.get(3)).toMatchObject({ target: '节点译文', channel: 'free', state: 'translated' });
    expect(translateCalls.join('\n')).toContain('Unique line here');
    expect(translateCalls.join('\n')).not.toContain('Hello dup');
    const qLeft = Number((db.prepare("SELECT COUNT(*) c FROM queue WHERE task_id=?").get(TASK_ID) as { c: number }).c);
    expect(qLeft).toBe(0);
  });
});
