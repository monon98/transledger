/**
 * 账本域人工保留/采纳的旧译文备份辅助：保留原文统一口径（先备份、落 kept_original、清队列与候选版本、写审计）
 * 与人工采纳前备份。仅由 ledger 子路由与入口共用，行为保持原有顺序与返回值。
 */

import { randomUUID } from 'node:crypto';
import type { Storage } from '../../../../infrastructure/storage/storage.js';
import { keepOriginalLedgerEntry } from '../../../../infrastructure/storage/repositories/ledger.js';
import { insertAudit } from '../../../../infrastructure/storage/repositories/audit.js';
import { deleteQueueEntry } from '../../../../infrastructure/storage/repositories/queue.js';
import { deleteEntryVersionsByIdx, getLatestEntryVersionInfo } from '../../../../infrastructure/storage/repositories/versions.js';
import { saveEntryBackup } from '../../../../infrastructure/storage/repositories/entry-backups.js';
import { logSwallowed } from '../../../../infrastructure/logging/logger.js';

/** 备份/审计记录实际产出翻译节点：优先 node_id，其次非 manual 的旧 origin，最后 manual。 */
export function priorNodeId(row: { node_id?: unknown; origin?: unknown } | null | undefined): string {
  const fromNode = row?.node_id != null ? String(row.node_id).trim() : '';
  if (fromNode) return fromNode;
  const fromOrigin = row?.origin != null ? String(row.origin).trim() : '';
  return fromOrigin && fromOrigin !== 'manual' ? fromOrigin : 'manual';
}

/**
 * 人工保留原文统一口径：先备份旧译文（单条快照，独立于 entry_versions），
 * 再落 kept_original/manual_keep、删队列与全部候选版本、写审计。
 * no_translation 幂等跳过（保持原状态，不产生备份）。
 */
export function keepOriginalWithBackup(
  db: Storage['db'],
  taskId: string,
  idx: number,
  source: string,
  priorRow: { state?: unknown; target?: unknown; origin?: unknown; node_id?: unknown; state_reason?: unknown; error?: unknown } | undefined,
  batch: boolean,
): { backupSaved: boolean; backupTarget: string | null; skipped: boolean; changed: boolean } {
  const priorTarget = priorRow?.target != null ? String(priorRow.target) : '';
  const priorState = String(priorRow?.state ?? '');
  if (priorState === 'no_translation') return { backupSaved: false, backupTarget: null, skipped: true, changed: false };
  if (priorState === 'kept_original'
    && priorTarget === source
    && String(priorRow?.origin ?? '') === 'manual'
    && String(priorRow?.state_reason ?? '') === 'manual_keep'
    && priorRow?.error == null) {
    return { backupSaved: false, backupTarget: null, skipped: false, changed: false };
  }
  const nodeId = priorNodeId(priorRow);
  let backupSaved = false;
  let backupTarget = '';
  let backupSource = '';
  if (priorTarget && priorTarget !== source) {
    saveEntryBackup(db, { taskId, idx, target: priorTarget, nodeId, createdAt: Date.now() });
    backupSaved = true;
    backupTarget = priorTarget;
    backupSource = 'ledger';
  } else {
    // 待选择词条的 currentTarget 是源文回退值而非译文；删除候选前备份最新候选，兑现「可找回」承诺。
    const latest = getLatestEntryVersionInfo(db, taskId, idx);
    const candidateTarget = latest?.target != null ? String(latest.target) : '';
    if (candidateTarget.trim()) {
      const candidateNode = latest?.node_id != null && String(latest.node_id).trim() ? String(latest.node_id) : 'manual';
      saveEntryBackup(db, { taskId, idx, target: candidateTarget, nodeId: candidateNode, createdAt: Date.now() });
      backupSaved = true;
      backupTarget = candidateTarget;
      backupSource = 'candidate';
    }
  }
  keepOriginalLedgerEntry(db, taskId, idx);
  try { deleteQueueEntry(db, taskId, idx); } catch (e) { logSwallowed('ledger-backup-helpers.ts', e); }
  try { deleteEntryVersionsByIdx(db, taskId, idx); } catch (e) { logSwallowed('ledger-backup-helpers.ts', e); }
  try {
    insertAudit(db, {
      id: randomUUID(),
      taskId,
      actor: 'user',
      action: 'ledger.keep-original',
      target: `${taskId}#${idx}`,
      result: 'ok',
      ts: Date.now(),
      meta: JSON.stringify({
        state: 'kept_original',
        nodeId,
        prevTarget: priorTarget ? priorTarget.slice(0, 120) : null,
        backup: backupSaved,
        backupSource: backupSource || null,
        batch,
      }),
    });
  } catch (e) { logSwallowed('ledger-backup-helpers.ts', e); }
  return { backupSaved, backupTarget: backupSaved ? backupTarget : null, skipped: false, changed: true };
}

/** 人工采纳前备份旧译文（不备份源文回退值/相同译文；记录实际翻译节点）。 */
export function backupManualChange(
  db: Storage['db'],
  taskId: string,
  idx: number,
  priorRow: { target?: unknown; node_id?: unknown; origin?: unknown } | undefined,
  source: string,
  newTarget: string,
): boolean {
  const priorTarget = priorRow?.target != null ? String(priorRow.target) : '';
  if (!priorTarget || priorTarget === source || priorTarget === newTarget) return false;
  saveEntryBackup(db, { taskId, idx, target: priorTarget, nodeId: priorNodeId(priorRow), createdAt: Date.now() });
  return true;
}
