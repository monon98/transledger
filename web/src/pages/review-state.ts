import { formatCheckCounts } from '../utils';

export interface ReviewValidateSummary {
  checked?: number;
  passed?: number;
  needsRetranslate?: number;
  existingNeedsRetranslate?: number;
  releasedZeroCandidate?: number;
  currentNeedsRetranslate?: number;
  pendingSelection?: number;
  untranslatedRemaining?: number;
  byReason?: Record<string, number>;
  releasedKept?: number;
  releasedNoTranslation?: number;
  releasedToNoTranslation?: number;
  restoredNeeds?: number;
  resetUntranslated?: number;
  byCheck?: Record<string, number>;
  byDisposition?: { toNoTranslation?: number; toKeptOriginal?: number };
}

export type ReviewValidateStatus = 'running' | 'done' | 'failed' | 'cancelled';

export interface ReviewValidateJob {
  jobId: string;
  taskId: string;
  status: ReviewValidateStatus;
  error?: string;
  summary?: ReviewValidateSummary;
  total?: number;
  processed?: number;
  etaMs?: number | null;
  startedAt?: number;
  finishedAt?: number;
}

export interface ReviewRowActionState {
  keepOriginal: boolean;
  backup: boolean;
  mark: boolean;
  unmark: boolean;
  markNoTranslation: boolean;
  edit: boolean;
  candidates: boolean;
}

export interface ReviewActionOutcome {
  ok: boolean;
  message: string;
}

