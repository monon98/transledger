/**
 * 应用层：队列服务，封装任务队列的入队、处理与台账记录。
 */

import type { DatabaseSync } from 'node:sqlite';
import { enqueueMany, claimNext, markDone, markFailed } from '../../infrastructure/storage/queue.js';
import { appendLedger } from '../../infrastructure/storage/ledger.js';
import { isNoTranslationText } from '../../domain/text/special.js';

/** 队列服务接口。 */
export interface QueueService {
  enqueueAll(taskId: string, entries: { idx: number; sourceHash: string; source?: string | undefined; preferredNode?: string | null; priority?: number; avoidNode?: string | null }[]): void;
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
      // 提供 source 的调用方会过滤纯数字/编号（no-translation，不入队、不消耗节点，
      // 与 POST /tasks 导入分流一致）；未提供 source 的旧调用方行为不变。
      const filtered = entries.filter((e) => !(e.source !== undefined && isNoTranslationText(e.source)));
      // 单条 prepared 语句 + 单事务批量入库（旧实现逐条 prepare 并自动提交，大批量时极慢）
      enqueueMany(db, taskId, filtered);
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
