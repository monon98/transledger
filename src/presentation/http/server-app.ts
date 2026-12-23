/**
 * Presentation (HTTP): Fastify 应用构建（buildServer），路由委托给 routes 模块。
 * 由原本 runtime/daemon/server.ts 的 app-wiring 部分抽出（t12 目录重构）；
 * 进程启动/信号处理仍在 runtime/daemon/server.ts（bootstrap，路径稳定）。
 */

import Fastify from 'fastify';
import websocket from '@fastify/websocket';
import multipart from '@fastify/multipart';
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createStorage } from '../../infrastructure/storage/storage.js';
import { registerRoutes } from './routes/index.js';
import { logger, getLogLevel, setLogLevel, isLogLevel } from '../../infrastructure/logging/logger.js';
import { env } from '../../config/env.js';
import { getSetting as repoGetSetting } from '../../infrastructure/storage/repositories/settings.js';
import { registerAuth } from './routes/auth.js';
import { registerStaticWeb } from './static-web.js';
import { runCleanup } from '../../runtime/daemon/cleanup-jobs.js';
import { startWsPush } from './ws-push.js';
import { logSwallowed } from '../../infrastructure/logging/logger.js';

const redactUrl = (url: unknown): string => String(url ?? '').replace(/([?&](?:token|ticket)=)[^&\s]*/gi, '$1***');

