/**
 * 重译待选择语义集成测试：
 * - 重译过门禁 -> translated 自动采纳新版（不再产生 retranslated）；
 * - 重译未过门禁 -> retranslated(待选择)：target=源文、全部引擎版本入册、无选中版本；
 * - 选版端点：选中版本后落 translated、删除其余版本；
 * - 导出：待选择/需重译未采纳时以源文展示。
 */
import { describe, it, expect, afterAll, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pino from 'pino';
import { createStorage } from '../../../src/infrastructure/storage/storage.js';
import { createRunTranslationService } from '../../../src/application/translation/run-translation.js';
import { createProxyPool } from '../../../src/application/proxy/proxy-pool.js';
import { createFakeTaskImportHarness, fakeReply, type FakeTaskImportHarness } from '../../helpers/test-app.js';
import { exportTranslated } from '../../../src/application/incremental/export.js';

const ctl = vi.hoisted(() => ({ mode: 'good' as 'good' | 'badqa' }));

vi.mock('../../../src/infrastructure/nodes/free/google-node.js', () => ({
  GoogleFreeNode: class {
    id = 'google-free';
    type = 'google-free';
    enabled = true;
    maxChars = 5000;
    adult = false;
    async translate(req: { text: string }) {
      const mapSeg = (seg: string) => (ctl.mode === 'good'
        ? seg.replace(/Attack/g, '攻击').replace(/the /g, '').replace(/now/g, '现在')
        : 'Attack Dragon now fast');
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

function seedRetranslateTask(db: Storage['db'], taskId: string) {
  const now = Date.now();
  db.prepare('UPDATE nodes SET enabled=0').run();
  const upd = db.prepare("UPDATE nodes SET enabled=1, batch=1 WHERE id='google-free'").run();
  if (Number((upd as { changes?: unknown }).changes ?? 0) === 0) {
    db.prepare("INSERT INTO nodes (id,type,enabled,priority,max_chars,batch,adult,config) VALUES ('google-free','google-free',1,0,5000,1,0,'{}')").run();
  }
  db.prepare('INSERT INTO tasks (id, profile, status, created_at, updated_at, name, display_name) VALUES (?,?,?,?,?, ?, ?)')
    .run(taskId, 'txt', 'pending', now, now, taskId, taskId);
  const source = 'Attack the Dragon now';
  db.prepare('INSERT INTO ledger (task_id, idx, source_hash, source, target, channel, node_id, attempts, error, state, state_reason, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)')
    .run(taskId, 0, 'hpend0', source, '旧译文', 'free', 'bing', 1, null, 'needs_retranslate', 'glossary', now);
  db.prepare('INSERT INTO queue (task_id, idx, source_hash, status, priority) VALUES (?,?,?, ?, ?)')
    .run(taskId, 0, 'hpend0', 'pending', 0);
  db.prepare("INSERT INTO entry_versions (task_id, idx, target, node_id, selected, created_at) VALUES (?,0,'旧译文','bing',1,?)").run(taskId, now - 1000);
  db.prepare("INSERT OR IGNORE INTO glossary (term, kind, target, task_id, retranslate, count, created_at, normalized_key) VALUES ('Dragon','keep',NULL,'',0,1,?,'dragon')").run(now);
  return source;
}

async function runAndWait(svc: ReturnType<typeof makeSvc>['svc'], runningTasks: Set<string>, taskId: string) {
  await svc.runTask(taskId);
  await vi.waitFor(() => { expect(runningTasks.has(taskId)).toBe(false); }, { timeout: 20000, interval: 50 });
}

describe('retranslate pending-selection semantics', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tpend-'));
  const storages: Storage[] = [];
  afterAll(() => {
    for (const s of storages) { try { s.db.close(); } catch { /* 已关闭 */ } }
    for (const t of ['tpend-good', 'tpend-bad']) {
      rmSync(join(process.cwd(), 'data', 'output', `${t}.json`), { force: true });
    }
    rmSync(dir, { recursive: true, force: true });
  });

  it('retranslation passing gates adopts as translated and auto-selects new version', async () => {
    ctl.mode = 'good';
    const storage = createStorage(join(dir, 'good.db'));
    storages.push(storage);
    seedRetranslateTask(storage.db, 'tpend-good');
    const { svc, runningTasks } = makeSvc(storage);
    await runAndWait(svc, runningTasks, 'tpend-good');
    const row = storage.db.prepare('SELECT target,state FROM ledger WHERE task_id=? AND idx=0').get('tpend-good') as any;
    expect(row.state).toBe('translated');
    expect(String(row.target)).toContain('Dragon');
    const vers = storage.db.prepare('SELECT target,selected FROM entry_versions WHERE task_id=? AND idx=0 ORDER BY created_at').all('tpend-good') as any[];
    expect(vers.length).toBeGreaterThanOrEqual(2);
    const selected = vers.filter((v) => Number(v.selected) === 1);
    expect(selected).toHaveLength(1);
    expect(String(selected[0].target)).toContain('攻击');
  }, 30000);

  it('retranslation failing gates becomes pending selection with all engine versions kept unselected', async () => {
    ctl.mode = 'badqa';
    const storage = createStorage(join(dir, 'bad.db'));
    storages.push(storage);
    const source = seedRetranslateTask(storage.db, 'tpend-bad');
    const { svc, runningTasks } = makeSvc(storage);
    await runAndWait(svc, runningTasks, 'tpend-bad');
    const row = storage.db.prepare('SELECT source,target,state,error FROM ledger WHERE task_id=? AND idx=0').get('tpend-bad') as any;
    expect(row.state).toBe('retranslated');
    expect(String(row.target)).toBe(source);
    expect(String(row.error ?? '')).not.toBe('');
    const vers = storage.db.prepare('SELECT target,selected FROM entry_versions WHERE task_id=? AND idx=0').all('tpend-bad') as any[];
    expect(vers.length).toBeGreaterThanOrEqual(2);
    expect(vers.some((v) => String(v.target).includes('Attack Dragon'))).toBe(true);
    expect(vers.every((v) => Number(v.selected) === 0)).toBe(true);
  }, 30000);
});

describe('pending selection select + export fallback', () => {
  let h: FakeTaskImportHarness;
  afterAll(() => h?.cleanup());

  it('selecting a version settles translated, deletes other versions, leaves pending list', async () => {
    h = createFakeTaskImportHarness();
    const db = h.storage.db as any;
    const id = `pend-sel-${Date.now()}`;
    h.trackFile(id);
    const now = Date.now();
    db.prepare('INSERT INTO tasks (id, profile, status, created_at, updated_at, name, display_name) VALUES (?,?,?,?,?, ?, ?)')
      .run(id, 'txt', 'done', now, now, id, id);
    db.prepare('INSERT INTO ledger (task_id, idx, source_hash, source, target, channel, node_id, attempts, error, state, state_reason, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)')
      .run(id, 0, 'hpsel0', 'Attack the Dragon now', 'Attack the Dragon now', 'free', 'google-free', 1, 'english-residue', 'retranslated', 'gate', now);
    db.prepare("INSERT INTO entry_versions (task_id, idx, target, node_id, selected, created_at) VALUES (?,0,'旧译文','bing',0,?)").run(id, now - 2000);
    const v2 = db.prepare("INSERT INTO entry_versions (task_id, idx, target, node_id, selected, created_at) VALUES (?,0,'攻击 Dragon 现在','google-free',0,?) RETURNING id").get(id, now - 1000) as any;
    const getEntries = h.handlers.get('GET /tasks/:id/retranslate-entries');
    const before = await getEntries({ params: { id }, query: {} }, fakeReply());
    expect(before.entries.map((e: any) => e.idx)).toContain(0);
    const select = h.handlers.get('POST /tasks/:id/versions/:versionId/select');
    const res = await select({ params: { id, versionId: String(v2.id) } }, fakeReply());
    expect(res.ok).toBe(true);
    const row = db.prepare('SELECT target,state FROM ledger WHERE task_id=? AND idx=0').get(id) as any;
    expect(row.state).toBe('translated');
    expect(String(row.target)).toBe('攻击 Dragon 现在');
    const vers = db.prepare('SELECT id FROM entry_versions WHERE task_id=? AND idx=0').all(id) as any[];
    expect(vers).toHaveLength(1);
    expect(Number(vers[0].id)).toBe(Number(v2.id));
    const after = await getEntries({ params: { id }, query: {} }, fakeReply());
    expect(after.entries.map((e: any) => e.idx)).not.toContain(0);
  });

  it('exportTranslated falls back to source for pending/needs_retranslate', () => {
    const out = exportTranslated([
      { idx: 0, source: 'Attack the Dragon now', target: 'Attack the Dragon now', state: 'retranslated', sourceHash: 'a' },
      { idx: 1, source: 'Hello world', target: '旧译文', state: 'needs_retranslate', sourceHash: 'b' },
      { idx: 2, source: 'Good day', target: '好日子', state: 'translated', sourceHash: 'c' },
    ]);
    expect(out.find((e) => e.idx === 0)?.target).toBe('Attack the Dragon now');
    expect(out.find((e) => e.idx === 1)?.target).toBe('Hello world');
    expect(out.find((e) => e.idx === 2)?.target).toBe('好日子');
  });
});
