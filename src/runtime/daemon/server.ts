/**
 * 运行时（Daemon）：Fastify HTTP/WebSocket 服务引导，路由委托给 routes 模块。
 */

import Fastify from 'fastify';
import websocket from '@fastify/websocket';
import { readFileSync, mkdirSync, appendFileSync } from 'node:fs';
import { createStorage } from '../../infrastructure/storage/storage.js';
import { registerRoutes } from './routes.js';
import { logger } from '../../infrastructure/logging/logger.js';

/**
 * 构建并返回 Fastify 服务实例。
 * @param dbPath SQLite 数据库路径。
 * @returns Fastify 实例。
 */
export async function buildServer(dbPath: string) {
  mkdirSync('data', { recursive: true });
  const logPath = process.env.LOG_PATH ?? 'data/daemon.log';
  const app = Fastify({ logger: false });
  await app.register(websocket);
  const storage = createStorage(dbPath);
  const log = (msg: string) => { try { appendFileSync(logPath, `[${new Date().toISOString()}] ${msg}\n`); } catch {} };
  log('daemon starting');

  const tokens = new Set<string>();
  const authEnabled = process.env.AUTH_ENABLED === 'true';
  app.post('/auth/login', async (req) => {
    const body = req.body as any;
    if (body?.username === (process.env.ADMIN_USER ?? 'admin') && body?.password === (process.env.ADMIN_PASS ?? 'admin')) {
      const t = Math.random().toString(36).slice(2) + Date.now().toString(36);
      tokens.add(t);
      return { token: t };
    }
    return { error: 'invalid credentials' };
  });
  app.addHook('preHandler', async (req, reply) => {
    if (!authEnabled) return;
    if (req.url === '/health' || req.url === '/ui' || req.url === '/app' || req.url === '/auth/login' || req.url === '/ws') return;
    const auth = req.headers.authorization ?? '';
    const t = auth.replace(/^Bearer\\s+/i, '');
    if (!tokens.has(t)) { reply.code(401).send({ error: 'unauthorized' }); }
  });

  app.addHook('onResponse', async (req, reply) => {
    logger.debug({ method: req.method, url: req.url, status: reply.statusCode }, 'http');
  });
  app.get('/health', async () => ({ ok: true }));
  const pathMod = await import('node:path');
  const fs = await import('node:fs');
  const serveWeb = async (_req: any, reply: any) => {
    for (const p of ['web/index.html', 'dist-web/index.html']) {
      try { const html = fs.readFileSync(p, 'utf8'); reply.type('text/html').send(html); return; } catch { /* try next */ }
    }
    reply.code(404).send({ error: 'web app not found' });
  };
  app.get('/ui', serveWeb);
  app.get('/app', serveWeb);
  // 静态资源：/web/* -> web/ 目录
  app.get('/web/*', async (req: any, reply: any) => {
    const rel = (req.params['*'] || '').replace(/\.\./g, '');
    const fp = pathMod.join(process.cwd(), 'web', rel);
    try {
      const data = fs.readFileSync(fp);
      const ext = pathMod.extname(fp).toLowerCase();
      const type = ext === '.css' ? 'text/css' : ext === '.js' ? 'application/javascript' : ext === '.html' ? 'text/html' : 'application/octet-stream';
      reply.type(type).send(data);
    } catch {
      reply.code(404).send({ error: 'not found' });
    }
  });

  const { broadcast } = registerRoutes(app, storage);

  // 延迟删除清理：删除 delete_after 已到期的任务及其数据
  const cleanupInterval = setInterval(() => {
    try {
      const rows = storage.db.prepare('SELECT id FROM tasks WHERE status=? AND delete_after IS NOT NULL AND delete_after <= ?').all('pending_delete', Date.now()) as any[];
      for (const r of rows) {
        const id = r.id;
        try { storage.db.prepare('DELETE FROM tasks WHERE id=?').run(id); } catch {}
        try { storage.db.prepare('DELETE FROM queue WHERE task_id=?').run(id); } catch {}
        try { storage.db.prepare('DELETE FROM ledger WHERE task_id=?').run(id); } catch {}
        try { storage.db.prepare('DELETE FROM checkpoint WHERE task_id=?').run(id); } catch {}
        try { broadcast({ type: 'task-deleted', id }); } catch {}
      }
    } catch {}
  }, 60000);

  // WebSocket 实时推送：定时广播任务进度、节点健康与日志尾部
  const pushInterval = setInterval(() => {
    try {
      const tasks = storage.db.prepare('SELECT id, profile, status, updated_at FROM tasks').all();
      const nodes = storage.db.prepare('SELECT id, type, enabled FROM nodes').all();
      let logs: string[] = [];
      try {
        const content = readFileSync(process.env.LOG_PATH ?? 'data/daemon.log', 'utf8');
        logs = content.split('\\n').slice(-20);
      } catch {}
      broadcast({ type: 'progress', tasks, nodes, logs, ts: Date.now() });
    } catch {}
  }, 3000);

  app.addHook('onClose', async () => { clearInterval(pushInterval); clearInterval(cleanupInterval); storage.close(); });
  return app;
}

const isMain = process.argv[1] && import.meta.url.endsWith(process.argv[1].replace(/\\/g, '/').split('/').pop()!);
if (isMain) {
  const port = Number(process.env.PORT ?? 3000);
  buildServer(process.env.DB_PATH ?? 'data/translate.sqlite').then(app => {
    app.listen({ port, host: '0.0.0.0' }).then(() => {
      logger.info({ port }, `daemon listening on ${port}; UI at http://localhost:${port}/ui`);
      try { appendFileSync(process.env.LOG_PATH ?? 'data/daemon.log', `[${new Date().toISOString()}] daemon listening on ${port}\n`); } catch {}
    });
    // 优雅停机：SIGTERM/SIGINT → 完成当前批次 → checkpoint → 退出
    const shutdown = async (signal: string) => {
      logger.info({ signal }, `received ${signal}, shutting down gracefully...`);
      try { await app.close(); } catch {}
      process.exit(0);
    };
    process.on('SIGTERM', () => shutdown('SIGTERM'));
    process.on('SIGINT', () => shutdown('SIGINT'));
  });
}
