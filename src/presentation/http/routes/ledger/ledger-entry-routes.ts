/**
 * 守护进程路由（账本域·单条）：单条重译/保留原文、找回旧译文备份、候选译文生成与人工应用译文。
 * 由 ledger-routes.ts 装配入口调用，行为与原内嵌实现保持一致。
 */

import type { FastifyInstance } from 'fastify';
import { randomUUID } from 'node:crypto';
import type { Storage } from '../../../../infrastructure/storage/storage.js';
import { markLedgerRetranslate, clearLedgerRetranslate, applyLedgerTranslation, getLedgerSource, getLedgerState, getLedgerTargetNode } from '../../../../infrastructure/storage/repositories/ledger.js';
import { insertAudit } from '../../../../infrastructure/storage/repositories/audit.js';
import { deleteQueueEntry } from '../../../../infrastructure/storage/repositories/queue.js';
import { deleteEntryVersionsByIdx } from '../../../../infrastructure/storage/repositories/versions.js';
import { saveEntryBackup, getEntryBackup, deleteEntryBackup } from '../../../../infrastructure/storage/repositories/entry-backups.js';
import { listEnabledNodeIds } from '../../../../infrastructure/storage/repositories/nodes.js';
import { getTaskTargetLang } from '../../../../infrastructure/storage/repositories/tasks.js';
import type { buildNodeAdapterMap } from '../../../../infrastructure/nodes/factory.js';
import { DEFAULT_TARGET_LANG, normalizeTargetLang } from '../../../../domain/translation/languages.js';
import { logSwallowed } from '../../../../infrastructure/logging/logger.js';
import { keepOriginalWithBackup, backupManualChange, priorNodeId } from './ledger-backup-helpers.js';
import { pathParamsSchema } from '../../schemas/common.js';

const REVIEW_CANDIDATE_TIMEOUT_MS = Math.max(1000, Number(process.env.REVIEW_CANDIDATE_TIMEOUT_MS) || 20000);

export interface LedgerEntryRouteDeps {
  app: FastifyInstance;
  storage: Storage;
  buildAdapters: typeof buildNodeAdapterMap;
}

