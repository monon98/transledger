import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import AdmZip from 'adm-zip';
import { buildServer } from '../../../src/runtime/daemon/server.js';

function multipartBody(buf: Buffer, filename: string, fields: Record<string, string>): { body: Buffer; contentType: string } {
  const boundary = '----target-lang-zip-boundary';
  const parts: Buffer[] = Object.entries(fields).map(([k, v]) => Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`));
  const head = Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: application/zip\r\n\r\n`);
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`);
  return { body: Buffer.concat([...parts, head, buf, tail]), contentType: `multipart/form-data; boundary=${boundary}` };
}

describe('task target language (A1)', () => {
  let app: any;
  let tmpDir: string;
  const createdIds: string[] = [];
  const prevAuthEnabled = process.env.AUTH_ENABLED;

  beforeAll(async () => {
    process.env.AUTH_ENABLED = 'false';
    tmpDir = mkdtempSync(join(tmpdir(), 'ts-target-lang-'));
    app = await buildServer(join(tmpDir, 'test.db'));
    await app.ready();
  });

  afterAll(async () => {
    try { await app.close(); } catch {}
    if (prevAuthEnabled === undefined) delete process.env.AUTH_ENABLED;
    else process.env.AUTH_ENABLED = prevAuthEnabled;
    for (const id of createdIds) {
      try { rmSync(join(process.cwd(), 'data', 'tasks', id), { recursive: true, force: true }); } catch {}
    }
    rmSync(tmpDir, { recursive: true, force: true });
  });

  async function createTask(id: string, payload: Record<string, unknown>) {
    createdIds.push(id);
    return app.inject({ method: 'POST', url: '/tasks', payload: { id, skipTermAnalysis: true, ...payload } });
  }

  async function waitTask(id: string): Promise<any> {
    for (let i = 0; i < 100; i++) {
      const res = await app.inject({ method: 'GET', url: '/tasks' });
      expect(res.statusCode).toBe(200);
      const task = res.json().find((t: { id?: unknown }) => String(t.id) === id);
      if (task && task.status !== 'importing') return task;
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error(`task ${id} did not finish importing`);
  }

  it('rejects an unsupported target language on task creation with a clear error', async () => {
    const id = `lang-bad-${Date.now()}`;
    const res = await createTask(id, { targetLang: 'xx-XX', entries: [{ idx: 0, source: 'Hello world' }] });
    expect(res.statusCode).toBe(400);
    const body = res.json();
    expect(body.error).toBe('unsupported-target-lang');
    expect(body.message).toContain('不支持的目标语言：xx-XX');
    expect(body.message).toContain('zh-CN');
    expect(body.message).toContain('hi');
  });

  it('defaults to zh-CN when omitted and persists an explicit whitelisted language', async () => {
    const defaultId = `lang-default-${Date.now()}`;
    const createdDefault = await createTask(defaultId, { entries: [{ idx: 0, source: 'Hello world' }] });
    expect(createdDefault.statusCode).toBe(200);
    expect((await waitTask(defaultId)).targetLang).toBe('zh-CN');

    const jaId = `lang-ja-${Date.now()}`;
    const createdJa = await createTask(jaId, { targetLang: 'ja', entries: [{ idx: 0, source: 'Hello world', target: 'こんにちは世界' }] });
    expect(createdJa.statusCode).toBe(200);
    expect((await waitTask(jaId)).targetLang).toBe('ja');
  });

  it('inherits the base task language and rejects an explicit mismatch', async () => {
    const baseId = `lang-base-${Date.now()}`;
    await createTask(baseId, { targetLang: 'de', entries: [{ idx: 0, source: 'Hello world', target: 'Hallo Welt' }] });
    expect((await waitTask(baseId)).targetLang).toBe('de');

    const inheritId = `lang-inherit-${Date.now()}`;
    const inherited = await createTask(inheritId, { baseTaskId: baseId, entries: [{ idx: 0, source: 'Hello world', target: 'Hallo Welt' }] });
    expect(inherited.statusCode).toBe(200);
    expect((await waitTask(inheritId)).targetLang).toBe('de');

    const mismatchId = `lang-mismatch-${Date.now()}`;
    const mismatch = await createTask(mismatchId, { baseTaskId: baseId, targetLang: 'fr', entries: [{ idx: 0, source: 'Hello world', target: 'Bonjour le monde' }] });
    expect(mismatch.statusCode).toBe(400);
    expect(mismatch.json().error).toBe('base-task-lang-mismatch');
    expect(mismatch.json().message).toContain('de');
  });

  it('rejects unsupported language at run and locks language changes once translations exist', async () => {
    const id = `lang-locked-${Date.now()}`;
    await createTask(id, { targetLang: 'ja', entries: [{ idx: 0, source: 'Hello world', target: 'こんにちは世界' }] });
    expect((await waitTask(id)).status).toBe('done');

    const bad = await app.inject({ method: 'POST', url: `/tasks/${id}/run`, payload: { targetLang: 'xx-XX' } });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error).toBe('unsupported-target-lang');

    const locked = await app.inject({ method: 'POST', url: `/tasks/${id}/run`, payload: { targetLang: 'en' } });
    expect(locked.statusCode).toBe(200);
    expect(locked.json().ok).toBe(false);
    expect(locked.json().error).toBe('target-lang-locked');
    expect(locked.json().message).toContain('ja');
    expect(locked.json().message).toContain('en');
    expect((await waitTask(id)).targetLang).toBe('ja');
  });

  it('persists a global default used only by new tasks/imports; existing and base tasks keep their language', async () => {
    const existingId = `lang-existing-${Date.now()}`;
    await createTask(existingId, { entries: [{ idx: 0, source: 'Hello world' }] });
    expect((await waitTask(existingId)).targetLang).toBe('zh-CN');

    const initial = await app.inject({ method: 'GET', url: '/settings/target-lang' });
    expect(initial.statusCode).toBe(200);
    expect(initial.json()).toEqual({ targetLang: 'zh-CN' });
    for (const payload of [{ targetLang: 'xx-XX' }, { targetLang: 'fr', extra: 1 }, { targetLang: 12 }, {}, [1]]) {
      const bad = await app.inject({ method: 'POST', url: '/settings/target-lang', payload });
      expect(bad.statusCode).toBe(400);
    }
    const unchanged = await app.inject({ method: 'GET', url: '/settings/target-lang' });
    expect(unchanged.json()).toEqual({ targetLang: 'zh-CN' });

    const saved = await app.inject({ method: 'POST', url: '/settings/target-lang', payload: { targetLang: 'fr' } });
    expect(saved.statusCode).toBe(200);
    expect(saved.json()).toEqual({ ok: true, targetLang: 'fr' });
    const after = await app.inject({ method: 'GET', url: '/settings/target-lang' });
    expect(after.json()).toEqual({ targetLang: 'fr' });

    const list = await app.inject({ method: 'GET', url: '/tasks' });
    expect(list.json().find((t: { id?: string }) => t.id === existingId)?.targetLang).toBe('zh-CN');

    const newId = `lang-global-fr-${Date.now()}`;
    await createTask(newId, { entries: [{ idx: 0, source: 'Hello world' }] });
    expect((await waitTask(newId)).targetLang).toBe('fr');

    const explicitId = `lang-explicit-ja-${Date.now()}`;
    await createTask(explicitId, { targetLang: 'ja', entries: [{ idx: 0, source: 'Hello world', target: 'こんにちは世界' }] });
    expect((await waitTask(explicitId)).targetLang).toBe('ja');

    const baseId = `lang-base-de-${Date.now()}`;
    await createTask(baseId, { targetLang: 'de', entries: [{ idx: 0, source: 'Hello world', target: 'Hallo Welt' }] });
    await waitTask(baseId);
    const inheritId = `lang-inherit-${Date.now()}`;
    await createTask(inheritId, { baseTaskId: baseId, entries: [{ idx: 0, source: 'Hello world', target: 'Hallo Welt' }] });
    expect((await waitTask(inheritId)).targetLang).toBe('de');

    const zip = new AdmZip();
    zip.addFile('pack.txt', Buffer.from('Apple|||苹果\nBanana|||\n', 'utf-8'));
    const zipId = `lang-zip-fr-${Date.now()}`;
    createdIds.push(zipId);
    const { body, contentType } = multipartBody(zip.toBuffer(), 'pack.zip', { id: zipId });
    const imported = await app.inject({ method: 'POST', url: '/tasks/import-zip', headers: { 'content-type': contentType }, payload: body });
    expect(imported.statusCode).toBe(200);
    expect(imported.json().id).toBe(zipId);
    expect((await waitTask(zipId)).targetLang).toBe('fr');
  });
});
