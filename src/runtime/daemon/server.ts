/**
 * 运行时（Daemon bootstrap）：进程入口，仅负责启动 buildServer 并处理信号；
 * Fastify 应用构建已抽到 src/presentation/http/server-app.ts（t12 目录重构）。
 * 本文件路径保持不变，dist/runtime/daemon/server.js 入口契约不变。
 */

import { logger } from '../../infrastructure/logging/logger.js';
import { env } from '../../config/env.js';
import { buildServer } from '../../presentation/http/server-app.js';

export { buildServer } from '../../presentation/http/server-app.js';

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
