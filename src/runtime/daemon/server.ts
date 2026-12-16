/**
 * 运行时（Daemon bootstrap）：进程入口，仅负责启动 buildServer 并处理信号；
 * Fastify 应用构建已抽到 src/presentation/http/server-app.ts（t12 目录重构）。
 * 本文件路径保持不变，dist/runtime/daemon/server.js 入口契约不变。
 */

import { logger } from '../../infrastructure/logging/logger.js';
import { env } from '../../config/env.js';
import { buildServer } from '../../presentation/http/server-app.js';
import { logSwallowed } from '../../infrastructure/logging/logger.js';

export { buildServer } from '../../presentation/http/server-app.js';

// 入口判定须兼容 PM2：PM2 子进程的 argv[1] 是其 ProcessContainer 脚本而非本文件，
// 按 basename 比较会误判为非主模块而静默退出（PM2 随后无限重启）。PM2 子进程带 pm_id 环境变量，
// 故额外认 pm_id；vitest 等导入场景 argv[1] 指向测试运行器且无 pm_id，仍正确判为非入口。
const argvBase = process.argv[1]?.replace(/\\/g, '/').split('/').pop() ?? '';
const isMain = (argvBase !== '' && import.meta.url.endsWith(argvBase)) || process.env.pm_id !== undefined;
if (isMain) {
  const port = env.PORT;
  // 堆上限只能由启动参数设置（运行时修改无效）：打印与内存限额对齐的推荐值；pnpm dev 需带 NODE_OPTIONS 启动，pm2 走 ecosystem 静态配置。
  try { logger.info({ memLimitMb: env.TRANSLATE_MEM_LIMIT_MB, recommendedMaxOldSpaceMb: Math.floor(env.TRANSLATE_MEM_LIMIT_MB * 0.75) }, 'heap guidance: start with --max-old-space-size=<recommendedMaxOldSpaceMb> (NODE_OPTIONS) to align old-space with mem limit'); } catch (e) { logSwallowed('server.ts', e); }
  buildServer(env.DB_PATH).then(app => {
    app.listen({ port, host: '0.0.0.0' }).then(() => {
      logger.info({ port }, `daemon listening on ${port}; UI at http://localhost:${port}/ui`);
      try { logger.info({ scope: 'daemon' }, `daemon listening on ${port}`); } catch (e) { logSwallowed('server.ts', e); }
    });
    let shuttingDown = false;
    const shutdown = async (signal: string) => {
      if (shuttingDown) return;
      shuttingDown = true;
      logger.info({ signal }, `received ${signal}, shutting down gracefully...`);
      const forceExit = setTimeout(() => process.exit(1), 10000);
      forceExit.unref();
      try { await app.close(); } catch (e) { logSwallowed('server.ts', e); }
      clearTimeout(forceExit);
      process.exit(0);
    };
    process.on('SIGTERM', () => { void shutdown('SIGTERM'); });
    process.on('SIGINT', () => { void shutdown('SIGINT'); });
    process.on('unhandledRejection', (reason) => { logger.error({ reason }, 'unhandledRejection'); });
    process.on('uncaughtException', (err) => { logger.error({ err }, 'uncaughtException'); process.exit(1); });
  });
}
