/**
 * 术语占位符运行路径集成测试：
 * - 节点原样返回 ⟦T{n}⟧ → 还原 keep 原文 / fixed 译文后结算成功；
 * - 节点剥掉 ⟦⟧ 只剩裸 T{n}（gin 探针中的典型失败形态）→ 严格计数判负，换节点耗尽后 retranslated。
 */
import { describe, it, expect, afterAll, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pino from 'pino';
import { createStorage } from '../../../src/infrastructure/storage/storage.js';
import { createRunTranslationService } from '../../../src/application/translation/run-translation.js';
import { createProxyPool } from '../../../src/application/proxy/proxy-pool.js';

const ctl = vi.hoisted(() => ({ mode: 'preserve' as 'preserve' | 'strip' }));

vi.mock('../../../src/infrastructure/nodes/free/google-node.js', () => ({
  GoogleFreeNode: class {
    id = 'google-free';
    type = 'google-free';
    enabled = true;
    maxChars = 5000;
    adult = false;
    async translate(req: { text: string }) {
      const mapSeg = (seg: string) => {
        let out = seg.replace(/Attack/g, '攻击').replace(/the /g, '').replace(/with/g, '使用').replace(/now/g, '现在');
        if (ctl.mode === 'strip') out = out.replaceAll('⟦', '').replaceAll('⟧', '');
        return out;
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

function seedTask(db: Storage['db'], taskId: string) {
  const now = Date.now();
  db.prepare('UPDATE nodes SET enabled=0').run();
  const upd = db.prepare("UPDATE nodes SET enabled=1, batch=1 WHERE id='google-free'").run();
  if (Number((upd as { changes?: unknown }).changes ?? 0) === 0) {
    db.prepare("INSERT INTO nodes (id,type,enabled,priority,max_chars,batch,adult,config) VALUES ('google-free','google-free',1,0,5000,1,0,'{}')").run();
  }
  db.prepare('INSERT INTO tasks (id, profile, status, created_at, updated_at, name, display_name) VALUES (?,?,?,?,?, ?, ?)')
    .run(taskId, 'txt', 'pending', now, now, taskId, taskId);
  const source = 'Attack the Dragon with Zephyr Blade now';
  db.prepare('INSERT INTO ledger (task_id, idx, source_hash, source, target, origin, node_id, attempts, error, state, state_reason, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)')
    .run(taskId, 0, 'hph0', source, null, null, null, 0, null, 'untranslated', null, now);
  db.prepare('INSERT INTO queue (task_id, idx, source_hash, status, priority) VALUES (?,?,?, ?, ?)')
    .run(taskId, 0, 'hph0', 'pending', 0);
  const ins = db.prepare('INSERT OR IGNORE INTO glossary (term, kind, target, task_id, retranslate, count, created_at, normalized_key) VALUES (?,?,?,?,0,1,?,?)');
  ins.run('Dragon', 'keep', null, taskId, now, 'dragon');
  ins.run('Zephyr Blade', 'fixed', '泽菲尔之刃', taskId, now, 'zephyr blade');
  return source;
}

describe('term placeholder run path', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tph-'));
  const storages: Storage[] = [];
  afterAll(() => {
    for (const s of storages) { try { s.db.close(); } catch { /* 已关闭 */ } }
    for (const t of ['tph-preserve', 'tph-strip']) {
      rmSync(join(process.cwd(), 'data', 'output', `${t}.json`), { force: true });
    }
    rmSync(dir, { recursive: true, force: true });
  });

  it('node preserving ⟦T{n}⟧ settles with keep term and fixed rendering restored', async () => {
    ctl.mode = 'preserve';
    const storage = createStorage(join(dir, 'preserve.db'));
    storages.push(storage);
    const source = seedTask(storage.db, 'tph-preserve');
    const { svc, runningTasks } = makeSvc(storage);
    await svc.runTask('tph-preserve');
    await vi.waitFor(() => { expect(runningTasks.has('tph-preserve')).toBe(false); }, { timeout: 15000, interval: 50 });
    const row = storage.db.prepare('SELECT source,target,state,state_reason,error FROM ledger WHERE task_id=? AND idx=0').get('tph-preserve') as any;
    expect(row.state).toBe('translated');
    expect(String(row.target)).toContain('Dragon');
    expect(String(row.target)).toContain('泽菲尔之刃');
    expect(String(row.target)).not.toContain('⟦T');
    expect(row.source).toBe(source);
  }, 30000);

  it('node stripping brackets (bare Tn) fails strict count and settles retranslated', async () => {
    ctl.mode = 'strip';
    const storage = createStorage(join(dir, 'strip.db'));
    storages.push(storage);
    const source = seedTask(storage.db, 'tph-strip');
    const { svc, runningTasks } = makeSvc(storage);
    await svc.runTask('tph-strip');
    await vi.waitFor(() => { expect(runningTasks.has('tph-strip')).toBe(false); }, { timeout: 20000, interval: 50 });
    const row = storage.db.prepare('SELECT source,target,state,state_reason,error FROM ledger WHERE task_id=? AND idx=0').get('tph-strip') as any;
    expect(row.state).toBe('retranslated');
    expect(String(row.target)).toBe(source);
  }, 30000);
});
