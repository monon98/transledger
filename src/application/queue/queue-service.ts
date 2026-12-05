import type { DatabaseSync } from 'node:sqlite';
import { enqueue, claimNext, markDone, markFailed } from '../../infrastructure/storage/queue.js';
import { appendLedger } from '../../infrastructure/storage/ledger.js';

export interface QueueService {
  enqueueAll(taskId: string, entries: { idx: number; sourceHash: string }[]): void;
  processNext(taskId: string, handler: (idx: number, sourceHash: string) => Promise<{ ok: boolean; target?: string | undefined; channel?: string | undefined; nodeId?: string | undefined; error?: string | undefined; attempts: number; durationMs: number }>): Promise<boolean>;
}

export function createQueueService(db: DatabaseSync): QueueService {
  return {
    enqueueAll(taskId, entries) {
      for (const e of entries) enqueue(db, taskId, e.idx, e.sourceHash);
    },
    async processNext(taskId, handler) {
      const c = claimNext(db, taskId);
      if (!c) return false;
      const r = await handler(c.idx, c.sourceHash);
      if (r.ok) {
        markDone(db, taskId, c.idx);
      } else {
        markFailed(db, taskId, c.idx, r.nodeId ?? 'unknown');
      }
      appendLedger(db, {
        taskId, idx: c.idx, sourceHash: c.sourceHash, target: r.target,
        channel: r.channel, nodeId: r.nodeId, attempts: r.attempts,
        ok: r.ok, error: r.error, durationMs: r.durationMs,
      });
      return true;
    },
  };
}
