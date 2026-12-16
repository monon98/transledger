import type { Storage } from '../../infrastructure/storage/storage.js';
import type { Env } from '../../config/env.js';
import { listTaskPushRows } from '../../infrastructure/storage/repositories/tasks.js';
import { listNodePushRows } from '../../infrastructure/storage/repositories/nodes.js';
import { logSwallowed } from '../../infrastructure/logging/logger.js';

export function startWsPush(storage: Storage, broadcast: (msg: unknown) => void, env: Env): ReturnType<typeof setInterval> {
  return setInterval(() => {
    void (async () => {
      try {
        const tasks = listTaskPushRows(storage.db);
        const nodes = listNodePushRows(storage.db);
        let logs: string[] = [];
        try {
          const fsMod = await import('node:fs/promises');
          const st = await fsMod.stat(env.LOG_PATH);
          const size = st.size;
          const chunk = Math.min(size, 64 * 1024);
          const buf = Buffer.alloc(chunk);
          const fh = await fsMod.open(env.LOG_PATH, 'r');
          try { await fh.read(buf, 0, chunk, Math.max(0, size - chunk)); } finally { await fh.close(); }
          logs = buf.toString('utf8').split('\n').slice(-20);
        } catch (e) { logSwallowed('ws-push.ts', e); }
        broadcast({ type: 'progress', tasks, nodes, logs, ts: Date.now() });
      } catch (e) { logSwallowed('ws-push.ts', e); }
    })();
  }, 3000);
}