export async function buildServer(dbPath: string) {
  mkdirSync(dirname(dbPath), { recursive: true });
  // bodyLimit 略高于单 zip 100MB 上限，留 multipart 字段/边框开销余量（文件本体由 multipart fileSize 单独封顶）
  const app = Fastify({ logger: false, bodyLimit: 110 * 1024 * 1024, trustProxy: env.TRUST_PROXY });
  await app.register(websocket);
  await app.register(multipart, { limits: { fileSize: 100 * 1024 * 1024, files: 1 } });
  const storage = createStorage(dbPath);
  // 启动时应用已保存的日志等级（覆盖 env 默认）：开发默认 debug、生产默认 info，页面改过则以保存值为准
  try {
    const savedLevel = repoGetSetting(storage.db, 'logLevel');
    if (savedLevel && isLogLevel(savedLevel)) setLogLevel(savedLevel);
  } catch (e) { logSwallowed('server-app.ts', e); }
  const log = (msg: string) => { try { logger.info({ scope: 'daemon' }, msg); } catch (e) { logSwallowed('server-app.ts', e); } };
  log(`daemon starting (log level ${getLogLevel()})`);

  // 请求旁路日志钩子（须在路由注册前加，保证作用于全部路由）：onRequest 只记起始时刻，
  // onResponse 按升格策略落日志——错误(>=400)、慢请求(>1s)、关键写接口(校验/导入/ledger 写)记 info，
  // 其余维持 debug（默认 info 级别下不落盘）。钩子内全部 fail-open。
  const reqStarts = new WeakMap<object, number>();
  app.addHook('onRequest', async (req) => { try { reqStarts.set(req, Date.now()); } catch (e) { logSwallowed('server-app.ts', e); } });
  app.addHook('onResponse', async (req, reply) => {
    try {
      const startedAt = reqStarts.get(req);
      const durationMs = startedAt != null ? Date.now() - startedAt : undefined;
      const pathOnly = String(req.url ?? '').split('?')[0] ?? '';
      const bodyTaskId = (req.body as { taskId?: unknown } | null)?.taskId;
      const fields: Record<string, unknown> = {
        reqId: req.id, method: req.method, url: redactUrl(req.url), status: reply.statusCode,
        ...(durationMs != null ? { durationMs } : {}),
        ...(bodyTaskId !== undefined && bodyTaskId !== null && String(bodyTaskId) !== '' ? { taskId: String(bodyTaskId) } : {}),
      };
      const watched = pathOnly.startsWith('/ledger/validate-all')
        || (req.method === 'POST' && (pathOnly === '/tasks' || pathOnly.startsWith('/tasks/import')))
        || (req.method === 'POST' && pathOnly.startsWith('/ledger/'));
      if (reply.statusCode >= 400 || watched || (durationMs != null && durationMs > 1000)) logger.info(fields, 'http');
      // 查看日志本身不记常规行：其 url 含搜索词/q 参数，记下来会回写污染日志（按词搜索时自引用）
      else if (pathOnly !== '/logs') logger.debug(fields, 'http');
    } catch (e) { logSwallowed('server-app.ts', e); }
  });
  app.addHook('onSend', async (_req, reply) => {
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('X-Frame-Options', 'DENY');
    reply.header('Referrer-Policy', 'no-referrer');
    reply.header('Permissions-Policy', 'geolocation=(), microphone=(), camera=()');
  });

  if (env.API_DOCS_ENABLED) {
    const { registerSwagger } = await import('./swagger.js');
    await registerSwagger(app);
  }
  // 文档插件须在业务/认证/静态路由之前注册，onRoute 才能捕获全部路由。
  registerAuth(app);
  registerStaticWeb(app);

  const { broadcast } = registerRoutes(app, storage);

  await runCleanup(storage, broadcast, log);
  log('startup cleanup done');
  const cleanupInterval = setInterval(() => { void runCleanup(storage, broadcast, log).catch(() => {}); }, 300000);

  const pushInterval = startWsPush(storage, broadcast);

  // 守护级资源监控与停滞留证：翻译运行期监控只在运行中存在，导入后/空闲期的事件循环停滞无人采样。
  // 单 tick 漂移超停滞阈值判 episode，写 process.report（JS 栈/堆/句柄）到日志同级 reports/ 目录，每 episode 一次。
  try {
    const { ResourcePressureMonitor } = await import('../../application/translation/resource-pressure.js');
    const reportDir = join(dirname(env.LOG_PATH), 'reports');
    const watchdog = new ResourcePressureMonitor({
      limitMb: env.TRANSLATE_MEM_LIMIT_MB,
      pressurePct: env.TRANSLATE_MEM_PRESSURE_PCT,
      releasePct: env.TRANSLATE_MEM_RELEASE_PCT,
      holdPct: env.TRANSLATE_MEM_HOLD_PCT,
      loopMediumMs: env.TRANSLATE_LOOP_MEDIUM_MS,
      loopHighMs: env.TRANSLATE_LOOP_HIGH_MS,
      onStall: (snap, driftMs) => {
        let reportPath = '';
        try {
          mkdirSync(reportDir, { recursive: true });
          reportPath = join(reportDir, `stall-${Date.now()}.json`);
          if (process.report?.writeReport) process.report.writeReport(reportPath);
          else reportPath = '';
        } catch { reportPath = ''; }
        try { logger.warn({ scope: 'daemon', driftMs, ...snap, ...(reportPath ? { reportPath } : {}) }, 'event loop stall detected, diagnostic report written'); } catch (e) { logSwallowed('server-app.ts', e); }
      },
    });
    watchdog.start();
    log('stall watchdog started');
  } catch { /* 看门狗启动失败不阻断服务 */ }

  app.setErrorHandler(async (err, req, reply) => {
    const status = (err as { statusCode?: number })?.statusCode ?? 500;
    logger.error({ err, method: req.method, url: redactUrl(req.url) }, 'request error');
    if (reply.sent) return;
    reply.code(status >= 400 && status < 600 ? status : 500).send({ error: status >= 500 ? 'internal server error' : (err as Error).message });
  });
  // Liveness: process is up (no dependency checks, never flaps on DB issues).
  app.get('/health', { schema: { tags: ['认证与系统'], summary: '存活探针', description: '仅表示进程存活，不检查数据库等依赖。' } }, async () => ({ ok: true }));
  // Readiness: SQLite reachable (cheap SELECT 1); 503 when the DB is wedged/closed.
  app.get('/readyz', { schema: { tags: ['认证与系统'], summary: '就绪探针', description: '检查 SQLite 是否可达；不可达返回 503 {ok:false,db:\'unreachable\'}。' } }, async (_req, reply) => {
    return storage.ping()
      ? { ok: true, db: 'reachable' }
      : reply.code(503).send({ ok: false, db: 'unreachable' });
  });

  app.addHook('onClose', async () => { clearInterval(pushInterval); clearInterval(cleanupInterval); storage.close(); });
  return app;
}
