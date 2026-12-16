/**
 * 守护进程任务运行时状态容器。
 */
import type { WebSocket } from '@fastify/websocket';
import { logSwallowed } from '../../infrastructure/logging/logger.js';

export interface TaskRuntime {
  wsClients: Set<WebSocket>;
  broadcast: (msg: unknown) => void;
  runningTasks: Set<string>;
  taskStopFlags: Map<string, 'paused' | 'cancelled'>;
  runStats: Map<string, { inFlight: number; cap: number; totalSlots: number; byNode: Record<string, number> }>;
  importingTasks: Set<string>;
  importWaiters: Map<string, Array<() => void>>;
  whenImportSettled: (id: string) => Promise<void>;
  settleImport: (id: string) => void;
}

export function createTaskRuntime(): TaskRuntime {
  const wsClients = new Set<WebSocket>();
  const broadcast = (msg: unknown) => {
    const data = JSON.stringify(msg);
    for (const s of wsClients) { try { s.send(data); } catch (e) { logSwallowed('task-runtime.ts', e); } }
  };
  const runningTasks = new Set<string>();
  const taskStopFlags = new Map<string, 'paused' | 'cancelled'>();
  const runStats = new Map<string, { inFlight: number; cap: number; totalSlots: number; byNode: Record<string, number> }>();
  const importingTasks = new Set<string>();
  const importWaiters = new Map<string, Array<() => void>>();
  const whenImportSettled = (id: string): Promise<void> =>
    importingTasks.has(id)
      ? new Promise<void>((resolve) => {
          const arr = importWaiters.get(id) ?? [];
          arr.push(resolve);
          importWaiters.set(id, arr);
        })
      : Promise.resolve();
  const settleImport = (id: string) => {
    importingTasks.delete(id);
    const waiters = importWaiters.get(id) ?? [];
    importWaiters.delete(id);
    for (const r of waiters) { try { r(); } catch (e) { logSwallowed('task-runtime.ts', e); } }
  };
  return { wsClients, broadcast, runningTasks, taskStopFlags, runStats, importingTasks, importWaiters, whenImportSettled, settleImport };
}
