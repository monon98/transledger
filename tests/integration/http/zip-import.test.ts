import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { mkdtempSync, rmSync, readFileSync, existsSync } from 'node:fs';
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
import { processZipBuffer, ZipImportError } from '../../../src/application/format/zip.js';

function multipartBody(buf: Buffer, filename: string): { body: Buffer; contentType: string } {
  const boundary = '----zip-test-boundary';
  const head = Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: application/zip\r\n\r\n`);
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`);
  return { body: Buffer.concat([head, buf, tail]), contentType: `multipart/form-data; boundary=${boundary}` };
}

describe('zip import/export', () => {
  let app: ReturnType<typeof Fastify>;
  let storage: ReturnType<typeof createStorage>;
  let tmpDir: string;
  let taskId = 'zip-test-task-260101.000000';
  let capturedEntries: Array<Record<string, unknown>> = [];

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
    console.log('ZIPDBG', res.statusCode, res.payload.slice(0, 400));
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
  });

  it('exports back to zip with original names and formats', async () => {
    storage.db.prepare("UPDATE ledger SET target='你好', state='translated' WHERE task_id=? AND idx=0").run(taskId);
    const res = await app.inject({ method: 'GET', url: `/tasks/${taskId}/export` });
    expect(res.statusCode).toBe(200);
    expect(String(res.headers['content-type'])).toContain('zip');
    const zip = new AdmZip(res.rawPayload);
    const names = zip.getEntries().filter((e) => !e.isDirectory).map((e) => e.entryName).sort();
    expect(names).toEqual(['a.txt', 'b.txt', 'c.json', 'd.json']);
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

  it('processZipBuffer strips common top folder and rejects invalid buffer', () => {
    const z = new AdmZip();
    z.addFile('pkg/x.txt', Buffer.from('One<#>一\n', 'utf-8'));
    z.addFile('pkg/y.json', Buffer.from(JSON.stringify({ Two: '二' }), 'utf-8'));
    const result = processZipBuffer(z.toBuffer());
    expect(result.files.map((f) => f.record.name)).toEqual(['x.txt', 'y.json']);
    expect(result.totalEntries).toBe(2);
    expect(() => processZipBuffer(Buffer.from('not a zip'))).toThrow(ZipImportError);
  });
});
