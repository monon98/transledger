/**
 * 应用层：队列服务，封装任务队列的入队、处理与台账记录。
 */

import type { DatabaseSync } from 'node:sqlite';
import { enqueueMany, claimNext, deleteQueueEntry } from '../../infrastructure/storage/queue.js';
import { appendLedger, resolveEntryState, type EntryState } from '../../infrastructure/storage/ledger.js';
import { isSkippableText } from '../../domain/text/rules.js';
import { isCodeSnippetFilterEnabled } from '../../infrastructure/storage/repositories/settings.js';
import { isUntranslatableShape } from '../../domain/text/special.js';
import { logSwallowed } from '../../infrastructure/logging/logger.js';

/** 队列服务接口。 */
export interface QueueService {
  enqueueAll(taskId: string, entries: { idx: number; sourceHash: string; source?: string | undefined; preferredNode?: string | null; priority?: number; avoidNode?: string | null }[]): void;
  processNext(taskId: string, handler: (idx: number, sourceHash: string, preferredNode?: string | null, avoidNode?: string | null) => Promise<{ ok: boolean; target?: string | undefined; source?: string | undefined; origin?: string | undefined; nodeId?: string | undefined; error?: string | undefined; attempts: number; durationMs: number; isRetranslation: boolean; hasHistoryVersions: boolean; termGateOk: boolean; qaStructureFailed: boolean; qaStructureExhausted: boolean; qaSemanticFailed: boolean; keepOriginalHit: boolean; failureType?: string }>): Promise<boolean>;
}

/**
 * 创建基于 SQLite 的队列服务。
 * @param db SQLite 数据库连接。
 * @returns 队列服务实例。
 */
export function createQueueService(db: DatabaseSync): QueueService {
  return {
    enqueueAll(taskId, entries) {
      // 提供 source 的调用方会过滤规则注册表命中的可跳过文本（纯数字/纯代码/大驼峰指令，
      // no_translation 不入队、不消耗节点，与 POST /tasks 导入分流一致）；未提供 source 的旧调用方行为不变。
      // 代码片段过滤开关关闭时仅放行 code 类规则（numeric/id/command 仍跳过），与导入/审校口径一致。
      const filterCode = isCodeSnippetFilterEnabled(db);
      const filtered = entries.filter((e) => !(e.source !== undefined && isSkippableText(e.source, { filterCode })));
      // 单条 prepared 语句 + 单事务批量入库（旧实现逐条 prepare 并自动提交，大批量时极慢）
      enqueueMany(db, taskId, filtered);
    },
    async processNext(taskId, handler) {
      const c = claimNext(db, taskId);
      if (!c) return false;
      const r = await handler(c.idx, c.sourceHash, c.preferredNode, c.avoidNode);
      
      // 读取当前 state 作为 prior
      let priorState: EntryState | undefined;
      // 这里简化：直接通过 resolveEntryState 计算新状态
      // 需要先读取 prior state
      const stmt = db.prepare('SELECT state FROM ledger WHERE task_id=? AND idx=?');
      const row = stmt.get(taskId, c.idx) as { state?: string } | undefined;
      if (row?.state) priorState = row.state as EntryState;
      
      // 统一结算
      const resolved = resolveEntryState(priorState, {
        ok: r.ok,
        isRetranslation: r.isRetranslation,
        hasHistoryVersions: r.hasHistoryVersions,
        termGateOk: r.termGateOk,
        qaStructureFailed: r.qaStructureFailed,
        qaStructureExhausted: r.qaStructureExhausted,
        qaSemanticFailed: r.qaSemanticFailed,
        keepOriginalHit: r.keepOriginalHit,
        failureType: r.failureType,
        identicalUntranslatable: !!(r.ok && typeof r.target === 'string' && r.source !== undefined && r.target === r.source && isUntranslatableShape(r.source)),
        targetEmpty: !String(r.target ?? '').trim(),
      });
      
      // 确定要保存的 target
      let targetToSave = r.target;
      if (!r.ok) {
        try { const old = db.prepare('SELECT target FROM ledger WHERE task_id=? AND idx=?').get(taskId, c.idx) as { target?: string } | undefined; if (old?.target) targetToSave = String(old.target); } catch (e) { logSwallowed('queue-service.ts', e); }
      }
      
      // 处理特殊状态的 target
      if (resolved.state === 'no_translation') {
        targetToSave = r.source?.trim() ?? '';
      } else if (resolved.state === 'kept_original' || resolved.state === 'retranslated') {
        targetToSave = r.source ?? '';
      } else if (resolved.state === 'failed') {
        // failed 保留旧 target（如有），不导出
      }
      
      // 写入 ledger 前捕获旧译文（保留原文留痕用）
      let priorKeptTarget = '';
      try { const oldRow = db.prepare('SELECT target FROM ledger WHERE task_id=? AND idx=?').get(taskId, c.idx) as { target?: string } | undefined; if (oldRow?.target && String(oldRow.target) !== String(r.source ?? '')) priorKeptTarget = String(oldRow.target); } catch (e) { logSwallowed('queue-service.ts', e); }

      // 写入 ledger
      appendLedger(db, {
        taskId, idx: c.idx, sourceHash: c.sourceHash, source: r.source, target: targetToSave,
        origin: r.origin, nodeId: r.nodeId, attempts: r.attempts,
        error: r.error, durationMs: r.durationMs, state: resolved.state, stateReason: resolved.stateReason,
      });

      // 保留原文版本留痕：不删版本行，仅取消选中；无版本行但有真实旧译文时留痕为未选中版本
      if (resolved.state === 'kept_original') {
        try {
          db.prepare('UPDATE entry_versions SET selected=0 WHERE task_id=? AND idx=?').run(taskId, c.idx);
          const latestVer = db.prepare('SELECT target FROM entry_versions WHERE task_id=? AND idx=? ORDER BY created_at DESC LIMIT 1').get(taskId, c.idx) as { target?: string } | undefined;
          if (!latestVer && priorKeptTarget) {
            db.prepare('INSERT INTO entry_versions (task_id, idx, target, node_id, selected, created_at) VALUES (?,?,?,?,?,?)').run(taskId, c.idx, priorKeptTarget, r.nodeId ? String(r.nodeId) : 'manual', 0, Date.now() - 1000);
          }
        } catch (e) { logSwallowed('queue-service.ts', e); }
      }
      
      // 根据新 state 处理队列行
      if (resolved.state === 'untranslated' || resolved.state === 'needs_retranslate') {
        // 保留队列行（pending/claimed），继续处理
      } else {
        // 终态：删除队列行
        deleteQueueEntry(db, taskId, c.idx);
      }
      
      return true;
    },
  };
}
