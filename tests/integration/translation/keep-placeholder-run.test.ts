/**
 * 保留原文判定细口径集成测试（占位符失败条目处理）：
 * - 仅 keep 占位符丢失、fixed 完整 → 仍可判 kept_original；
 * - fixed 占位符丢失（候选含 keep 词）→ 不进保留，首译全节点失败落待选择（retranslated）；
 * - keep 与 fixed 同时丢失 → fixed 失败拦截细口径放行，重译条目落待选择（retranslated），不被吞进保留。
 *
 * token 编号前提：applyTermPlaceholders 按术语长度降序编号——Zephyr Blade(12) 为 ⟦T0⟧(fixed)、Dragon(6) 为 ⟦T1⟧(keep)。
 */
import { describe, it, expect, afterAll, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pino from 'pino';
import { createStorage } from '../../../src/infrastructure/storage/storage.js';
import { createRunTranslationService } from '../../../src/application/translation/run-translation.js';
import { createProxyPool } from '../../../src/application/proxy/proxy-pool.js';

const ctl = vi.hoisted(() => ({ mode: 'drop-keep-only' as 'drop-keep-only' | 'drop-fixed' | 'drop-all' }));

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
        if (ctl.mode === 'drop-keep-only') {
          out = out.replace(/⟦T1⟧/g, '');
        } else if (ctl.mode === 'drop-fixed') {
          out = out.replace(/⟦T0⟧/g, '');
        } else {
          out = out.replace(/⟦T\d+⟧/g, '');
        }
        return out;
      };
      const text = req.text.split('\n####\n').map(mapSeg).join('\n####\n');
      return { ok: true, text };
    }
  },
}));

type Storage = ReturnType<typeof createStorage>;
const SOURCE = 'Attack the Dragon with Zephyr Blade now';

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

function seedTask(db: Storage['db'], taskId: string, prior: { state: string; target: string | null }) {
  const now = Date.now();
  db.prepare('UPDATE nodes SET enabled=0').run();
  const upd = db.prepare("UPDATE nodes SET enabled=1, batch=1 WHERE id='google-free'").run();
  if (Number((upd as { changes?: unknown }).changes ?? 0) === 0) {
    db.prepare("INSERT INTO nodes (id,type,enabled,priority,max_chars,batch,adult,config) VALUES ('google-free','google-free',1,0,5000,1,0,'{}')").run();
  }
  db.prepare('INSERT INTO tasks (id, profile, status, created_at, updated_at, name, display_name) VALUES (?,?,?,?,?, ?, ?)')
    .run(taskId, 'txt', 'pending', now, now, taskId, taskId);
  db.prepare('INSERT INTO ledger (task_id, idx, source_hash, source, target, origin, node_id, attempts, error, state, state_reason, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)')
    .run(taskId, 0, 'hkph0', SOURCE, prior.target, null, null, 0, null, prior.state, null, now);
  db.prepare('INSERT INTO queue (task_id, idx, source_hash, status, priority) VALUES (?,?,?, ?, ?)')
    .run(taskId, 0, 'hkph0', 'pending', 0);
  const ins = db.prepare('INSERT OR IGNORE INTO glossary (term, kind, target, task_id, retranslate, count, created_at, normalized_key) VALUES (?,?,?,?,0,1,?,?)');
  ins.run('Dragon', 'keep', null, taskId, now, 'dragon');
  ins.run('Zephyr Blade', 'fixed', '泽菲尔之刃', taskId, now, 'zephyr blade');
}

describe('keep-original placeholder fine caliber', () => {
  const dir = mkdtempSync(join(tmpdir(), 'kph-'));
  const storages: Storage[] = [];
  afterAll(() => {
    for (const s of storages) { try { s.db.close(); } catch { /* 已关闭 */ } }
    for (const t of ['kph-keep', 'kph-fixed', 'kph-both']) {
      rmSync(join(process.cwd(), 'data', 'output', `${t}.json`), { force: true });
    }
    rmSync(dir, { recursive: true, force: true });
  });

  async function runCase(taskId: string, mode: typeof ctl.mode, prior: { state: string; target: string | null }) {
    ctl.mode = mode;
    const storage = createStorage(join(dir, `${taskId}.db`));
    storages.push(storage);
    seedTask(storage.db, taskId, prior);
    const { svc, runningTasks } = makeSvc(storage);
    await svc.runTask(taskId);
    await vi.waitFor(() => { expect(runningTasks.has(taskId)).toBe(false); }, { timeout: 20000, interval: 50 });
    return storage.db.prepare('SELECT source,target,state,state_reason,error FROM ledger WHERE task_id=? AND idx=0').get(taskId) as any;
  }

  it('仅 keep 丢失、fixed 完整 → kept_original', async () => {
    const row = await runCase('kph-keep', 'drop-keep-only', { state: 'untranslated', target: null });
    expect(row.state).toBe('kept_original');
    expect(String(row.target)).toBe(SOURCE);
  }, 30000);

  it('fixed 丢失（候选含 keep 词）→ 不进保留，首译全节点失败无候选落需重译', async () => {
    const row = await runCase('kph-fixed', 'drop-fixed', { state: 'untranslated', target: null });
    expect(row.state).toBe('needs_retranslate');
    expect(String(row.target)).toBe(SOURCE);
    expect(String(row.error ?? '')).toContain('term-placeholder');
  }, 30000);

  it('keep 与 fixed 同时丢失 → 细口径拦截，重译条目无候选落需重译而非保留', async () => {
    const row = await runCase('kph-both', 'drop-all', { state: 'needs_retranslate', target: '旧译文没有保留词' });
    expect(row.state).toBe('needs_retranslate');
    expect(String(row.error ?? '')).toContain('term-placeholder');
  }, 30000);
});
