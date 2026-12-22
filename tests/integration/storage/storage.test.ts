import { describe, it, expect } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createStorage } from '../../../src/infrastructure/storage/storage.js';
import { DatabaseSync } from 'node:sqlite';
import { appendLedger, getLedger } from '../../../src/infrastructure/storage/ledger.js';
import { enqueue, claimNext, deleteQueueEntry } from '../../../src/infrastructure/storage/queue.js';
import { saveCheckpoint, loadCheckpoint } from '../../../src/infrastructure/storage/checkpoint.js';
import { listTasks, getTask, TASK_COLUMNS } from '../../../src/infrastructure/storage/repositories/tasks.js';
import { listEnabledNodeIds, listNodes } from '../../../src/infrastructure/storage/repositories/nodes.js';

describe('storage', () => {
  it('ledger append + get', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ts-'));
    const dbPath = join(dir, 't.sqlite');
    const s = createStorage(dbPath);
    appendLedger(s.db, { taskId: 't1', idx: 0, sourceHash: 'h', target: 'hi', attempts: 1, state: 'translated' });
    const g = getLedger(s.db, 't1', 0);
    expect(g?.target).toBe('hi');
    s.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('queue claim + done', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ts-'));
    const dbPath = join(dir, 't.sqlite');
    const s = createStorage(dbPath);
    enqueue(s.db, 't1', 0, 'h0');
    enqueue(s.db, 't1', 1, 'h1');
    const c = claimNext(s.db, 't1');
    expect(c?.idx).toBe(0);
    deleteQueueEntry(s.db, 't1', 0);
    const c2 = claimNext(s.db, 't1');
    expect(c2?.idx).toBe(1);
    s.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('queue avoid_node persists', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ts-'));
    const dbPath = join(dir, 't.sqlite');
    const s = createStorage(dbPath);
    enqueue(s.db, 't1', 0, 'h0', 'node-a', 0, 'node-prev');
    const c = claimNext(s.db, 't1');
    expect(c?.avoidNode).toBe('node-prev');
    expect(c?.preferredNode).toBe('node-a');
    s.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('checkpoint save + load + checksum', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ts-'));
    const dbPath = join(dir, 't.sqlite');
    const s = createStorage(dbPath);
    saveCheckpoint(s.db, 't1', { stage: 'prepare', data: { n: 5 } });
    const cp = loadCheckpoint(s.db, 't1');
    expect(cp?.stage).toBe('prepare');
    expect((cp?.data as any).n).toBe(5);
    s.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('proxy endpoints persist new columns', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ts-'));
    const dbPath = join(dir, 't.sqlite');
    const s = createStorage(dbPath);
    s.db.prepare('INSERT INTO proxy_endpoints (id,host,port,protocol,healthy,latency,last_check,fail_count,active,upstream_subscription,ping_fail_count,priority,last_success_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)')
      .run('e1', '1.2.3.4', 8080, 'http', 1, 50, 1000, 0, 1, 'http://sub', 2, 80, 999);
    s.db.prepare('INSERT INTO proxy_subscriptions (url,fail_count,last_refresh_at,last_error,status,removed_at) VALUES (?,?,?,?,?,?)')
      .run('http://sub', 1, 2000, 'err', 'failing', null);
    const row = s.db.prepare('SELECT * FROM proxy_endpoints WHERE id=?').get('e1') as any;
    expect(row.upstream_subscription).toBe('http://sub');
    expect(row.ping_fail_count).toBe(2);
    expect(row.priority).toBe(80);
    expect(row.last_success_at).toBe(999);
    const sub = s.db.prepare('SELECT * FROM proxy_subscriptions WHERE url=?').get('http://sub') as any;
    expect(sub.fail_count).toBe(1);
    expect(sub.status).toBe('failing');
    expect(sub.last_error).toBe('err');
    s.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('default nodes: bing > google-internal > google-free, all three enabled', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ts-'));
    const dbPath = join(dir, 't.sqlite');
    const s = createStorage(dbPath);
    const rows = s.db.prepare("SELECT id, enabled, priority FROM nodes WHERE id IN ('bing','google-internal','google-free')").all() as any[];
    const byId = Object.fromEntries(rows.map((r) => [r.id, r]));
    expect(byId['bing']?.enabled).toBe(1);
    expect(byId['google-internal']?.enabled).toBe(1);
    expect(byId['google-free']?.enabled).toBe(1);
    expect(byId['bing']?.priority).toBeGreaterThan(byId['google-internal']?.priority);
    expect(byId['google-internal']?.priority).toBeGreaterThan(byId['google-free']?.priority);
    s.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('enabled node ids are ordered by priority descending', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ts-'));
    const dbPath = join(dir, 't.sqlite');
    const s = createStorage(dbPath);
    const ids = listEnabledNodeIds(s.db);
    expect(ids).toEqual(['bing', 'google-internal', 'google-free']);
    s.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('legacy DB (user_version=1, missing task_id) migrates without throw', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ts-'));
    const dbPath = join(dir, 'legacy.sqlite');
    const db = new DatabaseSync(dbPath);
    db.exec('CREATE TABLE glossary (term TEXT NOT NULL, kind TEXT NOT NULL, target TEXT, created_at INTEGER NOT NULL)');
    db.exec("INSERT INTO glossary (term, kind, target, created_at) VALUES ('t', 'k', 'v', 1)");
    db.exec('CREATE TABLE ledger (idx INTEGER NOT NULL, source_hash TEXT NOT NULL, target TEXT, created_at INTEGER NOT NULL)');
    db.exec("INSERT INTO ledger (idx, source_hash, target, created_at) VALUES (0, 'h', 'hi', 1)");
    db.exec('CREATE TABLE nodes (id TEXT PRIMARY KEY)');
    db.exec("INSERT INTO nodes (id) VALUES ('n1')");
    db.exec('CREATE TABLE audit_log (id TEXT PRIMARY KEY, actor TEXT NOT NULL, action TEXT NOT NULL)');
    db.exec('CREATE TABLE artifacts (id TEXT PRIMARY KEY, file_name TEXT NOT NULL, file_path TEXT NOT NULL, created_at INTEGER NOT NULL)');
    db.exec('PRAGMA user_version = 1');
    db.close();
    const s = createStorage(dbPath);
    const idx = s.db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='idx_glossary_task_id'").get() as { name?: unknown } | undefined;
    expect(idx?.name).toBe('idx_glossary_task_id');
    const g = s.db.prepare('SELECT term, target, task_id FROM glossary').get() as { term?: unknown; target?: unknown; task_id?: unknown };
    expect(g.term).toBe('t');
    expect(g.target).toBe('v');
    expect(g.task_id).toBe('');
    const provenance = s.db.prepare("SELECT target_source, normalized_key FROM glossary WHERE term='t'").get() as { target_source?: unknown; normalized_key?: unknown };
    expect(provenance.target_source).toBe('auto');
    expect(provenance.normalized_key).toBe('t');
    const l = s.db.prepare('SELECT idx, target, task_id FROM ledger').get() as { idx?: unknown; target?: unknown; task_id?: unknown };
    expect(l.target).toBe('hi');
    expect(l.idx).toBe(0);
    expect(l.task_id).toBe('');
    for (const name of ['idx_nodes_priority', 'idx_audit_created', 'idx_audit_task_ts', 'idx_audit_action_ts', 'idx_artifacts_task', 'idx_artifacts_expires', 'idx_ledger_task_idx', 'idx_ledger_task_state']) {
      const row = s.db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name=?").get(name) as { name?: unknown } | undefined;
      expect(row?.name, name).toBe(name);
    }
    const node = s.db.prepare('SELECT id, priority FROM nodes').get() as { id?: unknown; priority?: unknown };
    expect(node.id).toBe('n1');
    expect(node.priority).toBe(0);
    // t23: 盖戳旧库必须真正可用——tasks 仓储列可 SELECT 可 INSERT、nodes 仓储列可读、glossary 复合主键已升级
    expect(listTasks(s.db)).toEqual([]);
    s.db.prepare(`INSERT INTO tasks (${TASK_COLUMNS}) VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run('lt1', 'p', 'pending', 1, 2, 'zh-CN', 'nm', 'dn', null, null, null);
    expect(getTask(s.db, 'lt1')?.name).toBe('nm');
    expect(getTask(s.db, 'lt1')?.target_lang).toBe('zh-CN');
    expect(listNodes(s.db).some((n) => n.id === 'n1')).toBe(true);
    const gcols = s.db.prepare('PRAGMA table_info(glossary)').all() as { name?: unknown; notnull?: unknown; pk?: unknown }[];
    const gmap = Object.fromEntries(gcols.map((c) => [String(c.name ?? ''), c]));
    expect(gmap['task_id']?.notnull).toBe(1);
    expect(gmap['term']?.pk).toBe(1);
    expect(gmap['task_id']?.pk).toBe(2);
    s.close();
    rmSync(dir, { recursive: true, force: true });
  });
});
