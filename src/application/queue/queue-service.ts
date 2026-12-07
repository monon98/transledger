/**
 * 应用层：队列服务，封装任务队列的入队、处理与台账记录。
 */

import type { DatabaseSync } from 'node:sqlite';
import { enqueue, claimNext, markDone, markFailed } from '../../infrastructure/storage/queue.js';
import { appendLedger } from '../../infrastructure/storage/ledger.js';

/** 队列服务接口。 */
export interface QueueService {
  enqueueAll(taskId: string, entries: { idx: number; sourceHash: string; preferredNode?: string | null; priority?: number; avoidNode?: string | null }[]): void;
  processNext(taskId: string, handler: (idx: number, sourceHash: string, preferredNode?: string | null, avoidNode?: string | null) => Promise<{ ok: boolean; target?: string | undefined; source?: string | undefined; channel?: string | undefined; nodeId?: string | undefined; error?: string | undefined; attempts: number; durationMs: number; retranslate?: boolean }>): Promise<boolean>;
}

/**
 * 创建基于 SQLite 的队列服务。
 * @param db SQLite 数据库连接。
 * @returns 队列服务实例。
 */
export function createQueueService(db: DatabaseSync): QueueService {
  return {
    enqueueAll(taskId, entries) {
      for (const e of entries) enqueue(db, taskId, e.idx, e.sourceHash, e.preferredNode, e.priority, e.avoidNode);
    },
    async processNext(taskId, handler) {
      const c = claimNext(db, taskId);
      if (!c) return false;
      const r = await handler(c.idx, c.sourceHash, c.preferredNode, c.avoidNode);
      if (r.ok) {
        markDone(db, taskId, c.idx);
      } else {
        markFailed(db, taskId, c.idx, r.nodeId ?? 'unknown');
      }
      // 追加台账记录
      appendLedger(db, {
        taskId, idx: c.idx, sourceHash: c.sourceHash, source: r.source, target: r.target,
        channel: r.channel, nodeId: r.nodeId, attempts: r.attempts,
        ok: r.ok, error: r.error, durationMs: r.durationMs, retranslate: r.retranslate,
      });
      return true;
    },
  };
}
