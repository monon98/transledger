import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createStorage } from '../../../src/infrastructure/storage/storage.js';
import { buildServer } from '../../../src/runtime/daemon/server.js';
import { loginToken, authHeaders } from '../../helpers/test-app.js';

describe('audit log query and export API', () => {
  let dir = '';
  let app: Awaited<ReturnType<typeof buildServer>>;
  let headers: Record<string, string> = {};
  let base = 0;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'audit-api-'));
    const dbPath = join(dir, 'audit.db');
    const storage = createStorage(dbPath);
    base = Date.now();
    const ins = storage.db.prepare('INSERT INTO audit_log (id,task_id,actor,action,target,result,ts,meta) VALUES (?,?,?,?,?,?,?,?)');
    ins.run('a1', 'T1', 'user', 'ledger.apply-translation', '词条1', 'ok', base + 1000, '{"idx":1}');
    ins.run('a2', 'T2', 'system', 'glossary.translate', 'Term', 'done', base + 2000, '{}');
    ins.run('a3', 'T1', '', 'ledger.validate-all', '校验', 'failed', base + 2000, '{"reason":"x"}');
    ins.run('a4', null, 'user', 'task.import', 'a,b"c', 'done', base + 3000, '=cmd');
    ins.run('a5', 'T2', 'user', 'ledger.keep-original', '100%_done', 'ok', base + 4000, null);
    storage.close();
    app = await buildServer(dbPath);
    headers = authHeaders(await loginToken(app));
  });

  afterEach(async () => {
    try { await app.close(); } catch { /* ignore */ }
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  async function getJson(url: string) {
    const res = await app.inject({ method: 'GET', url, headers });
    expect(res.statusCode).toBe(200);
    return JSON.parse(res.payload);
  }

  it('returns a stable newest-first page with total, paging flags and retention', async () => {
    const body = await getJson('/audit');
    expect(body).toMatchObject({ total: 5, limit: 50, offset: 0, hasMore: false, retentionDays: 30 });
    expect(body.items.map((r: { id: string }) => r.id)).toEqual(['a5', 'a4', 'a3', 'a2', 'a1']);
    expect(Object.keys(body.items[0]).sort()).toEqual(['action', 'actor', 'id', 'meta', 'result', 'target', 'task_id', 'ts']);

    const page = await getJson('/audit?limit=2&offset=1');
    expect(page).toMatchObject({ total: 5, limit: 2, offset: 1, hasMore: true });
    expect(page.items.map((r: { id: string }) => r.id)).toEqual(['a4', 'a3']);

    const last = await getJson('/audit?limit=2&offset=4');
    expect(last).toMatchObject({ total: 5, offset: 4, hasMore: false });
    expect(last.items.map((r: { id: string }) => r.id)).toEqual(['a1']);

    const clamped = await getJson('/audit?limit=999&offset=-8');
    expect(clamped).toMatchObject({ limit: 200, offset: 0 });
    const invalid = await getJson('/audit?limit=abc&offset=abc');
    expect(invalid).toMatchObject({ limit: 50, offset: 0 });
  });

  it('filters by actor, action, result, taskId and time range (from inclusive, to exclusive)', async () => {
    const ids = async (qs: string) => (await getJson(`/audit?${qs}`)).items.map((r: { id: string }) => r.id);
    expect(await ids('actor=user&limit=200')).toEqual(['a5', 'a4', 'a1']);
    expect(await ids('actor=system&limit=200')).toEqual(['a3', 'a2']);
    expect(await ids('action=glossary.translate')).toEqual(['a2']);
    expect(await ids('result=failed')).toEqual(['a3']);
    expect(await ids('taskId=T1&limit=200')).toEqual(['a3', 'a1']);
    expect(await ids('taskId=T1&actor=user&limit=200')).toEqual(['a1']);
    expect(await ids(`from=${base + 2000}&to=${base + 3000}&limit=200`)).toEqual(['a3', 'a2']);
    expect(await ids(`from=${base + 1001}&limit=200`)).toEqual(['a5', 'a4', 'a3', 'a2']);
    expect(await ids(`to=${base + 2000}&limit=200`)).toEqual(['a1']);
    expect(await ids(`from=${base + 2000}&to=${base + 2000}`)).toEqual([]);
  });

  it('searches all stored fields with literal LIKE escaping and rejects injection values', async () => {
    const ids = async (q: string) => (await getJson(`/audit?q=${encodeURIComponent(q)}&limit=200`)).items.map((r: { id: string }) => r.id);
    expect(await ids('%_')).toEqual(['a5']);
    expect(await ids('validate')).toEqual(['a3']);
    expect(await ids('TERM')).toEqual(['a2']);
    expect(await ids('校验')).toEqual(['a3']);
    expect(await ids('"reason"')).toEqual(['a3']);
    expect(await ids("' OR 1=1 --")).toEqual([]);
    expect(await getJson(`/audit?taskId=${encodeURIComponent("T1' OR '1'='1")}`)).toMatchObject({ total: 0, items: [] });
  });

  it('exports filtered rows as UTF-8 BOM CSV with all fields, quoting and formula protection', async () => {
    const res = await app.inject({ method: 'GET', url: '/audit/export?actor=user', headers });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain('text/csv');
    expect(res.headers['content-disposition']).toContain('attachment; filename="audit.csv"');
    const payload = res.payload;
    expect(payload.startsWith('\uFEFF')).toBe(true);
    const lines = payload.slice(1).split('\r\n');
    expect(lines[0]).toBe('"id","ts","task_id","actor","action","target","result","meta"');
    expect(lines[1]).toBe(`"a5","${base + 4000}","T2","user","ledger.keep-original","100%_done","ok",""`);
    expect(lines[2]).toBe(`"a4","${base + 3000}","","user","task.import","a,b""c","done","'=cmd"`);
    expect(lines[3]).toBe(`"a1","${base + 1000}","T1","user","ledger.apply-translation","词条1","ok","{""idx"":1}"`);
    expect(lines[4]).toBe('');
    expect(lines).toHaveLength(5);

    const all = await app.inject({ method: 'GET', url: '/audit/export?taskId=T1', headers });
    expect(all.payload).toContain('"a3"');
    expect(all.payload).toContain('"a1"');
    expect(all.payload).not.toContain('"a2"');
    expect(all.payload).not.toContain('"a4"');
  });
});
