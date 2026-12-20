import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import Fastify from 'fastify';
import { createStorage } from '../../../src/infrastructure/storage/storage.js';
import { registerOpsRoutes } from '../../../src/presentation/http/routes/ops-routes.js';
import { getRetentionDays, sanitizeName, setSetting } from '../../../src/presentation/http/http-helpers.js';
import { deleteArtifactById, listActiveArtifacts, listExpiredOrDeletedArtifacts, upsertArtifact } from '../../../src/infrastructure/storage/repositories/artifacts.js';

const DAY = 86400000;

describe('artifact management HTTP API', () => {
  let tmpRoot = '';
  let outDir = '';
  let storage: ReturnType<typeof createStorage>;
  let app: ReturnType<typeof Fastify>;

  const writeOut = (name: string, content: string): string => {
    const fp = join(outDir, name);
    mkdirSync(outDir, { recursive: true });
    writeFileSync(fp, content);
    return fp;
  };

  const seed = (id: string, fileName: string, content: string, options: {
    taskId?: string; taskName?: string; sourceFileName?: string; targetLang?: string;
    createdAt?: number; expiresAt?: number; deletedAt?: number | null; filePath?: string;
  } = {}): string => {
    const filePath = options.filePath ?? writeOut(fileName, content);
    const createdAt = options.createdAt ?? Date.now();
    upsertArtifact(storage.db, {
      id, taskId: options.taskId ?? 'task-' + id, taskName: options.taskName ?? '任务 ' + id,
      fileName, filePath, kind: 'final', targetLang: options.targetLang ?? 'zh',
      sizeBytes: Buffer.byteLength(content), sourceFileName: options.sourceFileName ?? fileName,
      createdAt, expiresAt: options.expiresAt ?? createdAt + 7 * DAY, deletedAt: options.deletedAt ?? null,
    });
    return filePath;
  };

  beforeAll(async () => {
    tmpRoot = mkdtempSync(join(tmpdir(), 'artifact-management-'));
    outDir = join(tmpRoot, 'output');
    storage = createStorage(join(tmpRoot, 'test.db'));
    app = Fastify();
    registerOpsRoutes({
      app, storage, sanitizeName,
      safeOutputPath: (input) => {
        if (input == null) return null;
        const name = basename(String(input));
        if (!name || name === '.' || name === '..') return null;
        return join(outDir, name);
      },
      setSetting: (key, value) => setSetting(storage, key, value),
      getRetentionDays,
      getEntryConcurrency: () => 2,
    });
    await app.ready();
  });

  afterAll(async () => {
    try { await app.close(); } catch {}
    try { storage.close(); } catch {}
    rmSync(tmpRoot, { recursive: true, force: true });
  });

  beforeEach(() => {
    storage.db.prepare('DELETE FROM artifacts').run();
    storage.db.prepare("DELETE FROM app_settings WHERE key='artifactRetentionDays'").run();
    rmSync(outDir, { recursive: true, force: true });
    mkdirSync(outDir, { recursive: true });
  });

  it('validates and persists artifact retention, and applies it to newly created artifacts', async () => {
    const initial = await app.inject({ method: 'GET', url: '/settings/artifacts' });
    expect(initial.statusCode).toBe(200);
    expect(initial.json()).toEqual({ retentionDays: 7 });

    for (const retentionDays of [0, -1, 1.5, 3651]) {
      const res = await app.inject({ method: 'POST', url: '/settings/artifacts', payload: { retentionDays } });
      expect(res.statusCode).toBe(400);
      expect(res.json()).toEqual({ error: 'retentionDays must be an integer between 1 and 3650' });
    }
    for (const payload of [{}, { extra: true }, { retentionDays: 'invalid' }, { retentionDays: null }]) {
      const res = await app.inject({ method: 'POST', url: '/settings/artifacts', payload });
      expect(res.statusCode).toBe(400);
    }
    const saved = await app.inject({ method: 'POST', url: '/settings/artifacts', payload: { retentionDays: 14 } });
    expect(saved.statusCode).toBe(200);
    expect(saved.json()).toEqual({ ok: true, retentionDays: 14 });
    expect((await app.inject({ method: 'GET', url: '/settings/artifacts' })).json()).toEqual({ retentionDays: 14 });

    const content = '{"translated":true}';
    const filePath = writeOut('报告 (最终).json', content);
    const before = Date.now();
    const created = await app.inject({
      method: 'POST', url: '/artifacts',
      payload: {
        sourceFileName: '报告来源.json', fileName: '报告 (最终).json', filePath,
        lang: 'en', taskId: 'task-unicode', taskName: '报告任务', targetLang: 'en', kind: 'final', sizeBytes: 999999,
      },
    });
    expect(created.statusCode).toBe(200);
    const body = created.json();
    expect(body).toMatchObject({ ok: true, fileName: '报告 (最终).json', sizeBytes: Buffer.byteLength(content) });
    expect(body.id).toMatch(/^artifact-\d+-[0-9a-f]{8}$/);
    expect(body.expiresAt).toBeGreaterThanOrEqual(before + 14 * DAY);
    expect(body.expiresAt).toBeLessThanOrEqual(Date.now() + 14 * DAY);

    const detail = await app.inject({ method: 'GET', url: `/artifacts/${body.id}` });
    expect(detail.statusCode).toBe(200);
    expect(detail.json()).toMatchObject({
      id: body.id, taskId: 'task-unicode', taskName: '报告任务', fileName: '报告 (最终).json',
      sourceFileName: '报告来源.json', kind: 'final', sizeBytes: Buffer.byteLength(content),
      targetLang: 'en', expiresAt: body.expiresAt, available: true,
    });
    const listed = await app.inject({ method: 'GET', url: `/artifacts?q=${encodeURIComponent(body.id)}` });
    expect(listed.statusCode).toBe(200);
    expect(listed.json()).toMatchObject({ total: 1, page: 1, retentionDays: 14 });
    expect(listed.json().items).toHaveLength(1);
    expect(listed.json().items[0]).toMatchObject({ id: body.id, sourceFileName: '报告来源.json', available: true });

    const download = await app.inject({ method: 'GET', url: `/artifacts/${body.id}/download` });
    expect(download.statusCode).toBe(200);
    expect(download.headers['content-type']).toContain('application/json');
    expect(download.headers['content-disposition']).toContain("filename*=UTF-8''%E6%8A%A5%E5%91%8A%20%28%E6%9C%80%E7%BB%88%29.json");
    expect(download.headers['cache-control']).toBe('private, no-store');
    expect(download.body).toBe(content);
  });

  it('rejects generated ids and incomplete artifact create requests', async () => {
    const filePath = writeOut('source.txt', 'hello');
    const cases: Array<[Record<string, unknown>, number, string]> = [
      [{ id: 'mine', sourceFileName: 'source.txt-zh.txt', fileName: 'source.txt-zh.txt', filePath }, 400, 'id is generated by the server'],
      [{ sourceFileName: '', fileName: 'source.txt-zh.txt', filePath }, 400, 'sourceFileName is required'],
      [{ sourceFileName: 'source.txt', fileName: { value: 'new.txt' }, filePath }, 400, 'Bad Request'],
      [{ sourceFileName: 'source.txt', fileName: 'new.txt', filePath: join(tmpRoot, 'not-here.txt') }, 400, 'artifact file not found'],
      [{ sourceFileName: 'source.txt', fileName: 'new.txt', filePath, targetLang: '' }, 400, 'invalid targetLang'],
      [{ sourceFileName: 'source.txt', fileName: 'new.txt', filePath, kind: 'temp' }, 400, 'kind must be final'],
    ];
    for (const [payload, status, error] of cases) {
      const res = await app.inject({ method: 'POST', url: '/artifacts', payload });
      expect(res.statusCode, JSON.stringify(payload)).toBe(status);
      expect(res.json(), JSON.stringify(payload)).toMatchObject({ error });
    }
  });

  it('filters, searches, paginates and validates artifact list query parameters', async () => {
    const now = Date.now();
    seed('art-a', 'Alpha Report.json', '{"x":1}', { taskId: 'task-alpha', taskName: 'Alpha 任务', sourceFileName: 'report-source.json', targetLang: 'en', createdAt: now - 4000 });
    seed('art-b', 'notes.txt', 'hello', { taskId: 'task-beta', taskName: 'Beta Notes', sourceFileName: '原始说明.txt', targetLang: 'zh', createdAt: now - 3000 });
    seed('art-c', 'bundle.zip', 'zip-bytes', { taskId: 'task-gamma', targetLang: 'ja', createdAt: now - 2000 });
    seed('art-d', 'blob.bin', 'raw', { taskId: 'task-delta', targetLang: 'fr', createdAt: now - 1000 });

    const all = (await app.inject({ method: 'GET', url: '/artifacts' })).json();
    expect(all).toMatchObject({ total: 4, limit: 20, offset: 0, page: 1, hasMore: false, retentionDays: 7 });
    expect(all.items.map((item: { id: string }) => item.id)).toEqual(['art-d', 'art-c', 'art-b', 'art-a']);
    expect(all.items[3]).toMatchObject({ fileName: 'Alpha Report.json', sourceFileName: 'report-source.json', targetLang: 'en', available: true });

    for (const [query, expected] of [
      ['q=ALPHA', ['art-a']],
      ['q=' + encodeURIComponent('原始说明'), ['art-b']],
      ['q=art-c', ['art-c']],
      ['format=json', ['art-a']],
      ['format=txt', ['art-b']],
      ['format=zip', ['art-c']],
      ['format=other', ['art-d']],
      ['format=all', ['art-d', 'art-c', 'art-b', 'art-a']],
      ['lang=ZH', ['art-b']],
      ['taskId=task-beta', ['art-b']],
      ['q=beta&format=txt&lang=zh', ['art-b']],
    ] as const) {
      const res = await app.inject({ method: 'GET', url: `/artifacts?${query}` });
      expect(res.statusCode, query).toBe(200);
      expect(res.json().items.map((item: { id: string }) => item.id), query).toEqual(expected);
      expect(res.json().total, query).toBe(expected.length);
    }

    const byOffset = (await app.inject({ method: 'GET', url: '/artifacts?limit=2&offset=1' })).json();
    expect(byOffset).toMatchObject({ total: 4, limit: 2, offset: 1, page: 1, hasMore: true });
    expect(byOffset.items.map((item: { id: string }) => item.id)).toEqual(['art-c', 'art-b']);
    const byPage = (await app.inject({ method: 'GET', url: '/artifacts?page=2&pageSize=2' })).json();
    expect(byPage).toMatchObject({ total: 4, limit: 2, offset: 2, page: 2, hasMore: false });
    expect(byPage.items.map((item: { id: string }) => item.id)).toEqual(['art-b', 'art-a']);
    const pastEnd = (await app.inject({ method: 'GET', url: '/artifacts?page=99&pageSize=2' })).json();
    expect(pastEnd).toMatchObject({ total: 4, limit: 2, offset: 196, page: 99, hasMore: false });
    expect(pastEnd.items).toEqual([]);

    for (const query of ['limit=0', 'limit=101', 'limit=-1', 'limit=abc', 'page=0', 'page=100000001', 'offset=-1', 'offset=abc', 'format=jso', 'taskId=a&taskId=b', 'q=a&q=b']) {
      const res = await app.inject({ method: 'GET', url: `/artifacts?${query}` });
      expect(res.statusCode, query).toBe(400);
      expect(typeof res.json().error, query).toBe('string');
    }
  });

  it('uses dynamic expiry for list, detail, download and retention changes', async () => {
    const now = Date.now();
    const oldId = 'art-old';
    seed(oldId, 'old.txt', 'old', { createdAt: now - 8 * DAY, expiresAt: now + 30 * DAY });
    seed('art-recent', 'recent.txt', 'recent', { createdAt: now - 6 * DAY, expiresAt: now + 30 * DAY });

    const listed = (await app.inject({ method: 'GET', url: '/artifacts' })).json();
    expect(listed.items.map((item: { id: string }) => item.id)).toEqual(['art-recent']);
    expect(listed.items[0].expiresAt).toBe(now - 6 * DAY + 7 * DAY);
    expect((await app.inject({ method: 'GET', url: `/artifacts/${oldId}` })).statusCode).toBe(410);
    expect((await app.inject({ method: 'GET', url: `/artifacts/${oldId}/download` })).statusCode).toBe(404);

    await app.inject({ method: 'POST', url: '/settings/artifacts', payload: { retentionDays: 10 } });
    const expanded = (await app.inject({ method: 'GET', url: '/artifacts' })).json();
    expect(expanded.items.map((item: { id: string }) => item.id)).toEqual(['art-recent', oldId]);
    expect(expanded.items[1].expiresAt).toBe(now - 8 * DAY + 10 * DAY);
    expect((await app.inject({ method: 'GET', url: `/artifacts/${oldId}/download` })).statusCode).toBe(200);

    await app.inject({ method: 'POST', url: '/settings/artifacts', payload: { retentionDays: 1 } });
    expect((await app.inject({ method: 'GET', url: '/artifacts' })).json().items).toEqual([]);
    expect((await app.inject({ method: 'GET', url: `/artifacts/${oldId}` })).statusCode).toBe(410);
  });

  it('reports missing files and keeps shared files until the last reference is deleted', async () => {
    seed('art-missing', 'gone.txt', 'gone');
    rmSync(join(outDir, 'gone.txt'));
    const missing = (await app.inject({ method: 'GET', url: '/artifacts' })).json().items[0];
    expect(missing).toMatchObject({ id: 'art-missing', available: false });
    expect((await app.inject({ method: 'GET', url: '/artifacts/art-missing' })).statusCode).toBe(404);
    expect((await app.inject({ method: 'GET', url: '/artifacts/art-missing/download' })).statusCode).toBe(404);
    const removeMissing = await app.inject({ method: 'DELETE', url: '/artifacts/art-missing' });
    expect(removeMissing.statusCode).toBe(200);
    expect(removeMissing.json()).toEqual({ ok: true, id: 'art-missing' });
    expect((await app.inject({ method: 'DELETE', url: '/artifacts/art-missing' })).statusCode).toBe(404);

    const shared = writeOut('shared.txt', 'same file');
    seed('art-share-1', 'shared.txt', 'same file', { filePath: shared });
    seed('art-share-2', 'shared.txt', 'same file', { filePath: shared });
    expect((await app.inject({ method: 'DELETE', url: '/artifacts/art-share-1' })).statusCode).toBe(200);
    expect(existsSync(shared)).toBe(true);
    expect((await app.inject({ method: 'GET', url: '/artifacts/art-share-2/download' })).statusCode).toBe(200);
    expect((await app.inject({ method: 'DELETE', url: '/artifacts/art-share-2' })).statusCode).toBe(200);
    expect(existsSync(shared)).toBe(false);
    expect((await app.inject({ method: 'GET', url: '/artifacts' })).json().total).toBe(0);
  });

  it('shares dynamic expiry with cleanup selection, including legacy timestamps and stored expiry', () => {
    const now = Date.now();
    seed('art-deleted', 'deleted.txt', 'x', { deletedAt: now - 10 });
    seed('art-legacy', 'legacy.txt', 'x', { createdAt: now, expiresAt: now - 1000 });
    storage.db.prepare("UPDATE artifacts SET created_at='legacy' WHERE id='art-legacy'").run();
    seed('art-active', 'active.txt', 'x', { createdAt: now - DAY });
    const expired = listExpiredOrDeletedArtifacts(storage.db, now, 7).map((row) => row.id).sort();
    expect(expired).toEqual(['art-deleted', 'art-legacy']);
    expect(listActiveArtifacts(storage.db, now, 7).map((row) => row.id)).toEqual(['art-active']);
    for (const id of expired) deleteArtifactById(storage.db, id);
    expect((storage.db.prepare('SELECT COUNT(*) AS c FROM artifacts').get() as { c: number }).c).toBe(1);
  });
});
