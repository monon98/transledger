/**
 * Presentation (HTTP): Fastify 应用构建（buildServer），路由委托给 routes 模块。
 * 由原本 runtime/daemon/server.ts 的 app-wiring 部分抽出（t12 目录重构）；
 * 进程启动/信号处理仍在 runtime/daemon/server.ts（bootstrap，路径稳定）。
 */

import Fastify from 'fastify';
import websocket from '@fastify/websocket';
import multipart from '@fastify/multipart';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { createStorage } from '../../infrastructure/storage/storage.js';
import { registerRoutes } from './routes.js';
import { logger } from '../../infrastructure/logging/logger.js';
import { env } from '../../config/env.js';
import { registerAuth } from './routes/auth.js';
import { registerStaticWeb } from './static-web.js';
import { runCleanup } from '../../runtime/daemon/cleanup-jobs.js';
import { startWsPush } from './ws-push.js';

const redactUrl = (url: unknown): string => String(url ?? '').replace(/([?&](?:token|ticket)=)[^&\s]*/gi, '$1***');

export async function buildServer(dbPath: string) {
  mkdirSync(dirname(dbPath), { recursive: true });
  // bodyLimit 略高于单 zip 100MB 上限，留 multipart 字段/边框开销余量（文件本体由 multipart fileSize 单独封顶）
  const app = Fastify({ logger: false, bodyLimit: 110 * 1024 * 1024, trustProxy: env.TRUST_PROXY });
  await app.register(websocket);
  await app.register(multipart, { limits: { fileSize: 100 * 1024 * 1024, files: 1 } });
  const storage = createStorage(dbPath);
  const log = (msg: string) => { try { logger.info({ scope: 'daemon' }, msg); } catch {} };
  log('daemon starting');

  registerAuth(app);
  registerStaticWeb(app);

  const { broadcast } = registerRoutes(app, storage);

  await runCleanup(storage, broadcast, log);
  log('startup cleanup done');
  const cleanupInterval = setInterval(() => { void runCleanup(storage, broadcast, log).catch(() => {}); }, 300000);

  const pushInterval = startWsPush(storage, broadcast, env);

  app.addHook('onResponse', async (req, reply) => {
    logger.debug({ method: req.method, url: redactUrl(req.url), status: reply.statusCode }, 'http');
  });
  app.addHook('onSend', async (_req, reply) => {
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('X-Frame-Options', 'DENY');
    reply.header('Referrer-Policy', 'no-referrer');
    reply.header('Permissions-Policy', 'geolocation=(), microphone=(), camera=()');
  });
  app.setErrorHandler(async (err, req, reply) => {
    const status = (err as { statusCode?: number })?.statusCode ?? 500;
    logger.error({ err, method: req.method, url: redactUrl(req.url) }, 'request error');
    if (reply.sent) return;
    reply.code(status >= 400 && status < 600 ? status : 500).send({ error: status >= 500 ? 'internal server error' : (err as Error).message });
  });
  // Liveness: process is up (no dependency checks, never flaps on DB issues).
  app.get('/health', async () => ({ ok: true }));
  // Readiness: SQLite reachable (cheap SELECT 1); 503 when the DB is wedged/closed.
  app.get('/readyz', async (_req, reply) => {
    return storage.ping()
      ? { ok: true, db: 'reachable' }
      : reply.code(503).send({ ok: false, db: 'unreachable' });
  });

  app.addHook('onClose', async () => { clearInterval(pushInterval); clearInterval(cleanupInterval); storage.close(); });
  return app;
}