export function registerLedgerEntryRoutes({ app, storage, buildAdapters }: LedgerEntryRouteDeps): void {
  app.post('/ledger/:taskId/:idx/retranslate', { schema: { tags: ['账本'], summary: '标记单条词条需重译', params: pathParamsSchema('taskId', 'idx'), body: { type: 'object', properties: { keepOriginal: { type: 'boolean', description: 'true 时按人工保留原文处理：先备份旧译文到 entry_backups，再落 kept_original 并清候选版本；优先于 retranslate' }, retranslate: { type: 'boolean', description: 'true 时将词条标为需重译（清除候选版本，保留当前译文与独立备份）' }, includeNoTranslation: { type: 'boolean', description: '与 retranslate 联用：允许把 no_translation 状态的词条也标为需重译' } }, additionalProperties: false } } }, async (req) => {
    const { taskId, idx } = req.params as { taskId: string; idx: string };
    const body = (req.body ?? null) as { keepOriginal?: unknown; retranslate?: unknown; includeNoTranslation?: unknown } | null;
    try {
      if (body?.keepOriginal) {
        // 保持原文：旧译文先写入 entry_backups，再落 target=原文/kept_original/manual_keep，清队列与候选版本，审计留痕
        const row = getLedgerSource(storage.db, taskId, Number(idx));
        if (!row) return { error: 'entry not found' };
        const priorRow = getLedgerState(storage.db, taskId, Number(idx));
        const kept = keepOriginalWithBackup(storage.db, taskId, Number(idx), String(row.source ?? ''), priorRow, false);
        return { ok: true, keepOriginal: true, changed: kept.changed, skipped: kept.skipped, backupSaved: kept.backupSaved, backupTarget: kept.backupTarget };
      }
      if (body?.retranslate) {
        // 置为需重译：清空 candidate 版本行，保留 current target 与独立旧译文备份（entry_backups）
        const changed = markLedgerRetranslate(storage.db, taskId, Number(idx), 'manual', { includeNoTranslation: body?.includeNoTranslation === true });
        return { ok: true, changed };
      }
      const changed = clearLedgerRetranslate(storage.db, taskId, Number(idx));
      return { ok: true, changed };
    } catch (e) { return { error: e instanceof Error ? e.message : String(e) }; }
  });

  app.post('/ledger/:taskId/:idx/restore-backup', { schema: { tags: ['账本'], summary: '恢复词条备份译文', params: pathParamsSchema('taskId', 'idx') } }, async (req) => {
    // 找回旧译文：消耗单条备份，恢复为人工采纳译文（origin=manual），清队列与候选版本并写审计
    const { taskId, idx } = req.params as { taskId: string; idx: string };
    const n = Number(idx);
    try {
      if (!Number.isFinite(n)) return { error: 'invalid idx' };
      const row = getLedgerSource(storage.db, taskId, n);
      if (!row) return { error: 'entry not found' };
      const backup = getEntryBackup(storage.db, taskId, n);
      const target = backup?.target != null ? String(backup.target) : '';
      if (!target.trim()) return { error: 'backup not found' };
      applyLedgerTranslation(storage.db, taskId, n, target, 'manual', 'translated', null, backup?.node_id != null ? String(backup.node_id) : 'manual');
      try { deleteQueueEntry(storage.db, taskId, n); } catch (e) { logSwallowed('ledger-entry-routes.ts', e); }
      try { deleteEntryVersionsByIdx(storage.db, taskId, n); } catch (e) { logSwallowed('ledger-entry-routes.ts', e); }
      deleteEntryBackup(storage.db, taskId, n);
      try {
        insertAudit(storage.db, {
          id: randomUUID(),
          taskId,
          actor: 'user',
          action: 'ledger.restore-backup',
          target: `${taskId}#${n}`,
          result: 'ok',
          ts: Date.now(),
          meta: JSON.stringify({ state: 'translated', nodeId: backup?.node_id ?? 'manual', target: target.slice(0, 120), backupCreatedAt: backup?.created_at ?? null }),
        });
      } catch (e) { logSwallowed('ledger-entry-routes.ts', e); }
      return { ok: true, target };
    } catch (e) { return { error: e instanceof Error ? e.message : String(e) }; }
  });

  app.post('/ledger/:taskId/:idx/translate-candidates', { schema: { tags: ['账本'], summary: '生成候选译文', params: pathParamsSchema('taskId', 'idx') } }, async (req) => {
    const { taskId, idx } = req.params as { taskId: string; idx: string };
    const row = getLedgerSource(storage.db, taskId, Number(idx));
    if (!row) return { error: 'entry not found' };
    const adapters = buildAdapters(['google-free', 'google-internal', 'mymemory', 'bing', 'alibaba', 'lara', 'lingvanex', 'bilibili']);
    const targetLang = normalizeTargetLang(getTaskTargetLang(storage.db, taskId)) ?? DEFAULT_TARGET_LANG;
    let enabledIds: string[] = [];
    try { enabledIds = listEnabledNodeIds(storage.db); } catch (e) { logSwallowed('ledger-entry-routes.ts', e); }
    const ordered = enabledIds.filter((id) => adapters.has(id));
    const idsToTry = ordered.length ? ordered : [...adapters.keys()];
    // 节点并行请求并各自限时；慢节点不会拖住其余候选，前端也可取消等待后重新获取。
    const settled = await Promise.all(idsToTry.map(async (nid) => {
      const node = adapters.get(nid);
      if (!node) return { nodeId: nid, candidate: null as { nodeId: string; text: string } | null };
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const timeout = new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('candidate timeout')), REVIEW_CANDIDATE_TIMEOUT_MS);
        });
        const tr = await Promise.race([node.translate({ text: String(row.source ?? ''), targetLang }), timeout]);
        const ok = tr.ok !== false;
        const text = tr.text;
        if (ok && text && String(text).trim()) return { nodeId: nid, candidate: { nodeId: nid, text: String(text).trim() } };
        return { nodeId: nid, candidate: null as { nodeId: string; text: string } | null };
      } catch {
        return { nodeId: nid, candidate: null as { nodeId: string; text: string } | null };
      } finally {
        if (timer) clearTimeout(timer);
      }
    }));
    const candidates = settled.flatMap((item) => item.candidate ? [item.candidate] : []);
    const missingNodes = settled.filter((item) => !item.candidate).map((item) => item.nodeId);
    return { ok: true, source: row.source, candidates, missingNodes };
  });

  app.post('/ledger/:taskId/:idx/apply-translation', { schema: { tags: ['账本'], summary: '采纳人工译文', params: pathParamsSchema('taskId', 'idx'), body: { type: 'object', required: ['text'], properties: { text: { type: 'string', description: '人工采纳的译文文本；与 source 相同时按保留原文落 kept_original，非空才生效' }, nodeId: { type: 'string', description: '译文来源翻译节点 ID；缺省记为 manual' } } } } }, async (req) => {
    const { taskId, idx } = req.params as { taskId: string; idx: string };
    const body = (req.body ?? null) as { text?: unknown; nodeId?: unknown } | null;
    const text = body?.text !== undefined ? String(body.text) : '';
    const nodeId = body?.nodeId ? String(body.nodeId) : null;
    try {
      const row = getLedgerSource(storage.db, taskId, Number(idx));
      if (!row) return { error: 'entry not found' };
      if (!text.trim()) return { error: 'text required' };
      const source = String(row.source ?? '');
      const isOriginal = text === source;
      const prevTarget = getLedgerTargetNode(storage.db, taskId, Number(idx))?.target;
      const priorStateRow = getLedgerState(storage.db, taskId, Number(idx));
      const desiredState = isOriginal ? 'kept_original' : 'translated';
      const changed = (prevTarget != null ? String(prevTarget) : '') !== text
        || String(priorStateRow?.state ?? '') !== desiredState
        || String(priorStateRow?.origin ?? '') !== 'manual';
      let backupSaved = false;

      if (isOriginal) {
        // 人工把译文改为源文等同人工保留原文：先备份旧译文，再落 kept_original
        const priorRow = getLedgerState(storage.db, taskId, Number(idx));
        const priorTarget = prevTarget != null ? String(prevTarget) : '';
        if (priorTarget && priorTarget !== source) {
          saveEntryBackup(storage.db, { taskId, idx: Number(idx), target: priorTarget, nodeId: priorNodeId(priorRow), createdAt: Date.now() });
          backupSaved = true;
        }
        applyLedgerTranslation(storage.db, taskId, Number(idx), source, 'manual', 'kept_original', 'manual_keep', nodeId ?? 'manual');
        try { deleteQueueEntry(storage.db, taskId, Number(idx)); } catch (e) { logSwallowed('ledger-entry-routes.ts', e); }
        // 统一口径：采纳即清除全部版本记录（保留原文译文=源文已落 ledger）
        try { deleteEntryVersionsByIdx(storage.db, taskId, Number(idx)); } catch (e) { logSwallowed('ledger-entry-routes.ts', e); }
      } else {
        // 人工应用/选用即采纳（方案A 收敛）：一律落 translated，不再因前设为需重译/待选择或有历史版本落 retranslated（待选择语义仅归自动重译门禁失败路径）
        const priorRow = getLedgerState(storage.db, taskId, Number(idx));
        backupSaved = backupManualChange(storage.db, taskId, Number(idx), priorRow, source, text);
        applyLedgerTranslation(storage.db, taskId, Number(idx), text, 'manual', 'translated', null, nodeId ?? 'manual');
        try { deleteQueueEntry(storage.db, taskId, Number(idx)); } catch (e) { logSwallowed('ledger-entry-routes.ts', e); }
        // 统一口径：采纳即清除全部版本记录（本次译文已落 ledger，版本行只为待选择候选存在）
        try { deleteEntryVersionsByIdx(storage.db, taskId, Number(idx)); } catch (e) { logSwallowed('ledger-entry-routes.ts', e); }
      }
      // 人工应用审计：记录来源与新旧译文摘要，供审计页追溯人工词条
      try { insertAudit(storage.db, { id: randomUUID(), taskId, actor: 'user', action: 'ledger.apply-translation', target: `${taskId}#${idx}`, result: 'ok', ts: Date.now(), meta: JSON.stringify({ state: isOriginal ? 'kept_original' : 'translated', nodeId: nodeId ?? 'manual', prevTarget: prevTarget != null ? String(prevTarget).slice(0, 120) : null, newTarget: text.slice(0, 120), ...(isOriginal || backupSaved ? { backup: backupSaved } : {}) }) }); } catch (e) { logSwallowed('ledger-entry-routes.ts', e); }
      return { ok: true, changed, backupSaved };
    } catch (e) { return { error: e instanceof Error ? e.message : String(e) }; }
  });
}
