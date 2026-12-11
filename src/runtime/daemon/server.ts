/**
 * 运行时（Daemon）：Fastify HTTP/WebSocket 服务引导，路由委托给 routes 模块。
 */

import Fastify from 'fastify';
import websocket from '@fastify/websocket';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { createStorage } from '../../infrastructure/storage/storage.js';
import { registerRoutes } from './routes.js';
import { logger } from '../../infrastructure/logging/logger.js';
import { env } from '../../infrastructure/config/env.js';
import { registerAuth } from './auth.js';
import { registerStaticWeb } from './static-web.js';
import { runCleanup } from './cleanup-jobs.js';
import { startWsPush } from './ws-push.js';

const redactUrl = (url: unknown): string => String(url ?? '').replace(/([?&]token=)[^&\s]*/gi, '$1***');

export async function buildServer(dbPath: string) {
  mkdirSync(dirname(dbPath), { recursive: true });
  const app = Fastify({ logger: false, bodyLimit: 100 * 1024 * 1024, trustProxy: env.TRUST_PROXY });
  await app.register(websocket);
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

  app.addHook('onResponse', async (req: any, reply: any) => {
    logger.debug({ method: req.method, url: redactUrl(req.url), status: reply.statusCode }, 'http');
  });
  app.addHook('onSend', async (_req: any, reply: any) => {
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('X-Frame-Options', 'DENY');
    reply.header('Referrer-Policy', 'no-referrer');
    reply.header('Permissions-Policy', 'geolocation=(), microphone=(), camera=()');
  });
  app.setErrorHandler(async (err: any, req: any, reply: any) => {
    const status = (err as { statusCode?: number })?.statusCode ?? 500;
    logger.error({ err, method: req.method, url: redactUrl(req.url) }, 'request error');
    if (reply.sent) return;
    reply.code(status >= 400 && status < 600 ? status : 500).send({ error: status >= 500 ? 'internal server error' : (err as Error).message });
  });
  app.get('/health', async () => ({ ok: true }));

  app.addHook('onClose', async () => { clearInterval(pushInterval); clearInterval(cleanupInterval); storage.close(); });
  return app;
}

const isMain = process.argv[1] && import.meta.url.endsWith(process.argv[1].replace(/\\/g, '/').split('/').pop()!);
if (isMain) {
  const port = env.PORT;
  buildServer(env.DB_PATH).then(app => {
    app.listen({ port, host: '0.0.0.0' }).then(() => {
      logger.info({ port }, `daemon listening on ${port}; UI at http://localhost:${port}/ui`);
      try { logger.info({ scope: 'daemon' }, `daemon listening on ${port}`); } catch {}
    });
    let shuttingDown = false;
    const shutdown = async (signal: string) => {
      if (shuttingDown) return;
      shuttingDown = true;
      logger.info({ signal }, `received ${signal}, shutting down gracefully...`);
      const forceExit = setTimeout(() => process.exit(1), 10000);
      forceExit.unref();
      try { await app.close(); } catch {}
      clearTimeout(forceExit);
      process.exit(0);
    };
    process.on('SIGTERM', () => { void shutdown('SIGTERM'); });
    process.on('SIGINT', () => { void shutdown('SIGINT'); });
    process.on('unhandledRejection', (reason) => { logger.error({ reason }, 'unhandledRejection'); });
    process.on('uncaughtException', (err) => { logger.error({ err }, 'uncaughtException'); process.exit(1); });
  });
}
