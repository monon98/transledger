import type { Storage } from '../../infrastructure/storage/storage.js';
import { listTaskPushRows } from '../../infrastructure/storage/repositories/tasks.js';
import { listNodePushRows } from '../../infrastructure/storage/repositories/nodes.js';
import { logSwallowed } from '../../infrastructure/logging/logger.js';

/**
 * 每 3 秒推送任务与节点状态快照。
 * 运行日志不再随广播下发：日志页按自己的刷新周期和筛选参数走 GET /logs，避免无人查看时反复读日志文件。
 */
export function startWsPush(storage: Storage, broadcast: (msg: unknown) => void): ReturnType<typeof setInterval> {
  return setInterval(() => {
    void (async () => {
      try {
        const tasks = listTaskPushRows(storage.db);
        const nodes = listNodePushRows(storage.db);
        broadcast({ type: 'progress', tasks, nodes, ts: Date.now() });
      } catch (e) { logSwallowed('ws-push.ts', e); }
    })();
  }, 3000);
}
