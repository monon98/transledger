/**
 * 守护进程路由（账本域·批量）：批量设为需重译、批量保留原文、批量置为翻译完成。
 * 由 ledger-routes.ts 装配入口调用，行为与原内嵌实现保持一致。
 */

import type { FastifyInstance } from 'fastify';
import type { Storage } from '../../../../infrastructure/storage/storage.js';
import { markLedgerRetranslate, markLedgerTranslated, getLedgerSource, getLedgerState } from '../../../../infrastructure/storage/repositories/ledger.js';
import { isManualLedgerEntry } from '../../../../domain/translation/manual-entry.js';
import { keepOriginalWithBackup } from './ledger-backup-helpers.js';

export interface LedgerBatchRouteDeps {
  app: FastifyInstance;
  storage: Storage;
}

export function registerLedgerBatchRoutes({ app, storage }: LedgerBatchRouteDeps): void {
  app.post('/ledger/batch-retranslate', { schema: { tags: ['账本'], summary: '批量标记需重译', body: { type: 'object', required: ['entries'], properties: { entries: { type: 'array', description: '要标记的账本词条数组；每项含 taskId/task_id 与 idx', items: { type: 'object', properties: { taskId: { type: 'string', description: '任务 ID' }, task_id: { type: 'string', description: '兼容字段（当前接口仅读取 taskId）' }, idx: { type: 'number', description: '词条在任务内的序号（从 0 开始的整数）' } } } }, includeManual: { type: 'boolean', description: 'true 时也处理人工译文条目；默认跳过人工条目' } } } } }, async (req) => {
    const body = (req.body ?? null) as { entries?: unknown; includeManual?: unknown } | null;
    const entries = Array.isArray(body?.entries) ? body.entries : [];
    const includeManual = body?.includeManual === true;
    let affected = 0;
    let skippedManual = 0;
    let unchanged = 0;
    let invalid = 0;
    try {
      const db = storage.db;
      for (const e of entries) {
        const taskId = e?.taskId !== undefined ? String(e.taskId) : '';
        const idx = Number(e?.idx);
        if (!taskId || !Number.isFinite(idx)) { invalid++; continue; }
        const row = getLedgerState(db, taskId, idx);
        if (!row) { invalid++; continue; }
        if (!includeManual && isManualLedgerEntry(row)) { skippedManual++; continue; }
        const changed = markLedgerRetranslate(db, taskId, idx);
        affected += changed;
        if (changed === 0) unchanged++;
      }
      return { ok: true, affected, unchanged, skippedManual, invalid, includeManual };
    } catch (e) { return { error: e instanceof Error ? e.message : String(e) }; }
  });

  app.post('/ledger/batch-keep-original', { schema: { tags: ['账本'], summary: '批量人工保留原文', body: { type: 'object', required: ['entries'], properties: { entries: { type: 'array', description: '要保留原文的词条数组；每项含 taskId/task_id 与 idx', items: { type: 'object', properties: { taskId: { type: 'string', description: '任务 ID' }, task_id: { type: 'string', description: 'taskId 的 snake_case 别名' }, idx: { type: 'number', description: '词条在任务内的序号（从 0 开始的整数）' } } } } } } } }, async (req) => {
    const body = (req.body ?? null) as { entries?: unknown } | null;
    const entries = Array.isArray(body?.entries) ? body.entries : [];
    let affected = 0;
    let unchanged = 0;
    let skipped = 0;
    let invalid = 0;
    let backupsSaved = 0;
    try {
      const db = storage.db;
      for (const e of entries) {
        const taskId = e?.taskId !== undefined ? String(e.taskId) : (e?.task_id !== undefined ? String(e.task_id) : '');
        const idx = Number(e?.idx);
        if (!taskId || !Number.isFinite(idx)) { invalid++; continue; }
        const row = getLedgerSource(db, taskId, idx);
        if (!row) { invalid++; continue; }
        const priorRow = getLedgerState(db, taskId, idx);
        const kept = keepOriginalWithBackup(db, taskId, idx, String(row.source ?? ''), priorRow, true);
        if (kept.skipped) skipped++;
        else if (kept.changed) affected++;
        else unchanged++;
        if (kept.backupSaved) backupsSaved++;
      }
      return { ok: true, affected, unchanged, skipped, invalid, backupsSaved };
    } catch (e) { return { error: e instanceof Error ? e.message : String(e) }; }
  });

  app.post('/ledger/batch-translated', { schema: { tags: ['账本'], summary: '批量设为翻译完成', body: { type: 'object', required: ['entries'], properties: { entries: { type: 'array', description: '要确认为翻译完成的词条数组；每项含 taskId/task_id 与 idx', items: { type: 'object', properties: { taskId: { type: 'string', description: '任务 ID' }, task_id: { type: 'string', description: 'taskId 的 snake_case 别名' }, idx: { type: 'number', description: '词条在任务内的序号（从 0 开始的整数）' } } } } } } } }, async (req) => {
    const body = (req.body ?? null) as { entries?: unknown } | null;
    const entries = Array.isArray(body?.entries) ? body.entries : [];
    let affected = 0;
    let unchanged = 0;
    let invalid = 0;
    try {
      const db = storage.db;
      for (const e of entries) {
        const taskId = e?.taskId !== undefined ? String(e.taskId) : (e?.task_id !== undefined ? String(e.task_id) : '');
        const idx = Number(e?.idx);
        if (!taskId || !Number.isFinite(idx)) { invalid++; continue; }
        if (!getLedgerState(db, taskId, idx)) { invalid++; continue; }
        // 与逐行「置为翻译完成」同语义：仅需重译条目生效（空译文降未翻译），并清失败原因与队列行
        const changed = markLedgerTranslated(db, taskId, idx);
        affected += changed;
        if (changed === 0) unchanged++;
      }
      return { ok: true, affected, unchanged, invalid };
    } catch (e) { return { error: e instanceof Error ? e.message : String(e) }; }
  });
}
