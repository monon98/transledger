import { describe, it, expect } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createStorage } from '../../../src/infrastructure/storage/storage.js';
import { appendLedger, getLedger } from '../../../src/infrastructure/storage/ledger.js';
import { enqueue, claimNext, markDone } from '../../../src/infrastructure/storage/queue.js';
import { saveCheckpoint, loadCheckpoint } from '../../../src/infrastructure/storage/checkpoint.js';

describe('storage', () => {
  it('ledger append + get', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ts-'));
    const dbPath = join(dir, 't.sqlite');
    const s = createStorage(dbPath);
    appendLedger(s.db, { taskId: 't1', idx: 0, sourceHash: 'h', target: 'hi', attempts: 1, ok: true });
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
    markDone(s.db, 't1', 0);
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
});
