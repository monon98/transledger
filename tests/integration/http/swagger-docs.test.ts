import { describe, it, expect } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildServer } from '../../../src/runtime/daemon/server.js';
import { env } from '../../../src/config/env.js';

const SWAGGER_ENV_KEYS = ['NODE_ENV', 'API_DOCS_ENABLED', 'AUTH_ENABLED'] as const;

type SwaggerEnvKey = (typeof SWAGGER_ENV_KEYS)[number];

function snapshotEnv(): Record<SwaggerEnvKey, string | undefined> {
  return Object.fromEntries(SWAGGER_ENV_KEYS.map((key) => [key, process.env[key]])) as Record<SwaggerEnvKey, string | undefined>;
}

function restoreEnv(saved: Record<SwaggerEnvKey, string | undefined>): void {
  for (const key of SWAGGER_ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
}

async function startApp(overrides: Partial<Record<SwaggerEnvKey, string | undefined>>): Promise<{
  app: Awaited<ReturnType<typeof buildServer>>;
  stop: () => Promise<void>;
}> {
  const saved = snapshotEnv();
  for (const key of SWAGGER_ENV_KEYS) {
    if (Object.prototype.hasOwnProperty.call(overrides, key)) {
      const value = overrides[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
  const dir = mkdtempSync(join(tmpdir(), 'ts-swagger-'));
  let app: Awaited<ReturnType<typeof buildServer>> | null = null;
  try {
    app = await buildServer(join(dir, 'test.db'));
    await app.ready();
  } catch (e) {
    if (app) await app.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
    restoreEnv(saved);
    throw e;
  }
  const running = app;
  return {
    app: running,
    stop: async () => {
      try { await running.close(); } finally {
        rmSync(dir, { recursive: true, force: true });
        restoreEnv(saved);
      }
    },
  };
}

function operation(doc: any, method: string, path: string): any {
  return doc.paths?.[path]?.[method.toLowerCase()];
}

function paramNames(op: any, location: 'query' | 'path' | 'header'): string[] {
  return (op?.parameters ?? []).filter((p: any) => p.in === location).map((p: any) => p.name);
}

function walkSchema(schema: any, path: string, missing: string[]): void {
  if (!schema || typeof schema !== 'object') return;
  if (schema.properties && typeof schema.properties === 'object') {
    for (const [key, prop] of Object.entries<any>(schema.properties)) {
      const label = `${path}.${key}`;
      if (!prop || typeof prop.description !== 'string' || !prop.description.trim()) missing.push(label);
      walkSchema(prop, label, missing);
    }
  }
  if (schema.items) walkSchema(schema.items, `${path}[]`, missing);
  for (const key of ['allOf', 'anyOf', 'oneOf']) {
    if (Array.isArray(schema[key])) schema[key].forEach((s: any, i: number) => walkSchema(s, `${path}.${key}[${i}]`, missing));
  }
}

describe('Swagger API docs', () => {
  it('defaults API_DOCS_ENABLED by NODE_ENV and allows explicit override', () => {
    const saved = snapshotEnv();
    try {
      delete process.env.API_DOCS_ENABLED;
      process.env.NODE_ENV = 'development';
      expect(env.API_DOCS_ENABLED).toBe(true);
      process.env.NODE_ENV = 'test';
      expect(env.API_DOCS_ENABLED).toBe(true);
      process.env.NODE_ENV = 'production';
      expect(env.API_DOCS_ENABLED).toBe(false);
      process.env.API_DOCS_ENABLED = 'true';
      expect(env.API_DOCS_ENABLED).toBe(true);
      process.env.NODE_ENV = 'development';
      process.env.API_DOCS_ENABLED = 'false';
      expect(env.API_DOCS_ENABLED).toBe(false);
    } finally {
      restoreEnv(saved);
    }
  });

  it('serves Swagger UI and a complete grouped OpenAPI document when docs are enabled', async () => {
    const { app, stop } = await startApp({ NODE_ENV: 'test', API_DOCS_ENABLED: undefined, AUTH_ENABLED: 'true' });
    try {
      const ui = await app.inject({ method: 'GET', url: '/swagger' });
      expect(ui.statusCode).toBe(200);
      expect(ui.headers['content-type']).toContain('text/html');
      expect(ui.payload).toContain('swagger');

      const json = await app.inject({ method: 'GET', url: '/swagger/json' });
      expect(json.statusCode).toBe(200);
      const doc = JSON.parse(json.payload);
      expect(doc.openapi).toBe('3.0.3');
      expect(doc.info.title).toBe('译账台 API');
      expect(doc.components?.securitySchemes?.bearerAuth).toMatchObject({ type: 'http', scheme: 'bearer' });

      const tagNames = (doc.tags ?? []).map((t: any) => t?.name);
      expect(tagNames).toEqual(expect.arrayContaining(['认证与系统', '任务', '术语库', '账本', '运行维护', '代理池', '翻译节点']));

      // 所有被记录的操作都必须有分组与摘要，避免出现只有路径的裸条目。
      const untagged: string[] = [];
      const unsummarized: string[] = [];
      for (const [path, pathItem] of Object.entries<any>(doc.paths ?? {})) {
        for (const method of ['get', 'post', 'put', 'patch', 'delete']) {
          const op = pathItem?.[method];
          if (!op) continue;
          if (!Array.isArray(op.tags) || op.tags.length === 0) untagged.push(`${method.toUpperCase()} ${path}`);
          if (!op.summary) unsummarized.push(`${method.toUpperCase()} ${path}`);
        }
      }
      expect(untagged).toEqual([]);
      expect(unsummarized).toEqual([]);

      // 基础设施与静态/认证路由现在也进入文档（注册顺序正确）。
      for (const [method, path] of [
        ['GET', '/health'], ['GET', '/readyz'], ['GET', '/'], ['GET', '/ui'], ['GET', '/app'],
        ['GET', '/auth/session'], ['POST', '/auth/login'], ['POST', '/auth/logout'], ['POST', '/auth/ws-ticket'],
        ['GET', '/nodes'], ['POST', '/nodes/{id}'], ['GET', '/audit'], ['GET', '/artifacts'],
        ['GET', '/ledger/validate-all/current'], ['POST', '/ledger/validate-all/{jobId}/cancel'],
        ['POST', '/tasks/import-zip'], ['POST', '/tasks/pause-all'],
        ['GET', '/settings/entry-concurrency'], ['POST', '/settings/target-lang'],
        ['GET', '/settings/code-filter'], ['GET', '/proxy'], ['POST', '/proxy/pick'],
      ] as const) {
        expect(operation(doc, method, path), `${method} ${path}`).toBeTruthy();
      }

      // 原先缺少 schema 的新路由带上了参数或说明。
      expect(paramNames(operation(doc, 'GET', '/audit'), 'query')).toEqual(expect.arrayContaining(['limit', 'offset', 'actor', 'from', 'to', 'q']));
      expect(paramNames(operation(doc, 'GET', '/artifacts'), 'query')).toEqual(expect.arrayContaining(['limit', 'page', 'format', 'q', 'lang', 'taskId']));
      expect(paramNames(operation(doc, 'POST', '/nodes/{id}'), 'path')).toEqual(expect.arrayContaining(['id']));
      expect(paramNames(operation(doc, 'GET', '/ledger/validate-all/{jobId}'), 'path')).toEqual(expect.arrayContaining(['jobId']));
      expect(operation(doc, 'POST', '/tasks/import-zip').description).toContain('multipart/form-data');
      expect(operation(doc, 'POST', '/settings/entry-concurrency').description).toContain('value');
      expect(operation(doc, 'GET', '/proxy').description).toContain('endpoints');

      // 所有已声明参数与请求体字段（含嵌套属性/数组元素）都要有中文含义，路径占位符也必须有对应 path 参数声明。
      const undocumented: string[] = [];
      const missingPathParams: string[] = [];
      for (const [path, pathItem] of Object.entries<any>(doc.paths ?? {})) {
        for (const method of ['get', 'post', 'put', 'patch', 'delete']) {
          const op = pathItem?.[method];
          if (!op) continue;
          const label = `${method.toUpperCase()} ${path}`;
          const declaredPathNames = new Set(paramNames(op, 'path'));
          for (const match of path.matchAll(/\{([^}]+)\}/g)) {
            if (!declaredPathNames.has(match[1])) missingPathParams.push(`${label} {${match[1]}}`);
          }
          for (const p of op.parameters ?? []) {
            if (!p.description || !String(p.description).trim()) undocumented.push(`${label} [${p.in}] ${p.name}`);
          }
          for (const [media, content] of Object.entries<any>(op.requestBody?.content ?? {})) {
            walkSchema(content?.schema, `${label} [body:${media}]`, undocumented);
          }
        }
      }
      expect(undocumented).toEqual([]);
      expect(missingPathParams).toEqual([]);

      // WebSocket 路由由 @fastify/websocket 主动隐藏，不属于 OpenAPI 路径。
      expect(doc.paths?.['/ws']).toBeUndefined();

      // 文档开启时 whitelist 只放行文档本身，业务 API 仍要求 Bearer。
      expect((await app.inject({ method: 'GET', url: '/tasks' })).statusCode).toBe(401);
      expect((await app.inject({ method: 'GET', url: '/swagger/json' })).statusCode).toBe(200);
    } finally {
      await stop();
    }
  });

  it('does not expose /swagger or bypass auth when API_DOCS_ENABLED=false', async () => {
    const { app, stop } = await startApp({ NODE_ENV: 'test', API_DOCS_ENABLED: 'false', AUTH_ENABLED: 'true' });
    try {
      expect((await app.inject({ method: 'GET', url: '/swagger' })).statusCode).toBe(401);
      const login = await app.inject({ method: 'POST', url: '/auth/login', payload: { username: 'admin', password: 'admin' } });
      expect(login.statusCode).toBe(200);
      const token = JSON.parse(login.payload).token;
      const headers = { authorization: `Bearer ${token}` };
      expect((await app.inject({ method: 'GET', url: '/swagger', headers })).statusCode).toBe(404);
      expect((await app.inject({ method: 'GET', url: '/swagger/json', headers })).statusCode).toBe(404);
    } finally {
      await stop();
    }
  });

  it('defaults to disabled docs in production', async () => {
    const { app, stop } = await startApp({ NODE_ENV: 'production', API_DOCS_ENABLED: undefined, AUTH_ENABLED: 'false' });
    try {
      expect((await app.inject({ method: 'GET', url: '/swagger' })).statusCode).toBe(404);
      expect((await app.inject({ method: 'GET', url: '/swagger/json' })).statusCode).toBe(404);
    } finally {
      await stop();
    }
  });
});
