import { mkdtempSync, rmSync, existsSync, unlinkSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect } from 'vitest';
import { createStorage } from '../../src/infrastructure/storage/storage.js';
import { registerRoutes, type RouteContext } from '../../src/presentation/http/routes/index.js';

/** 测试登录：用默认管理员账号换取 token，并断言 token 形态（64 位 hex）。 */
export async function loginToken(app: any): Promise<string> {
  const res = await app.inject({ method: 'POST', url: '/auth/login', payload: { username: 'admin', password: 'admin' } });
  expect(res.statusCode).toBe(200);
  const body = JSON.parse(res.payload);
  expect(body.token).toBeTruthy();
  expect(body.token).toHaveLength(64);
  return body.token;
}

export function authHeaders(token: string) {
  return { authorization: `Bearer ${token}` };
}

/** fake reply：捕获 status/payload 的最小 Fastify reply 替身（链式 code/send/header）。 */
export function fakeReply() {
  const r: any = {
    status: 200,
    payload: undefined,
    code(c: number) { r.status = c; return r; },
    send(p: any) { r.payload = p; return r; },
    header() { return r; },
  };
  return r;
}

export interface FakeTaskImportHarness {
  tmpDir: string;
  storage: ReturnType<typeof createStorage>;
  ctx: RouteContext;
  handlers: Map<string, any>;
  wsMessages: any[];
  createdFiles: string[];
  callPost: (body: any) => Promise<any>;
  trackFile: (id: string) => void;
  cleanup: () => void;
}

/**
 * fake-app 任务导入夹具：用捕获 handler 的假 app 注册真实路由，
 * 并用伪造 WS 客户端截获 broadcast。原 task-import.test.ts 的 beforeAll 样板抽取于此，
 * 供拆分后的多个集成测试文件共用（每文件独立夹具、独立临时库）。
 */
export function createFakeTaskImportHarness(): FakeTaskImportHarness {
  const tmpDir = mkdtempSync(join(tmpdir(), 'ts-import-'));
  const storage = createStorage(join(tmpDir, 'test.db'));
  const handlers = new Map<string, any>();
  const capture = (method: string) => (path: string, ...args: any[]) => {
    handlers.set(`${method} ${path}`, args[args.length - 1]);
  };
  const fakeApp: any = { get: capture('GET'), post: capture('POST'), delete: capture('DELETE') };
  const ctx = registerRoutes(fakeApp, storage);
  const wsMessages: any[] = [];
  const wsHandler = handlers.get('GET /ws');
  wsHandler({ send: (d: string) => wsMessages.push(JSON.parse(d)), on: () => {} }, {});
  mkdirSync(join(process.cwd(), 'data', 'tasks'), { recursive: true });
  const createdFiles: string[] = [];
  const callPost = async (body: any) => {
    const reply = fakeReply();
    const res = await handlers.get('POST /tasks')({ body }, reply);
    return res === reply ? reply.payload : res;
  };
  const trackFile = (id: string) => { createdFiles.push(join(process.cwd(), 'data', 'tasks', `${id}.json`)); };
  const cleanup = () => {
    for (const f of createdFiles) { try { if (existsSync(f)) unlinkSync(f); } catch {} }
    try { storage.close(); } catch {}
    rmSync(tmpDir, { recursive: true, force: true });
  };
  return { tmpDir, storage, ctx, handlers, wsMessages, createdFiles, callPost, trackFile, cleanup };
}
