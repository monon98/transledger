import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildServer } from '../../../src/runtime/daemon/server.js';
import { authHeaders, loginToken } from '../../helpers/test-app.js';

describe('翻译节点与全局并发写接口', () => {
  let app: Awaited<ReturnType<typeof buildServer>>;
  let headers: Record<string, string>;
  let tmpDir: string;

  const getNodes = async () => {
    const response = await app.inject({ method: 'GET', url: '/nodes', headers });
    expect(response.statusCode).toBe(200);
    return response.json() as Array<Record<string, unknown>>;
  };
  const getNode = async (id: string) => {
    const nodes = await getNodes();
    return nodes.find((node) => node.id === id);
  };
  const postNode = (id: string, payload: unknown, legacy = false) => app.inject({
    method: 'POST',
    url: `/nodes/${encodeURIComponent(id)}` + (legacy ? '/enabled' : ''),
    headers,
    payload: payload as Record<string, unknown>,
  });
  const getConcurrency = async () => {
    const response = await app.inject({ method: 'GET', url: '/settings/entry-concurrency', headers });
    expect(response.statusCode).toBe(200);
    return (response.json() as { value?: unknown }).value;
  };
  const postConcurrency = (payload: unknown) => app.inject({
    method: 'POST',
    url: '/settings/entry-concurrency',
    headers,
    payload: payload as Record<string, unknown>,
  });

  beforeAll(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), 'ts-node-management-'));
    app = await buildServer(join(tmpDir, 'test.db'));
    await app.ready();
    headers = authHeaders(await loginToken(app));
  });

  afterAll(async () => {
    await app.close();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('非法节点更新统一返回 400，且不会部分写入或强转类型', async () => {
    const before = await getNode('google-free');
    expect(before).toMatchObject({ id: 'google-free', enabled: 1, priority: 10 });

    const cases: Array<[unknown, string]> = [
      [{}, 'enabled or priority is required'],
      [[], 'request body must be a JSON object'],
      [{ enabled: 'true' }, 'enabled must be a boolean'],
      [{ enabled: 1 }, 'enabled must be a boolean'],
      [{ enabled: null }, 'enabled must be a boolean'],
      [{ priority: '12' }, 'priority must be a safe integer'],
      [{ priority: 1.5 }, 'priority must be a safe integer'],
      [{ priority: null }, 'priority must be a safe integer'],
      [{ priority: Number.MAX_SAFE_INTEGER + 1 }, 'priority must be a safe integer'],
      [{ enabled: true, extra: 1 }, 'unknown field: extra'],
      // 多字段请求只要有任一字段非法，整个更新都不生效。
      [{ enabled: true, priority: 1.5 }, 'priority must be a safe integer'],
      [{ enabled: 'yes', priority: 99 }, 'enabled must be a boolean'],
    ];
    for (const [payload, error] of cases) {
      const response = await postNode('google-free', payload);
      expect(response.statusCode, JSON.stringify(payload)).toBe(400);
      expect(response.json()).toEqual({ error });
    }
    for (const [payload, error] of cases.slice(2, 4)) {
      const response = await postNode('google-free', payload, true);
      expect(response.statusCode).toBe(400);
      expect(response.json()).toEqual({ error });
    }
    expect(await getNode('google-free')).toEqual(before);
  });

  it('不存在的节点与空 ID 返回 404 稳定错误', async () => {
    const missing = await postNode('does-not-exist', { enabled: false });
    expect(missing.statusCode).toBe(404);
    expect(missing.json()).toEqual({ error: 'node not found' });

    const empty = await app.inject({ method: 'POST', url: '/nodes/%20%20/enabled', headers, payload: { priority: 99 } });
    expect(empty.statusCode).toBe(404);
    expect(empty.json()).toEqual({ error: 'node not found' });
  });

  it('合法更新支持单字段、双字段与同值保存，并返回持久化后的节点', async () => {
    const enabledOff = await postNode('google-free', { enabled: false });
    expect(enabledOff.statusCode).toBe(200);
    expect(enabledOff.json()).toMatchObject({ ok: true, node: { id: 'google-free', enabled: 0, priority: 10, max_chars: 2500, batch: 1, adult: 1 } });

    const both = await postNode('google-free', { priority: 42, enabled: true });
    expect(both.statusCode).toBe(200);
    expect(both.json()).toMatchObject({ ok: true, node: { id: 'google-free', enabled: 1, priority: 42 } });
    expect(await getNode('google-free')).toMatchObject({ enabled: 1, priority: 42 });

    const same = await postNode('google-free', { enabled: true, priority: 42 });
    expect(same.statusCode).toBe(200);
    expect(same.json()).toMatchObject({ ok: true, node: { enabled: 1, priority: 42 } });

    // 旧写入口与主入口共用逻辑：请求中的 priority 不再被忽略。
    const legacy = await postNode('google-free', { enabled: false, priority: -7 }, true);
    expect(legacy.statusCode).toBe(200);
    expect(legacy.json()).toMatchObject({ ok: true, node: { enabled: 0, priority: -7 } });
    expect(await getNode('google-free')).toMatchObject({ enabled: 0, priority: -7 });

    // 恢复种子值，避免影响依赖默认顺序的其他用例。
    const restored = await postNode('google-free', { enabled: true, priority: 10 });
    expect(restored.statusCode).toBe(200);
    expect(await getNode('google-free')).toMatchObject({ enabled: 1, priority: 10 });
  });

  it('GET /nodes 按优先级降序、ID 升序返回', async () => {
    const nodes = await getNodes();
    const sorted = nodes.slice().sort((a, b) => Number(b.priority) - Number(a.priority) || String(a.id).localeCompare(String(b.id)));
    expect(nodes.map((node) => node.id)).toEqual(sorted.map((node) => node.id));
  });

  it('全局并发写接口只接受 1–200 的 JSON 整数', async () => {
    expect(await getConcurrency()).toBe(5);
    const rangeError = 'entryConcurrency must be an integer between 1 and 200';
    const cases: Array<[unknown, string]> = [
      [{}, 'value is required'],
      [[], 'request body must be a JSON object'],
      [{ value: '7' }, rangeError],
      [{ value: true }, rangeError],
      [{ value: null }, rangeError],
      [{ value: 1.5 }, rangeError],
      [{ value: 0 }, rangeError],
      [{ value: -1 }, rangeError],
      [{ value: 201 }, rangeError],
      [{ value: 5, extra: true }, 'unknown field: extra'],
    ];
    for (const [payload, error] of cases) {
      const response = await postConcurrency(payload);
      expect(response.statusCode, JSON.stringify(payload)).toBe(400);
      expect(response.json()).toEqual({ error });
    }
    expect(await getConcurrency()).toBe(5);
  });

  it('全局并发边界值可保存并回读，非法值不会覆盖最近一次有效配置', async () => {
    for (const value of [1, 77, 200]) {
      const saved = await postConcurrency({ value });
      expect(saved.statusCode).toBe(200);
      expect(saved.json()).toEqual({ ok: true, value });
      expect(await getConcurrency()).toBe(value);
    }
    for (const value of [0, 201, 2.5, '77']) {
      const rejected = await postConcurrency({ value });
      expect(rejected.statusCode).toBe(400);
    }
    expect(await getConcurrency()).toBe(200);
    const restored = await postConcurrency({ value: 5 });
    expect(restored.statusCode).toBe(200);
    expect(restored.json()).toEqual({ ok: true, value: 5 });
  });
});
