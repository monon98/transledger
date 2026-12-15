import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { mkdtempSync, rmSync, readFileSync, existsSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify from 'fastify';
import multipart from '@fastify/multipart';
import AdmZip from 'adm-zip';
import pino from 'pino';
import { createStorage } from '../../../src/infrastructure/storage/storage.js';
import { registerTaskImportRoutes } from '../../../src/presentation/http/routes/task-import-routes.js';
import { registerTasksRoutes } from '../../../src/presentation/http/routes/tasks-routes.js';
import { deleteTask } from '../../../src/infrastructure/storage/repositories/tasks.js';
import { sanitizeName, errMsg, rowCount, getRetentionDays } from '../../../src/presentation/http/http-helpers.js';
import { processZipBuffer, renderZipFiles, buildZipBuffer, renderJsonSkeletonText, ZipImportError, type ZipFileRecord } from '../../../src/application/format/zip.js';

function multipartBody(buf: Buffer, filename: string, fields?: Record<string, string>, trailingFields?: Record<string, string>): { body: Buffer; contentType: string } {
  const boundary = '----zip-test-boundary';
  const parts: Buffer[] = [];
  for (const [k, v] of Object.entries(fields ?? {})) {
    parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`));
  }
  const head = Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: application/zip\r\n\r\n`);
  const trailing: Buffer[] = [];
  for (const [k, v] of Object.entries(trailingFields ?? {})) {
    trailing.push(Buffer.from(`\r\n--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}`));
  }
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`);
  return { body: Buffer.concat([...parts, head, buf, ...trailing, tail]), contentType: `multipart/form-data; boundary=${boundary}` };
}

describe('zip import/export', () => {
  let app: ReturnType<typeof Fastify>;
  let storage: ReturnType<typeof createStorage>;
  let tmpDir: string;
  let taskId = 'zip-test-task-260101.000000';
  let capturedEntries: Array<Record<string, unknown>> = [];
  let capturedBody: Record<string, unknown> | null = null;

  beforeAll(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), 'zip-import-'));
    storage = createStorage(join(tmpDir, 'test.db'));
    app = Fastify();
    await app.register(multipart, { limits: { fileSize: 20 * 1024 * 1024, files: 1 } });
    const importingTasks = new Set<string>();
    registerTaskImportRoutes({
      app, storage,
      broadcast: () => {},
      log: pino({ enabled: false }),
      sanitizeName, errMsg, importingTasks,
      runningTasks: new Set(),
      runTaskImport: async (id: string, _name: string, body: unknown) => {
        const b = body as { entries?: Array<Record<string, unknown>> };
        capturedBody = b as Record<string, unknown>;
        capturedEntries = Array.isArray(b.entries) ? b.entries : [];
        const now = Date.now();
        const insL = storage.db.prepare('INSERT INTO ledger (task_id, idx, source_hash, source, target, channel, state, created_at) VALUES (?,?,?,?,?,?,?,?)');
        const insQ = storage.db.prepare("INSERT INTO queue (task_id, idx, source_hash, status) VALUES (?,?,?,'pending')");
        capturedEntries.forEach((e, j) => {
          const src = String(e.source ?? '');
          const tgt = typeof e.target === 'string' && e.target ? e.target : null;
          insL.run(id, j, '', src, tgt, tgt ? 'reused' : 'free', tgt ? 'translated' : 'untranslated', now);
          if (!tgt) insQ.run(id, j, '');
        });
        return { ok: true };
      },
      runTermExtraction: async () => ({ termCount: 0, derivedCount: 0 }),
      runTranslationService: { runTask: async () => ({ ok: true }) } as never,
      broadcastImportProgress: () => {},
      setImportCheckpoint: () => {},
    });
    registerTasksRoutes({
      app, storage,
      broadcast: () => {},
      log: pino({ enabled: false }),
      sanitizeName, errMsg, rowCount,
      runStats: new Map(), taskStopFlags: new Map(), runningTasks: new Set(),
      importingTasks, cancelledImports: new Set(),
      getTermAnalysisState: () => ({ complete: true, skipped: false, terms: 0, error: null }),
      getRetentionDays,
    });
    await app.ready();
  });


  afterAll(async () => {
    try { await app.close(); } catch {}
    try { storage.close(); } catch {}
    try { deleteTask(storage.db, taskId); } catch {}
    try { storage.db.prepare('DELETE FROM ledger WHERE task_id=?').run(taskId); } catch {}
    try { storage.db.prepare('DELETE FROM queue WHERE task_id=?').run(taskId); } catch {}
    try { rmSync(join('data', 'tasks', taskId), { recursive: true, force: true }); } catch {}
    try { rmSync(join('data', 'output', `${taskId}.zip`), { force: true }); } catch {}
    try { rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  });

  function buildZip(): Buffer {
    const z = new AdmZip();
    z.addFile('a.txt', Buffer.from('<!>comment\nHello<#>old\nWorld<#>\n', 'utf-8'));
    z.addFile('b.txt', Buffer.from('Apple|||苹果\nBanana|||\n', 'utf-8'));
    z.addFile('c.json', Buffer.from(JSON.stringify([{ source: 'Cat', target: '猫', note: 'keepme' }, { source: 'Dog' }]), 'utf-8'));
    z.addFile('d.json', Buffer.from(JSON.stringify({ Red: '红' }), 'utf-8'));
    z.addFile('e.txt', Buffer.from('plain line without separator\n', 'utf-8'));
    z.addFile('sub/f.txt', Buffer.from('Deep<#>深\n', 'utf-8'));
    return z.toBuffer();
  }

  it('imports one-level txt/json files into a single task with report', async () => {
    const { body, contentType } = multipartBody(buildZip(), 'pack.zip');
    const res = await app.inject({ method: 'POST', url: '/tasks/import-zip', headers: { 'content-type': contentType }, payload: body });
    expect(res.statusCode).toBe(200);
    await vi.waitFor(() => expect(capturedEntries).toHaveLength(7), { timeout: 3000 });
    const parsed = JSON.parse(res.payload) as { id: string; report: { totalEntries: number; files: Array<{ name: string; status: string; reason?: string }> } };
    taskId = parsed.id;
    expect(taskId).toMatch(/^pack-\d{6}\.\d{6}$/);
    expect(parsed.report.totalEntries).toBe(7);
    const byName = new Map(parsed.report.files.map((f) => [f.name, f]));
    expect(byName.get('a.txt')?.status).toBe('imported');
    expect(byName.get('b.txt')?.status).toBe('imported');
    expect(byName.get('c.json')?.status).toBe('imported');
    expect(byName.get('d.json')?.status).toBe('imported');
    expect(byName.get('e.txt')).toMatchObject({ status: 'skipped', reason: 'format-mismatch' });
    expect(byName.get('sub/f.txt')).toMatchObject({ status: 'skipped', reason: 'nested-path' });
    expect(capturedEntries).toHaveLength(7);
    expect(capturedEntries[0]).toMatchObject({ source: 'Hello', target: 'old' });
    const manifestPath = join('data', 'tasks', taskId, 'manifest.json');
    expect(existsSync(manifestPath)).toBe(true);
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf-8')) as { files: Array<{ name: string; kind: string; entryStart: number; entryCount: number }> };
    expect(manifest.files.map((f) => [f.name, f.kind, f.entryStart, f.entryCount])).toEqual([
      ['a.txt', 'txt-sep', 0, 2],
      ['b.txt', 'txt-pipe', 2, 2],
      ['c.json', 'json-array', 4, 2],
      ['d.json', 'json-map', 6, 1],
    ]);
    // 跳过文件原始字节落盘并记入 manifest，导出时按原路径完整还原
    const manifestFull = JSON.parse(readFileSync(manifestPath, 'utf-8')) as { skippedFiles?: Array<{ name: string; reason: string; dataFile: string }> };
    expect(manifestFull.skippedFiles?.map((s) => [s.name, s.reason])).toEqual(expect.arrayContaining([
      ['e.txt', 'format-mismatch'],
      ['sub/f.txt', 'nested-path'],
    ]));
  });

  it('exports back to zip with original names and formats', async () => {
    storage.db.prepare("UPDATE ledger SET target='你好', state='translated' WHERE task_id=? AND idx=0").run(taskId);
    const res = await app.inject({ method: 'GET', url: `/tasks/${taskId}/export` });
    expect(res.statusCode).toBe(200);
    expect(String(res.headers['content-type'])).toContain('zip');
    const zip = new AdmZip(res.rawPayload);
    const names = zip.getEntries().filter((e) => !e.isDirectory).map((e) => e.entryName).sort();
    // 跳过文件（无分隔 txt、深层文件）按原路径原始字节完整还原进导出包
    expect(names).toEqual(['a.txt', 'b.txt', 'c.json', 'd.json', 'e.txt', 'sub/f.txt']);
    expect(zip.readFile('e.txt')?.toString('utf-8')).toBe('plain line without separator\n');
    expect(zip.readFile('sub/f.txt')?.toString('utf-8')).toBe('Deep<#>深\n');
    const aTxt = zip.readFile('a.txt')?.toString('utf-8') ?? '';
    expect(aTxt).toContain('<!>comment');
    expect(aTxt).toContain('Hello<#>你好');
    expect(aTxt).not.toContain('old');
    const bTxt = zip.readFile('b.txt')?.toString('utf-8') ?? '';
    expect(bTxt).toContain('Apple|||苹果');
    expect(bTxt).toContain('Banana|||');
    const cJson = JSON.parse(zip.readFile('c.json')?.toString('utf-8') ?? '[]') as Array<Record<string, unknown>>;
    expect(cJson[0]).toMatchObject({ source: 'Cat', target: '猫', note: 'keepme' });
    expect(cJson[1]).toMatchObject({ source: 'Dog', target: 'Dog' });
    const dJson = JSON.parse(zip.readFile('d.json')?.toString('utf-8') ?? '{}') as Record<string, string>;
    expect(dJson).toEqual({ Red: '红' });
  });

  it('processZipBuffer keeps common top folder in record names and rejects invalid buffer', () => {
    const z = new AdmZip();
    z.addFile('pkg/x.txt', Buffer.from('One<#>一\n', 'utf-8'));
    z.addFile('pkg/y.json', Buffer.from(JSON.stringify({ Two: '二' }), 'utf-8'));
    const result = processZipBuffer(z.toBuffer());
    // 公共顶层只影响扫描名（剥离后判层级），记录名/导出名保留原路径 pack/ 层级
    expect(result.files.map((f) => f.record.name)).toEqual(['pkg/x.txt', 'pkg/y.json']);
    expect(result.totalEntries).toBe(2);
    expect(() => processZipBuffer(Buffer.from('not a zip'))).toThrow(ZipImportError);
  });
  it('only scans txt/json by extension, keeps top folder, and captures skipped bytes for restore', () => {
    const z = new AdmZip();
    z.addFile('pack/a.txt', Buffer.from('One<#>一\n', 'utf-8'));
    z.addFile('pack/readme.md', Buffer.from('Hidden<#>藏\n', 'utf-8'));
    const jsonText = '[\n  {\n    "source": "Two",\n    "target": "二",\n    "note": "n"\n  }\n]\n';
    z.addFile('pack/data.json', Buffer.from(jsonText, 'utf-8'));
    const result = processZipBuffer(z.toBuffer());
    expect(result.files.map((f) => f.record.name)).toEqual(['pack/a.txt', 'pack/data.json']);
    // .md 即使内容含 <#/> 分隔符也不扫描，按原始字节捕获待导出还原
    expect(result.skipped.map((s) => ({ name: s.name, reason: s.reason }))).toEqual([{ name: 'pack/readme.md', reason: 'unsupported-extension' }]);
    expect(result.skipped[0]?.data.toString('utf-8')).toBe('Hidden<#>藏\n');
    const dataByName = new Map(result.files.map((f) => [f.record.name, f.skeleton ?? f.template]));
    const targets = new Map(result.files.flatMap((f) => f.entries).map((_, i) => [i, `T${i}`]));
    const rendered = renderZipFiles({ format: 'zip', files: result.files.map((f) => f.record) }, (rec: ZipFileRecord) => dataByName.get(rec.name), targets);
    expect(rendered.map((r) => r.name)).toEqual(['pack/a.txt', 'pack/data.json']);
    // JSON 以源文件为模板回填：缩进/键序/其它键原样保留，只换 target 字面量
    const renderedJson = rendered.find((r) => r.name === 'pack/data.json')?.data.toString('utf-8') ?? '';
    expect(renderedJson).toContain('"target": "T1"');
    expect(renderedJson).toContain('\n    "note": "n"\n');
    expect(renderedJson).not.toContain('二');
  });
  it('round-trips json files with empty sources without shifting targets', () => {
    const z = new AdmZip();
    z.addFile('c.json', Buffer.from(JSON.stringify([{ source: 'Cat', target: '猫' }, { source: '', target: 'keep' }, { source: 'Dog' }]), 'utf-8'));
    z.addFile('d.json', Buffer.from(JSON.stringify({ Red: '红', '': 'emptyval', Blue: '蓝' }), 'utf-8'));
    const result = processZipBuffer(z.toBuffer());
    const dataByName = new Map(result.files.map((f) => [f.record.name, f.skeleton]));
    const targets = new Map(result.files.flatMap((f) => f.entries).map((_, i) => [i, `T${i}`]));
    const rendered = renderZipFiles({ format: 'zip', files: result.files.map((f) => f.record) }, (rec: ZipFileRecord) => dataByName.get(rec.name), targets);
    const out = new AdmZip(buildZipBuffer(rendered));
    const c = JSON.parse(out.readFile('c.json')?.toString('utf-8') ?? '[]') as Array<Record<string, unknown>>;
    expect(c[0]?.target).toBe('T0');
    expect(c[1]?.target).toBe('keep');
    expect(c[2]?.target).toBe('T1');
    const d = JSON.parse(out.readFile('d.json')?.toString('utf-8') ?? '{}') as Record<string, string>;
    expect(d).toEqual({ Red: 'T2', '': 'emptyval', Blue: 'T3' });
  });
  it('round-trips pure string json arrays with empty strings without shifting targets', () => {
    const z = new AdmZip();
    z.addFile('s.json', Buffer.from(JSON.stringify(['Cat', '', 'Dog', { source: 'Bird', target: '鸟' }]), 'utf-8'));
    const result = processZipBuffer(z.toBuffer());
    expect(result.files.map((f) => f.record.name)).toEqual(['s.json']);
    expect(result.files[0]?.entries.map((e) => e.source)).toEqual(['Cat', 'Dog', 'Bird']);
    const dataByName = new Map(result.files.map((f) => [f.record.name, f.skeleton]));
    const targets = new Map(result.files.flatMap((f) => f.entries).map((_, i) => [i, `T${i}`]));
    const rendered = renderZipFiles({ format: 'zip', files: result.files.map((f) => f.record) }, (rec: ZipFileRecord) => dataByName.get(rec.name), targets);
    const out = new AdmZip(buildZipBuffer(rendered));
    const s = JSON.parse(out.readFile('s.json')?.toString('utf-8') ?? '[]') as unknown[];
    expect(s).toEqual(['T0', '', 'T1', { source: 'Bird', target: 'T2' }]);
  });
  it('forwards baseTaskId to import service for incremental matching', async () => {
    // 先重置捕获：waitFor 条件必须等本次请求的新捕获，否则上一个用例的残留 capturedBody 会让等待立即假通过
    capturedBody = null;
    capturedEntries = [];
    const z = new AdmZip();
    z.addFile('only.txt', Buffer.from('Solo<#>独\n', 'utf-8'));
    const { body, contentType } = multipartBody(z.toBuffer(), 'pack2.zip', { baseTaskId: 'some-base-task' });
    const res = await app.inject({ method: 'POST', url: '/tasks/import-zip', headers: { 'content-type': contentType }, payload: body });
    expect(res.statusCode).toBe(200);
    await vi.waitFor(() => expect(capturedBody?.baseTaskId).toBe('some-base-task'), { timeout: 3000 });
    expect(capturedBody?.format).toBe('zip');
    expect(capturedBody?.baseTaskId).toBe('some-base-task');
    const parsed = JSON.parse(res.payload) as { id: string };
    try { deleteTask(storage.db, parsed.id); } catch {}
    try { storage.db.prepare('DELETE FROM ledger WHERE task_id=?').run(parsed.id); } catch {}
    try { storage.db.prepare('DELETE FROM queue WHERE task_id=?').run(parsed.id); } catch {}
    try { rmSync(join('data', 'tasks', parsed.id), { recursive: true, force: true }); } catch {}
  });
  it('forwards fields placed after the file part (browser FormData order)', async () => {
    capturedBody = null;
    capturedEntries = [];
    const z = new AdmZip();
    z.addFile('only2.txt', Buffer.from('Solo2<#>独二\n', 'utf-8'));
    const { body, contentType } = multipartBody(z.toBuffer(), 'pack3.zip', undefined, { baseTaskId: 'trailing-base-task' });
    const res = await app.inject({ method: 'POST', url: '/tasks/import-zip', headers: { 'content-type': contentType }, payload: body });
    expect(res.statusCode).toBe(200);
    await vi.waitFor(() => expect(capturedBody?.baseTaskId).toBe('trailing-base-task'), { timeout: 3000 });
    expect(capturedBody?.format).toBe('zip');
    const parsed = JSON.parse(res.payload) as { id: string };
    try { deleteTask(storage.db, parsed.id); } catch {}
    try { storage.db.prepare('DELETE FROM ledger WHERE task_id=?').run(parsed.id); } catch {}
    try { storage.db.prepare('DELETE FROM queue WHERE task_id=?').run(parsed.id); } catch {}
    try { rmSync(join('data', 'tasks', parsed.id), { recursive: true, force: true }); } catch {}
  });
  it('renderJsonSkeletonText renders a large skeleton in linear time (regression: quadratic edit application)', () => {
    const n = 20000;
    const elems = Array.from({ length: n }, (_, i) => ({ idx: i, source: `source-${i}`, sourceHash: 'h'.repeat(40), kind: 'json-array' }));
    const skeleton = JSON.stringify(elems);
    const targets = new Map(elems.map((e, i) => [i, `译文-${i}`]));
    const t0 = Date.now();
    const out = renderJsonSkeletonText('json-array', skeleton, targets);
    const elapsed = Date.now() - t0;
    const parsed = JSON.parse(out) as Array<Record<string, unknown>>;
    expect(parsed).toHaveLength(n);
    expect(parsed[0]?.target).toBe('译文-0');
    expect(parsed[n - 1]?.target).toBe(`译文-${n - 1}`);
    // 旧实现逐编辑整串重拼在该规模需数十秒；单遍拼接应在 2s 内（实测约百毫秒级）
    expect(elapsed).toBeLessThan(2000);
  });
  it('export reuses cached artifact until ledger fingerprint changes', async () => {
    const db = storage.db;
    const id = 'exp-cache-task';
    const now = Date.now();
    const insL = db.prepare('INSERT INTO ledger (task_id, idx, source_hash, source, target, channel, state, created_at) VALUES (?,?,?,?,?,?,?,?)');
    insL.run(id, 0, '', 'Cache source A', '缓存译文A', 'free', 'translated', now);
    insL.run(id, 1, '', 'Cache source B', '缓存译文B', 'free', 'translated', now);
    const outPath = join('data', 'output', `${id}.json`);
    try {
      const r1 = await app.inject({ method: 'GET', url: `/tasks/${id}/export` });
      expect(r1.statusCode).toBe(200);
      const body1 = JSON.parse(r1.payload) as Record<string, string>;
      expect(body1['Cache source A']).toBe('缓存译文A');
      const art1 = db.prepare("SELECT fingerprint FROM artifacts WHERE task_id=? AND file_name=?").get(id, `${id}.json`) as { fingerprint?: unknown } | undefined;
      expect(art1?.fingerprint).toBeTruthy();
      const m1 = statSync(outPath).mtimeMs;
      const r2 = await app.inject({ method: 'GET', url: `/tasks/${id}/export` });
      expect(r2.statusCode).toBe(200);
      expect(JSON.parse(r2.payload)).toEqual(body1);
      // 指纹命中：直接下载已存文件，未重新生成（mtime 不变）
      expect(statSync(outPath).mtimeMs).toBe(m1);
      // 变更译文并新增版本 → 指纹变化 → 重新生成
      db.prepare("UPDATE ledger SET target='缓存译文A2' WHERE task_id=? AND idx=0").run(id);
      db.prepare('INSERT INTO entry_versions (task_id, idx, target, node_id, selected, created_at) VALUES (?,?,?,?,?,?)').run(id, 0, '缓存译文A2', 'free', 1, now + 1);
      const r3 = await app.inject({ method: 'GET', url: `/tasks/${id}/export` });
      const body3 = JSON.parse(r3.payload) as Record<string, string>;
      expect(body3['Cache source A']).toBe('缓存译文A2');
    } finally {
      try { rmSync(outPath, { force: true }); } catch {}
      try { db.prepare('DELETE FROM artifacts WHERE task_id=?').run(id); } catch {}
      try { db.prepare('DELETE FROM ledger WHERE task_id=?').run(id); } catch {}
      try { db.prepare('DELETE FROM entry_versions WHERE task_id=?').run(id); } catch {}
    }
  });

});
