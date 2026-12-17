import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildServer } from '../../../src/runtime/daemon/server.js';
import { createStorage } from '../../../src/infrastructure/storage/storage.js';
import { CheckpointPayloadSchema, saveCheckpoint, loadCheckpoint } from '../../../src/infrastructure/storage/checkpoint.js';

/**
 * t19: CheckpointPayloadSchema 真实校验 + Fastify 路由 body schema 拒绝行为。
 * - schema 拒绝错误类型 payload（Fastify 400），合法 payload 与既有 handler 兼容（api.js 对 !ok 抛错）。
 */
describe('CheckpointPayloadSchema', () => {
  it('accepts real writer payloads', () => {
    expect(CheckpointPayloadSchema.safeParse({ stage: 'importing', done: 3, total: 10 }).success).toBe(true);
    expect(CheckpointPayloadSchema.safeParse({ stage: 'done', done: 10, total: 10, terms: 42, termSkipped: false, reused: 1, imported: 2, noTranslation: 0, pending: 7 }).success).toBe(true);
    expect(CheckpointPayloadSchema.safeParse({ stage: 'done', done: 0, total: 0, terms: 0, termSkipped: true }).success).toBe(true);
    expect(CheckpointPayloadSchema.safeParse({ stage: 'error', done: 1, total: 2, error: 'boom' }).success).toBe(true);
    expect(CheckpointPayloadSchema.safeParse({ stage: 'done', termsError: 'extract failed' }).success).toBe(true);
  });

  it('passes through unknown forward-compatible fields', () => {
    const r = CheckpointPayloadSchema.safeParse({ stage: 'done', futureField: 'x' });
    expect(r.success).toBe(true);
    if (r.success) expect((r.data as Record<string, unknown>).futureField).toBe('x');
  });

  it('rejects wrong-typed fields and non-objects', () => {
    expect(CheckpointPayloadSchema.safeParse({ done: '3' }).success).toBe(false);
    expect(CheckpointPayloadSchema.safeParse({ terms: '42' }).success).toBe(false);
    expect(CheckpointPayloadSchema.safeParse({ termsError: 42 }).success).toBe(false);
    expect(CheckpointPayloadSchema.safeParse({ termSkipped: 'yes' }).success).toBe(false);
    expect(CheckpointPayloadSchema.safeParse({ stage: 5 }).success).toBe(false);
    expect(CheckpointPayloadSchema.safeParse('done').success).toBe(false);
    expect(CheckpointPayloadSchema.safeParse(42).success).toBe(false);
    expect(CheckpointPayloadSchema.safeParse(null).success).toBe(false);
  });

  it('loadCheckpoint round-trips valid payload and nulls invalid payload', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ts-ckpt-'));
    try {
      const storage = createStorage(join(dir, 'test.db'));
      saveCheckpoint(storage.db, 'task-1', { stage: 'imported', data: { stage: 'done', done: 2, total: 2, terms: 5 } });
      const loaded = loadCheckpoint(storage.db, 'task-1');
      expect(loaded?.stage).toBe('imported');
      expect((loaded?.data as { terms?: unknown })?.terms).toBe(5);
      saveCheckpoint(storage.db, 'task-2', { stage: 'imported', data: JSON.parse('{"done":"not-a-number"}') });
      expect(loadCheckpoint(storage.db, 'task-2')?.data).toBeNull();
      storage.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('route body schemas (Fastify validation)', () => {
  let app: any;
  let tmpDir: string;
  let headers: Record<string, string>;

  beforeAll(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), 'ts-schema-'));
    app = await buildServer(join(tmpDir, 'test.db'));
    await app.ready();
    const login = await app.inject({ method: 'POST', url: '/auth/login', payload: { username: 'admin', password: 'admin' } });
    expect(login.statusCode).toBe(200);
    headers = { authorization: `Bearer ${JSON.parse(login.payload).token}` };
  });

  afterAll(async () => {
    await app.close();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('rejects wrong-typed proxy enabled, accepts boolean', async () => {
    const bad = await app.inject({ method: 'POST', url: '/proxy/enabled', headers, payload: { enabled: 'yes' } });
    expect(bad.statusCode).toBe(400);
    const ok = await app.inject({ method: 'POST', url: '/proxy/enabled', headers, payload: { enabled: true } });
    expect(ok.statusCode).toBe(200);
  });

  it('rejects wrong-typed entry-concurrency value, accepts number', async () => {
    const bad = await app.inject({ method: 'POST', url: '/settings/entry-concurrency', headers, payload: { value: 'three' } });
    expect(bad.statusCode).toBe(400);
    const ok = await app.inject({ method: 'POST', url: '/settings/entry-concurrency', headers, payload: { value: 3 } });
    expect(ok.statusCode).toBe(200);
  });

  it('rejects wrong-typed proxy settings number', async () => {
    const bad = await app.inject({ method: 'POST', url: '/proxy/settings', headers, payload: { maxParallel: 'seven' } });
    expect(bad.statusCode).toBe(400);
  });

  it('rejects wrong-typed node enabled flag', async () => {
    const bad = await app.inject({ method: 'POST', url: '/nodes/some-node/enabled', headers, payload: { enabled: 'x' } });
    expect(bad.statusCode).toBe(400);
  });

  // 注：Fastify Ajv 默认 coerceTypes 会把数字强制成字符串，故类型拒绝用例取对象型 payload（不可强制转换）。
  it('rejects non-string targetLang on task run', async () => {
    const bad = await app.inject({ method: 'POST', url: '/tasks/some-task/run', headers, payload: { targetLang: { code: 'zh-CN' } } });
    expect(bad.statusCode).toBe(400);
  });

  it('rejects apply-translation without text or with non-string text', async () => {
    const missing = await app.inject({ method: 'POST', url: '/ledger/t1/0/apply-translation', headers, payload: {} });
    expect(missing.statusCode).toBe(400);
    const badType = await app.inject({ method: 'POST', url: '/ledger/t1/0/apply-translation', headers, payload: { text: { value: 5 } } });
    expect(badType.statusCode).toBe(400);
  });

  it('rejects non-object task entries', async () => {
    const bad = await app.inject({ method: 'POST', url: '/tasks', headers, payload: { entries: ['plain-string'], name: 'schema-probe' } });
    expect(bad.statusCode).toBe(400);
  });

  it('rejects numeric glossary target but accepts string|null target', async () => {
    const bad = await app.inject({ method: 'POST', url: '/glossary/SchemaProbe', headers, payload: { kind: 'keep', target: { value: 123 } } });
    expect(bad.statusCode).toBe(400);
    const ok = await app.inject({ method: 'POST', url: '/glossary/SchemaProbe', headers, payload: { kind: 'keep', target: null } });
    expect(ok.statusCode).toBe(200);
  });

  // t4: GET querystring/params schemas. Query values are strings on the wire, so the
  // only wrong-typed shape reachable is a repeated key (array) for a typed string field.
  it('rejects array-typed querystring values on schema-backed GET routes', async () => {
    for (const url of ['/artifacts?page=1&page=2', '/logs?tail=1&tail=2', '/tasks?status=a&status=b', '/glossary?page=1&page=2', '/ledger?taskId=a&taskId=b']) {
      const res = await app.inject({ method: 'GET', url, headers });
      expect(res.statusCode, url).toBe(400);
    }
  });

  it('accepts well-formed querystrings on schema-backed GET routes', async () => {
    const artifacts = await app.inject({ method: 'GET', url: '/artifacts?taskId=x&page=2&pageSize=5', headers });
    expect(artifacts.statusCode).toBe(200);
    expect(JSON.parse(artifacts.payload).page).toBe(2);
    const glossary = await app.inject({ method: 'GET', url: '/glossary?scope=all&page=1&pageSize=5', headers });
    expect(glossary.statusCode).toBe(200);
    const tasks = await app.inject({ method: 'GET', url: '/tasks?status=done&excludePendingDelete=true', headers });
    expect(tasks.statusCode).toBe(200);
    const ledger = await app.inject({ method: 'GET', url: '/ledger?taskId=missing', headers });
    expect(ledger.statusCode).toBe(200);
    const logs = await app.inject({ method: 'GET', url: '/logs?limit=5&level=info', headers });
    expect(logs.statusCode).toBe(200);
  });

  it('does not schema-reject params routes (handler-level 404 is fine)', async () => {
    const res = await app.inject({ method: 'GET', url: '/tasks/schema-probe/progress', headers });
    expect(res.statusCode).not.toBe(400);
  });

  it('accepts retranslate-affected without body or with taskId in query/body', async () => {
    const noBody = await app.inject({ method: 'POST', url: '/glossary/Probe/retranslate-affected', headers });
    expect(noBody.statusCode).toBe(200);
    expect(JSON.parse(noBody.payload)).toMatchObject({ ok: true, affected: 0 });
    const scoped = await app.inject({ method: 'POST', url: '/glossary/Probe/retranslate-affected?taskId=T', headers });
    expect(scoped.statusCode).toBe(200);
    const body = await app.inject({ method: 'POST', url: '/glossary/Probe/retranslate-affected', headers, payload: { taskId: 'T' } });
    expect(body.statusCode).toBe(200);
    const forced = await app.inject({ method: 'POST', url: '/glossary/Probe/retranslate-affected?includeNoTranslation=1', headers });
    expect(forced.statusCode).toBe(200);
  });

  it('accepts glossary DELETE without body and with optional body taskId', async () => {
    const noBody = await app.inject({ method: 'DELETE', url: '/glossary/SchemaDeleteProbe?taskId=T', headers });
    expect(noBody.statusCode).toBe(200);
    expect(JSON.parse(noBody.payload)).toMatchObject({ ok: true });
    const withBody = await app.inject({ method: 'DELETE', url: '/glossary/SchemaDeleteProbe', headers, payload: { taskId: 'T' } });
    expect(withBody.statusCode).toBe(200);
    expect(JSON.parse(withBody.payload)).toMatchObject({ ok: true });
  });
});
