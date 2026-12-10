/**
 * 运行时（Daemon）：Fastify HTTP/WebSocket 服务引导，路由委托给 routes 模块。
 */

import Fastify from 'fastify';
import websocket from '@fastify/websocket';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomBytes } from 'node:crypto';
import { createStorage } from '../../infrastructure/storage/storage.js';
import { registerRoutes } from './routes.js';
import { logger } from '../../infrastructure/logging/logger.js';
import { env } from '../../infrastructure/config/env.js';

/**
 * 构建并返回 Fastify 服务实例。
 * @param dbPath SQLite 数据库路径。
 * @returns Fastify 实例。
 */
export async function buildServer(dbPath: string) {
  mkdirSync(dirname(dbPath), { recursive: true });
  const app = Fastify({ logger: false, bodyLimit: 100 * 1024 * 1024, trustProxy: env.TRUST_PROXY });
  await app.register(websocket);
  const storage = createStorage(dbPath);
  const log = (msg: string) => { try { logger.info({ scope: 'daemon' }, msg); } catch {} };
  log('daemon starting');

  // 安全：内存令牌带过期时间（默认 24h），定期清理；登录限流防暴力破解。
  const TOKEN_TTL_MS = 24 * 60 * 60 * 1000;
  const tokens = new Map<string, number>(); // token -> expiry
  const loginAttempts = new Map<string, { count: number; resetAt: number; blockedUntil: number }>();
  const authEnabled = env.AUTH_ENABLED;
  const adminUser = env.ADMIN_USER;
  const adminPass = env.ADMIN_PASS;
  if (authEnabled && adminUser === 'admin' && adminPass === 'admin') {
    logger.warn('AUTH_ENABLED with default admin credentials; set ADMIN_USER/ADMIN_PASS in production');
  }

  const clientIp = (req: import('fastify').FastifyRequest): string => {
    // 仅在显式信任代理时才读取 X-Forwarded-For，避免客户端伪造来源 IP 绕过登录限流。
    if (env.TRUST_PROXY) {
      const xf = req.headers['x-forwarded-for'];
      if (typeof xf === 'string' && xf) return (xf.split(',')[0] ?? '').trim() || 'unknown';
    }
    return req.ip || req.socket?.remoteAddress || 'unknown';

  };
  app.post('/auth/login', { schema: { body: { type: 'object', properties: { username: { type: 'string' }, password: { type: 'string' } }, additionalProperties: true } } }, async (req, reply) => {
    const ip = clientIp(req);
    const now = Date.now();
    const st = loginAttempts.get(ip) ?? { count: 0, resetAt: now + 15 * 60 * 1000, blockedUntil: 0 };
    if (now > st.resetAt) { st.count = 0; st.resetAt = now + 15 * 60 * 1000; }
    if (st.blockedUntil > now) { reply.code(429).send({ error: 'too many attempts' }); return; }
    const body = (req.body ?? null) as { username?: unknown; password?: unknown } | null;
    if (body?.username === adminUser && body?.password === adminPass) {
      st.count = 0;
      loginAttempts.set(ip, st);
      const t = randomBytes(32).toString('hex');
      tokens.set(t, now + TOKEN_TTL_MS);
      return { token: t, expiresAt: now + TOKEN_TTL_MS };
    }
    st.count += 1;
    if (st.count >= 10) st.blockedUntil = now + 15 * 60 * 1000;
    loginAttempts.set(ip, st);
    reply.code(401).send({ error: 'invalid credentials' });
  });

  // 定期清理过期令牌与限流记录
  const tokenCleanup = setInterval(() => {
    const now = Date.now();
    for (const [t, exp] of tokens) if (exp <= now) tokens.delete(t);
    for (const [ip, st] of loginAttempts) if (st.resetAt <= now && st.blockedUntil <= now) loginAttempts.delete(ip);
  }, 60 * 1000);

  app.addHook('preHandler', async (req, reply) => {
    if (!authEnabled) return;
    if (req.url === '/health' || req.url === '/ui' || req.url === '/app' || req.url.startsWith('/web/') || req.url === '/auth/login') return;
    if (req.url === '/ws') return; // websocket 在 handler 内校验 token
    const auth = req.headers.authorization ?? '';
    const t = auth.replace(/^Bearer\s+/i, '');
    const exp = tokens.get(t);
    if (!exp || exp <= Date.now()) { if (exp) tokens.delete(t); reply.code(401).send({ error: 'unauthorized' }); }
  });

  app.addHook('onResponse', async (req, reply) => {
    logger.debug({ method: req.method, url: req.url, status: reply.statusCode }, 'http');
  });

  // 安全响应头（不依赖外部插件）
  app.addHook('onSend', async (_req, reply) => {
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('X-Frame-Options', 'DENY');
    reply.header('Referrer-Policy', 'no-referrer');
    reply.header('Permissions-Policy', 'geolocation=(), microphone=(), camera=()');
  });

  // 统一错误处理：避免泄露内部堆栈
  app.setErrorHandler(async (err, req, reply) => {
    const status = (err as { statusCode?: number })?.statusCode ?? 500;
    logger.error({ err, method: req.method, url: req.url }, 'request error');
    if (reply.sent) return;
    reply.code(status >= 400 && status < 600 ? status : 500).send({ error: status >= 500 ? 'internal server error' : (err as Error).message });
  });
  app.get('/health', async () => ({ ok: true }));
  const pathMod = await import('node:path');
  const { readFile } = await import('node:fs/promises');
  const serveWeb = async (_req: import('fastify').FastifyRequest, reply: import('fastify').FastifyReply) => {
    for (const p of ['web/index.html', 'dist-web/index.html']) {
      try { const html = await readFile(p, 'utf8'); reply.type('text/html').send(html); return; } catch { /* try next */ }
    }
    reply.code(404).send({ error: 'web app not found' });
  };
  app.get('/ui', serveWeb);
  app.get('/app', serveWeb);
  // 静态资源：/web/* -> web/ 目录
  app.get('/web/*', async (req, reply) => {
    const rel = String((req.params as { '*': string })['*'] || '').replace(/\.\./g, '');
    const webRoot = pathMod.resolve(process.cwd(), 'web');
    const fp = pathMod.resolve(webRoot, rel);
    // 防止路径穿越：解析后的路径必须位于 web 根目录内
    if (fp !== webRoot && !fp.startsWith(webRoot + pathMod.sep)) {
      reply.code(404).send({ error: 'not found' });
      return;
    }
    try {
      const data = await readFile(fp);
      const ext = pathMod.extname(fp).toLowerCase();
      const type = ext === '.css' ? 'text/css' : ext === '.js' ? 'application/javascript' : ext === '.html' ? 'text/html' : ext === '.json' ? 'application/json' : 'application/octet-stream';
      reply.type(type).send(data);
    } catch {
      reply.code(404).send({ error: 'not found' });
    }
  });

  const { broadcast } = registerRoutes(app, storage);

  // 延迟删除清理函数（支持异常断电/退出后的恢复）
  const runCleanup = async () => {
    try {
      const rows = storage.db.prepare('SELECT id FROM tasks WHERE status=? AND delete_after IS NOT NULL AND delete_after <= ?').all('pending_delete', Date.now()) as unknown as { id: string }[];
      for (const r of rows) {
        const id = r.id;
        try { storage.db.prepare('DELETE FROM tasks WHERE id=?').run(id); } catch {}
        try { storage.db.prepare('DELETE FROM queue WHERE task_id=?').run(id); } catch {}
        try { storage.db.prepare('DELETE FROM ledger WHERE task_id=?').run(id); } catch {}
        try { storage.db.prepare('DELETE FROM checkpoint WHERE task_id=?').run(id); } catch {}
        try { storage.db.prepare('DELETE FROM entry_versions WHERE task_id=?').run(id); } catch {}
        // clean task files and exported output
        try {
          const fsMod = await import('node:fs');
          for (const pp of [`data/tasks/${id}.json`, `data/output/${id}.json`]) {
            try { if (fsMod.existsSync(pp)) fsMod.unlinkSync(pp); } catch {}
          }
          const workDir = `data/work/${id}`;
          try { if (fsMod.existsSync(workDir)) fsMod.rmSync(workDir, { recursive: true, force: true }); } catch {}
        } catch {}
        try { broadcast({ type: 'task-deleted', id }); } catch {}
      }
    } catch {}

    // 崩溃恢复：将上次异常退出时遗留的 running 任务标记为 pending（可重新运行）
    try {
      const running = storage.db.prepare("SELECT id FROM tasks WHERE status='running'").all() as unknown as { id: string }[];
      for (const r of running) {
        try { storage.db.prepare("UPDATE tasks SET status='pending', updated_at=? WHERE id=?").run(Date.now(), r.id); } catch {}
        // 队列 claimed 残留一并回滚 pending，否则崩溃时在途批次永远不会被重新认领
        try { storage.db.prepare("UPDATE queue SET status='pending' WHERE task_id=? AND status='claimed'").run(r.id); } catch {}
        log(`crash recovery: task ${r.id} reset from running to pending`);
      }
    } catch {}

    // 孤儿文件清理：删除 data/tasks/ 和 data/output/ 中无对应 DB 记录的文件
    try {
      const fsMod = await import('node:fs');
      const pathMod = await import('node:path');
      for (const dir of ['data/tasks', 'data/output']) {
        if (!fsMod.existsSync(dir)) continue;
        const files = fsMod.readdirSync(dir) as string[];
        for (const f of files) {
          if (!f.endsWith('.json')) continue;
          const id = f.replace(/\.json$/, '');
          const exists = storage.db.prepare('SELECT 1 FROM tasks WHERE id=?').get(id);
          if (!exists) {
            try { fsMod.unlinkSync(pathMod.join(dir, f)); } catch {}
          }
        }
      }
    } catch {}

    // 产物保留期清理：删除过期/已删除登记的产物文件与记录
    try {
      const fsMod = await import('node:fs');
      const pathMod = await import('node:path');
      const now = Date.now();
      const base = pathMod.resolve(process.cwd(), 'data/output');
      const safeArtifactPath = (input: unknown): string | null => {
        if (input == null) return null;
        let s = String(input);
        s = s.replace(/^\.?[\\\/]/, '');
        if (/^data[\\\/]output[\\\/]/i.test(s)) s = s.replace(/^data[\\\/]output[\\\/]/i, '');
        const r = pathMod.isAbsolute(s) ? pathMod.resolve(s) : pathMod.resolve(base, s);
        if (r === base || r.startsWith(base + pathMod.sep)) return r;
        return null;
      };
      const rows = storage.db.prepare('SELECT id, file_path, file_name FROM artifacts WHERE expires_at <= ? OR deleted_at IS NOT NULL').all(now) as unknown as { id: string; file_path?: string | null; file_name?: string | null }[];
      for (const r of rows) {
        const fp = safeArtifactPath(r.file_path ?? r.file_name);
        if (fp) { try { if (fsMod.existsSync(fp)) fsMod.unlinkSync(fp); } catch {} }
        try { storage.db.prepare('DELETE FROM artifacts WHERE id=?').run(r.id); } catch {}
      }
    } catch {}

    // 审计日志保留期清理（默认30天，可配置）
    try {
      const getSetting = (key: string): string | null => {
        try { const r = storage.db.prepare('SELECT value FROM app_settings WHERE key=?').get(key) as { value?: unknown }; if (r?.value != null) return String(r.value); } catch {}
        return null;
      };
      const v = getSetting('logRetentionDays');
      const n = v != null ? Number(v) : 30;
      const days = Number.isFinite(n) && n > 0 ? n : 30;
      const cutoff = Date.now() - days * 86400000;
      try { storage.db.prepare('DELETE FROM audit_log WHERE ts < ?').run(cutoff); } catch {}
    } catch {}

    // 可选日志轮转：超过 10MB 时轮转 daemon.log
    try {
      const fsMod = await import('node:fs');
      const pathMod = await import('node:path');
      const logPath = env.LOG_PATH;
      if (fsMod.existsSync(logPath)) {
        const st = fsMod.statSync(logPath);
        if (st.size > 10 * 1024 * 1024) {
          const rotated = `${logPath}.1`;
          try { if (fsMod.existsSync(rotated)) fsMod.unlinkSync(rotated); } catch {}
          fsMod.renameSync(logPath, rotated);
        }
      }
    } catch {}

  };

  // 启动时立即执行一次清理（恢复异常退出后的状态）
  await runCleanup();
  log('startup cleanup done');

  // 延迟删除清理：定时执行
  const cleanupInterval = setInterval(runCleanup, 300000);

  // WebSocket 实时推送：定时广播任务进度、节点健康与日志尾部
  const pushInterval = setInterval(() => {
    void (async () => {
      try {
        const tasks = storage.db.prepare('SELECT id, profile, status, updated_at FROM tasks').all();
        const nodes = storage.db.prepare('SELECT id, type, enabled FROM nodes').all();
        let logs: string[] = [];
        try {
          const content = await readFile(env.LOG_PATH, 'utf8');
          logs = content.split('\\n').slice(-20);
        } catch {}
        broadcast({ type: 'progress', tasks, nodes, logs, ts: Date.now() });
      } catch {}
    })();
  }, 3000);

  app.addHook('onClose', async () => { clearInterval(pushInterval); clearInterval(cleanupInterval); clearInterval(tokenCleanup); storage.close(); });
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
    // 优雅停机：SIGTERM/SIGINT → 完成当前批次 → checkpoint → 退出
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
