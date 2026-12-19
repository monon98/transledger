/**
 * 全节点串行遍历/收集阶段集成测试（门禁终态统一待选择）：
 * - 任一节点候选通过全部判定 → 采纳 translated、清除全部版本行、译文落库；
 * - 全节点判定失败且有候选 → retranslated 待选择，版本行保留各候选（相同文本去重），error 为最后候选失败名；
 * - 全节点判定失败且无候选（占位符严格校验未入册）→ needs_retranslate，避免无版本可选却占据待选择。
 * token 编号：Zephyr Blade(12)=T0(fixed)、Dragon(6)=T1(keep)，token 形如 ⟦Tn⟧。
 */
import { describe, it, expect, afterAll, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pino from 'pino';
import { createStorage } from '../../../src/infrastructure/storage/storage.js';
import { createRunTranslationService } from '../../../src/application/translation/run-translation.js';
import { createProxyPool } from '../../../src/application/proxy/proxy-pool.js';

type Mode = 'pass' | 'drop-fixed' | 'structure' | 'structure-alt';
const ctl = vi.hoisted(() => ({ free: 'drop-fixed' as Mode, internal: 'pass' as Mode, calls: [] as string[] }));

function mapSeg(mode: Mode, seg: string): string {
  let out = seg.replace(/Attack/g, '攻击').replace(/the /g, '').replace(/with/g, '使用').replace(/now/g, '现在');
  if (mode === 'drop-fixed') out = out.replace(/⟦T0⟧/g, '');
  else if (mode === 'structure') out = `${out} {0}`;
  else if (mode === 'structure-alt') out = `${out} {1}`;
  return out;
}

vi.mock('../../../src/infrastructure/nodes/free/google-node.js', () => ({
  GoogleFreeNode: class {
    id = 'google-free';
    type = 'google-free';
    enabled = true;
    maxChars = 5000;
    adult = false;
    async translate(req: { text: string }) {
      ctl.calls.push(`free:${ctl.free}:${req.text}`);
      return { ok: true, text: req.text.split('\n####\n').map((s) => mapSeg(ctl.free, s)).join('\n####\n') };
    }
  },
}));

vi.mock('../../../src/infrastructure/nodes/free/google-internal-node.js', () => ({
  GoogleInternalNode: class {
    id = 'google-internal';
    type = 'google-internal';
    enabled = true;
    maxChars = 5000;
    adult = false;
    async translate(req: { text: string }) {
      ctl.calls.push(`internal:${ctl.internal}:${req.text}`);
      return { ok: true, text: req.text.split('\n####\n').map((s) => mapSeg(ctl.internal, s)).join('\n####\n') };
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
  const insNode = db.prepare("INSERT INTO nodes (id,type,enabled,priority,max_chars,batch,adult,config) VALUES (?,?,?,?,5000,1,0,'{}')");
  for (const [id, prio] of [['google-free', 0], ['google-internal', 10]] as Array<[string, number]>) {
    const upd = db.prepare("UPDATE nodes SET enabled=1, batch=1, priority=? WHERE id=?").run(prio, id);
    if (Number((upd as { changes?: unknown }).changes ?? 0) === 0) insNode.run(id, id, 1, prio);
  }
  db.prepare('INSERT INTO tasks (id, profile, status, created_at, updated_at, name, display_name) VALUES (?,?,?,?,?, ?, ?)')
    .run(taskId, 'txt', 'pending', now, now, taskId, taskId);
  db.prepare('INSERT INTO ledger (task_id, idx, source_hash, source, target, origin, node_id, attempts, error, state, state_reason, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)')
    .run(taskId, 0, 'hgfc0', SOURCE, prior.target, null, null, 0, null, prior.state, null, now);
  db.prepare('INSERT INTO queue (task_id, idx, source_hash, status, priority) VALUES (?,?,?, ?, ?)')
    .run(taskId, 0, 'hgfc0', 'pending', 0);
  const ins = db.prepare('INSERT OR IGNORE INTO glossary (term, kind, target, task_id, retranslate, count, created_at, normalized_key) VALUES (?,?,?,?,0,1,?,?)');
  ins.run('Dragon', 'keep', null, taskId, now, 'dragon');
  ins.run('Zephyr Blade', 'fixed', '泽菲尔之刃', taskId, now, 'zephyr blade');
}

describe('gate-fail collection over all nodes', () => {
  const dir = mkdtempSync(join(tmpdir(), 'gfc-'));
  const storages: Storage[] = [];
  afterAll(() => {
    for (const s of storages) { try { s.db.close(); } catch { /* 已关闭 */ } }
    for (const t of ['gfc-adopt', 'gfc-allfail', 'gfc-keep-old', 'gfc-structure', 'gfc-dedupe', 'gfc-recover']) {
      rmSync(join(process.cwd(), 'data', 'output', `${t}.json`), { force: true });
    }
    rmSync(dir, { recursive: true, force: true });
  });

  async function runCase(taskId: string, prior: { state: string; target: string | null }, free: Mode, internal: Mode) {
    ctl.calls.length = 0;
    ctl.free = free;
    ctl.internal = internal;
    const storage = createStorage(join(dir, `${taskId}.db`));
    storages.push(storage);
    seedTask(storage.db, taskId, prior);
    const { svc, runningTasks } = makeSvc(storage);
    await svc.runTask(taskId);
    await vi.waitFor(() => { expect(runningTasks.has(taskId)).toBe(false); }, { timeout: 20000, interval: 50 });
    const row = storage.db.prepare('SELECT source,target,state,state_reason,error FROM ledger WHERE task_id=? AND idx=0').get(taskId) as any;
    const versions = storage.db.prepare('SELECT target FROM entry_versions WHERE task_id=? AND idx=0 ORDER BY id').all(taskId) as Array<{ target: string }>;
    return { row, versions, calls: [...ctl.calls] };
  }

  it('任一节点通过 → 采纳 translated 并清除全部版本行（重译条目）', async () => {
    const { row, versions } = await runCase('gfc-adopt', { state: 'needs_retranslate', target: '旧译文没有保留词' }, 'drop-fixed', 'pass');
    expect(row.state).toBe('translated');
    expect(String(row.target)).toContain('泽菲尔之刃');
    expect(String(row.target)).toContain('Dragon');
    expect(versions).toEqual([]);
  }, 30000);

  it('占位符缺失的全节点失败 → 无候选版本时降级 needs_retranslate，error 标记 term-placeholder', async () => {
    const { row, versions, calls } = await runCase('gfc-allfail', { state: 'untranslated', target: null }, 'drop-fixed', 'drop-fixed');
    expect(row.state).toBe('needs_retranslate');
    expect(String(row.target)).toBe(SOURCE);
    expect(calls.length).toBeGreaterThanOrEqual(2);
    expect(String(row.error ?? '')).toContain('term-placeholder');
    expect(versions).toEqual([]);
  }, 30000);

  it('零候选降级保留重译前的旧译文，不覆盖为原文', async () => {
    const { row, versions } = await runCase('gfc-keep-old', { state: 'needs_retranslate', target: '旧译文保留' }, 'drop-fixed', 'drop-fixed');
    expect(row.state).toBe('needs_retranslate');
    expect(String(row.target)).toBe('旧译文保留');
    expect(String(row.error ?? '')).toContain('term-placeholder');
    expect(versions).toEqual([]);
  }, 30000);

  it('非占位符门禁的全节点失败 → 待选择保留各候选版本', async () => {
    const { row, versions } = await runCase('gfc-structure', { state: 'untranslated', target: null }, 'structure', 'structure-alt');
    expect(row.state).toBe('retranslated');
    expect(String(row.target)).toBe(SOURCE);
    expect(String(row.error ?? '')).toContain('placeholder-count');
    expect(versions.length).toBeGreaterThanOrEqual(2);
  }, 30000);

  it('各节点候选文本相同 → 版本去重仅一条（首译条目）', async () => {
    const { row, versions } = await runCase('gfc-dedupe', { state: 'untranslated', target: null }, 'structure', 'structure');
    expect(row.state).toBe('retranslated');
    expect(versions.length).toBe(1);
  }, 30000);

  it('零候选降级后再次开始运行会自动补队列并成功采纳', async () => {
    ctl.calls.length = 0;
    ctl.free = 'drop-fixed';
    ctl.internal = 'drop-fixed';
    const storage = createStorage(join(dir, 'gfc-recover.db'));
    storages.push(storage);
    seedTask(storage.db, 'gfc-recover', { state: 'untranslated', target: null });
    const { svc, runningTasks } = makeSvc(storage);
    await svc.runTask('gfc-recover');
    await vi.waitFor(() => { expect(runningTasks.has('gfc-recover')).toBe(false); }, { timeout: 20000, interval: 50 });
    let row = storage.db.prepare('SELECT state,error FROM ledger WHERE task_id=? AND idx=0').get('gfc-recover') as any;
    expect(row.state).toBe('needs_retranslate');
    expect(String(row.error ?? '')).toContain('term-placeholder');
    expect(Number((storage.db.prepare("SELECT COUNT(*) c FROM queue WHERE task_id='gfc-recover'").get() as { c: number }).c)).toBe(0);
    expect(storage.db.prepare("SELECT COUNT(*) c FROM entry_versions WHERE task_id='gfc-recover'").get()).toEqual({ c: 0 });
    ctl.free = 'pass';
    ctl.internal = 'pass';
    await svc.runTask('gfc-recover');
    await vi.waitFor(() => { expect(runningTasks.has('gfc-recover')).toBe(false); }, { timeout: 20000, interval: 50 });
    row = storage.db.prepare('SELECT state,target FROM ledger WHERE task_id=? AND idx=0').get('gfc-recover') as any;
    expect(row.state).toBe('translated');
    expect(String(row.target)).toContain('泽菲尔之刃');
    expect(String(row.target)).toContain('Dragon');
    expect(Number((storage.db.prepare("SELECT COUNT(*) c FROM queue WHERE task_id='gfc-recover'").get() as { c: number }).c)).toBe(0);
  }, 30000);
});