export interface ReviewBatchOutcome extends ReviewActionOutcome {
  affected: number;
  unchanged: number;
  skipped: number;
  invalid: number;
  backupsSaved: number;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function finiteNumber(value: unknown): number | undefined {
  const n = Number(value);
  return Number.isFinite(n) ? n : undefined;
}

function nonNegativeInt(value: unknown): number {
  const n = finiteNumber(value);
  return n != null && n > 0 ? Math.floor(n) : 0;
}

function messageOf(raw: Record<string, unknown>, fallback: string): string {
  const detail = raw.error ?? raw.message;
  return detail ? `${fallback}：${String(detail)}` : fallback;
}

/** 页码夹取结果同时用于 URL 请求和页面状态，避免只改展示导致表格停在越界页。 */
export function safeReviewPage(page: number, total: number, pageSize: number): number {
  const size = Math.max(1, finiteNumber(pageSize) || 1);
  const pages = Math.max(1, Math.ceil(Math.max(0, finiteNumber(total) || 0) / size));
  const current = Math.max(1, Math.floor(finiteNumber(page) || 1));
  return Math.min(current, pages);
}

export function parseReviewPageResponse(raw: unknown): { paged: true; rows: Record<string, unknown>[]; total: number; counts: Record<string, number> | null } | { paged: false; rows: Record<string, unknown>[] } {
  if (Array.isArray(raw)) {
    return { paged: false, rows: raw.filter((row): row is Record<string, unknown> => !!asRecord(row)) };
  }
  const obj = asRecord(raw);
  if (!obj || !Array.isArray(obj.rows)) return { paged: false, rows: [] };
  const rows = obj.rows.filter((row): row is Record<string, unknown> => !!asRecord(row));
  let counts: Record<string, number> | null = null;
  const rawCounts = asRecord(obj.counts);
  if (rawCounts) {
    counts = {};
    for (const [key, value] of Object.entries(rawCounts)) {
      const n = finiteNumber(value);
      if (n != null) counts[key] = n;
    }
  }
  return { paged: true, rows, total: nonNegativeInt(obj.total), counts };
}

export function parseValidateJob(raw: unknown): ReviewValidateJob | null {
  const obj = asRecord(raw);
  if (!obj) return null;
  const status = obj.status;
  if (status !== 'running' && status !== 'done' && status !== 'failed' && status !== 'cancelled') return null;
  const jobId = obj.jobId != null ? String(obj.jobId) : '';
  if (!jobId) return null;
  const job: ReviewValidateJob = {
    jobId,
    taskId: obj.taskId != null ? String(obj.taskId) : '',
    status,
  };
  if (obj.error != null && String(obj.error)) job.error = String(obj.error);
  const summary = asRecord(obj.summary);
  if (summary) job.summary = summary as ReviewValidateSummary;
  const total = finiteNumber(obj.total);
  const processed = finiteNumber(obj.processed);
  const etaMs = finiteNumber(obj.etaMs);
  const startedAt = finiteNumber(obj.startedAt);
  const finishedAt = finiteNumber(obj.finishedAt);
  if (total != null) job.total = total;
  if (processed != null) job.processed = processed;
  if (etaMs != null) job.etaMs = etaMs;
  if (startedAt != null) job.startedAt = startedAt;
  if (finishedAt != null) job.finishedAt = finishedAt;
  return job;
}

export function formatValidateProgress(job: Pick<ReviewValidateJob, 'processed' | 'total' | 'etaMs'> | null): string {
  const total = job?.total ?? 0;
  const processed = job?.processed ?? 0;
  const pct = total > 0 ? Math.min(99, Math.floor((processed / total) * 100)) : 0;
  const etaMs = job?.etaMs;
  const etaText = typeof etaMs === 'number' && etaMs > 0
    ? ' · 约剩 ' + Math.floor(etaMs / 60000) + ':' + String(Math.floor((etaMs % 60000) / 1000)).padStart(2, '0')
    : '';
  return '全量校验中 ' + processed + '/' + (total > 0 ? total : '?') + '（' + pct + '%）' + etaText;
}

export function buildValidateDetail(res: ReviewValidateSummary): string {
  const br = res.byReason || {};
  let detail = '校验完成：共校验 ' + (res.checked ?? 0) + ' 条，通过 ' + (res.passed ?? 0) + ' 条，新设为需重译 ' + (res.needsRetranslate ?? 0) + ' 条（术语原因 ' + (br.term || 0) + ' 条、质量原因 ' + (br.qa || 0) + ' 条、两者都有 ' + (br.term_qa || 0) + ' 条）';
  if ((res.existingNeedsRetranslate || 0) > 0) detail += '；复检仍未过 ' + res.existingNeedsRetranslate + ' 条';
  const adjusted: string[] = [];
  if (res.releasedKept) adjusted.push('原「保留原文」转为需重译 ' + res.releasedKept + ' 条');
  if (res.releasedNoTranslation) adjusted.push('原「无需翻译」转为未翻译 ' + res.releasedNoTranslation + ' 条');
  if (res.releasedToNoTranslation) adjusted.push('审校改判为「无需翻译」 ' + res.releasedToNoTranslation + ' 条');
  if (res.releasedZeroCandidate) adjusted.push('无候选待选择转需重译 ' + res.releasedZeroCandidate + ' 条');
  if (res.restoredNeeds) adjusted.push('审校恢复为翻译完成 ' + res.restoredNeeds + ' 条');
  if (res.resetUntranslated) adjusted.push('空译文降为未翻译 ' + res.resetUntranslated + ' 条');
  if (adjusted.length) detail += '；审校调整：' + adjusted.join('、');
  const checkText = formatCheckCounts(res.byCheck);
  if (checkText) detail += '；未过检查项（同一条可能多项失败）：' + checkText;
  const byDisposition = res.byDisposition;
  if (byDisposition && ((byDisposition.toNoTranslation || 0) + (byDisposition.toKeptOriginal || 0)) > 0) {
    detail += '；翻译完成词条改判：无需翻译 ' + (byDisposition.toNoTranslation || 0) + ' 条、保留原文 ' + (byDisposition.toKeptOriginal || 0) + ' 条';
  }
  const current: string[] = [];
  if ((res.currentNeedsRetranslate || 0) > 0) current.push('需重译 ' + res.currentNeedsRetranslate + ' 条');
  if ((res.pendingSelection || 0) > 0) current.push('待选择 ' + res.pendingSelection + ' 条');
  if ((res.untranslatedRemaining || 0) > 0) current.push('未翻译 ' + res.untranslatedRemaining + ' 条');
  if (current.length) detail += '；当前状态：' + current.join('、');
  return detail;
}

export function reviewRowActions(state: unknown, hasBackup: boolean): ReviewRowActionState {
  const st = String(state || '');
  return {
    keepOriginal: st !== 'no_translation',
    backup: hasBackup,
    mark: ['translated', 'retranslated', 'failed', 'kept_original'].includes(st),
    unmark: st === 'needs_retranslate',
    markNoTranslation: st === 'no_translation',
    edit: true,
    candidates: ['no_translation', 'untranslated', 'needs_retranslate', 'failed', 'retranslated'].includes(st),
  };
}

/** 只有服务端明确确认状态变化时才报成功；HTTP 200 里的业务失败、无变化和异常都保留可操作状态。 */
export function reviewActionOutcome(action: 'mark' | 'unmark' | 'mark-no-translation' | 'keep-original' | 'apply' | 'restore-backup', raw: unknown): ReviewActionOutcome {
  const obj = asRecord(raw) || {};
  if (obj.error || obj.ok === false) {
    const fallback: Record<typeof action, string> = {
      mark: '设为需重译失败',
      unmark: '设为翻译完成失败',
      'mark-no-translation': '设为需重译失败',
      'keep-original': '保留原文失败',
      apply: '保存译文失败',
      'restore-backup': '找回旧译文失败',
    };
    return { ok: false, message: messageOf(obj, fallback[action]) };
  }
  if (action === 'mark' || action === 'unmark' || action === 'mark-no-translation') {
    const changed = finiteNumber(obj.changed) || 0;
    if (changed > 0) {
      return { ok: true, message: action === 'unmark' ? `已设为翻译完成（${changed} 条）` : action === 'mark-no-translation' ? '已强制设为需重译' : '已设为需重译' };
    }
    const reason = action === 'unmark'
      ? '状态未变化：仅「需重译」词条可设为翻译完成'
      : action === 'mark-no-translation'
        ? '状态未变化：词条可能已被其他操作修改，请刷新后重试'
        : '状态未变化：词条可能已变化或无译文，请刷新后重试';
    return { ok: false, message: reason };
  }
  if (action === 'keep-original') {
    if (typeof obj.changed !== 'boolean') {
      return { ok: false, message: '保留原文失败：服务端未返回修改结果，请刷新确认' };
    }
    if (obj.changed === false) {
      return { ok: false, message: obj.skipped ? '状态未变化：无需翻译词条不参与保留原文' : '状态未变化：该词条已是保留原文' };
    }
    if (obj.skipped === true) return { ok: false, message: '状态未变化：无需翻译词条不参与保留原文' };
    const saved = obj.backupSaved === true;
    return { ok: true, message: saved ? '已保留原文（旧译文已备份，可用「找回旧译文」恢复）' : '已保留原文（没有可备份的旧译文或候选）' };
  }
  if (action === 'restore-backup') {
    if (obj.target == null || !String(obj.target).trim()) {
      return { ok: false, message: '找回旧译文失败：服务端未返回恢复后的译文，请刷新确认' };
    }
    return { ok: true, message: '已找回旧译文' };
  }
  const saved = obj.backupSaved === true;
  const changed = obj.changed === true;
  if (typeof obj.changed !== 'boolean') {
    return { ok: false, message: '保存译文失败：服务端未返回修改结果，请刷新确认' };
  }
  return changed
    ? { ok: true, message: saved ? '译文已保存（旧译文已备份，可用「找回旧译文」恢复）' : '译文已保存' }
    : { ok: false, message: '译文未变化：当前已是该内容或词条已变化，请刷新确认' };
}

export function reviewBatchOutcome(action: 'retranslate' | 'keep-original' | 'translated', raw: unknown): ReviewBatchOutcome {
  const obj = asRecord(raw) || {};
  const base = { affected: 0, unchanged: 0, skipped: 0, invalid: 0, backupsSaved: 0 };
  const fallback = action === 'retranslate' ? '批量设为需重译失败' : action === 'keep-original' ? '批量保留原文失败' : '批量设为翻译完成失败';
  if (obj.error || obj.ok === false) return { ...base, ok: false, message: messageOf(obj, fallback) };
  if (finiteNumber(obj.affected) == null) return { ...base, ok: false, message: `${fallback}：服务端未返回处理统计，请刷新确认结果` };
  const affected = nonNegativeInt(obj.affected);
  const unchanged = nonNegativeInt(obj.unchanged);
  const skipped = action === 'retranslate' ? nonNegativeInt(obj.skippedManual) : action === 'keep-original' ? nonNegativeInt(obj.skipped) : 0;
  const invalid = Math.max(nonNegativeInt(obj.invalid), nonNegativeInt(obj.missing));
  const backupsSaved = nonNegativeInt(obj.backupsSaved);
  const details: string[] = [];
  if (unchanged > 0) details.push(`无变化 ${unchanged} 条`);
  if (skipped > 0) details.push(`${action === 'retranslate' ? '跳过人工词条' : '跳过无需翻译'} ${skipped} 条`);
  if (invalid > 0) details.push(`未找到词条 ${invalid} 条`);
  if (backupsSaved > 0) details.push(`已备份旧译文 ${backupsSaved} 条`);
  if (affected === 0) return { ...base, affected, unchanged, skipped, invalid, backupsSaved, ok: false, message: `未修改任何词条${details.length ? '：' + details.join('，') : ''}` };
  const head = action === 'retranslate' ? `已设为需重译 ${affected} 条` : action === 'keep-original' ? `已保留原文 ${affected} 条` : `已设为翻译完成 ${affected} 条`;
  return { ...base, affected, unchanged, skipped, invalid, backupsSaved, ok: true, message: head + (details.length ? '；' + details.join('，') : '') };
}

export function formatReviewSummary(counts: Record<string, number> | null, filteredTotal: number, fallbackRows?: Record<string, unknown>[], statusOf?: (row: Record<string, unknown>) => string): string {
  const normalized: Record<string, number> = {
    no_translation: 0,
    untranslated: 0,
    translated: 0,
    needs_retranslate: 0,
    retranslated: 0,
    kept_original: 0,
    failed: 0,
  };
  let totalAll = 0;
  if (counts) {
    for (const [key, value] of Object.entries(counts)) {
      const n = finiteNumber(value);
      if (n == null) continue;
      totalAll += n;
      if (key in normalized) normalized[key] = n;
    }
  } else if (fallbackRows && statusOf) {
    for (const row of fallbackRows) {
      const key = statusOf(row);
      totalAll++;
      if (key in normalized) normalized[key]++;
    }
  }
  const parts: Array<[string, string]> = [
    ['no_translation', '无需翻译'],
    ['untranslated', '未翻译'],
    ['translated', '翻译完成'],
    ['needs_retranslate', '需重译'],
    ['retranslated', '待选择'],
    ['kept_original', '保留原文'],
    ['failed', '翻译失败'],
  ];
  const shown = parts.filter(([key, label]) => normalized[key] > 0 || key === 'no_translation').map(([key, label]) => `${label} ${normalized[key]}`);
  const scope = `当前筛选 ${Math.max(0, finiteNumber(filteredTotal) || 0)} 条`;
  return counts || fallbackRows ? `${scope} · 本任务共 ${totalAll} 条 · ${shown.join(' · ')}` : scope;
}
