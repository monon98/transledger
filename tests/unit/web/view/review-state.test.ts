import { describe, expect, it } from 'vitest';
import {
  buildValidateDetail,
  formatReviewSummary,
  formatValidateProgress,
  parseReviewPageResponse,
  parseValidateJob,
  reviewActionOutcome,
  reviewBatchOutcome,
  reviewRowActions,
  safeReviewPage,
} from '../../../../web/src/view/review-state';

describe('翻译审校页响应与分页', () => {
  it('区分分页统计响应、旧数组响应和畸形响应', () => {
    expect(parseReviewPageResponse({
      rows: [{ idx: 1 }, null, { idx: 2 }],
      total: '12',
      counts: { translated: '3', needs_retranslate: 2, ignored: 'x' },
    })).toEqual({
      paged: true,
      rows: [{ idx: 1 }, { idx: 2 }],
      total: 12,
      counts: { translated: 3, needs_retranslate: 2 },
    });
    expect(parseReviewPageResponse([{ idx: 1 }, 21])).toEqual({ paged: false, rows: [{ idx: 1 }] });
    expect(parseReviewPageResponse(null)).toEqual({ paged: false, rows: [] });
  });

  it('页码同时夹取上下界并覆盖末页删空和异常大小', () => {
    expect(safeReviewPage(3, 11, 10)).toBe(2);
    expect(safeReviewPage(2, 0, 10)).toBe(1);
    expect(safeReviewPage(-8, 2, 10)).toBe(1);
    expect(safeReviewPage(1.9, 2, 10)).toBe(1);
    expect(safeReviewPage(2, 3, 0)).toBe(2);
  });

  it('校验任务只在有 jobId 且状态合法时解析', () => {
    expect(parseValidateJob({
      jobId: 'J1', taskId: 'T1', status: 'running', total: 10, processed: 4, etaMs: 6000,
    })).toEqual({ jobId: 'J1', taskId: 'T1', status: 'running', total: 10, processed: 4, etaMs: 6000 });
    expect(parseValidateJob({ status: 'done', jobId: 3, summary: { checked: 2 } })).toMatchObject({ jobId: '3', status: 'done', summary: { checked: 2 } });
    expect(parseValidateJob({ status: 'unknown', jobId: 'J1' })).toBeNull();
    expect(parseValidateJob({ status: 'done' })).toBeNull();
    expect(parseValidateJob(null)).toBeNull();
  });
});

describe('翻译审校页操作结果', () => {
  it('单条状态操作要求 changed 大于 0，无变化或 200 业务失败不报成功', () => {
    expect(reviewActionOutcome('mark', { ok: true, changed: 1 })).toEqual({ ok: true, message: '已设为需重译' });
    expect(reviewActionOutcome('unmark', { ok: true, changed: 1 })).toEqual({ ok: true, message: '已设为翻译完成（1 条）' });
    expect(reviewActionOutcome('mark', { ok: true, changed: 0 }).ok).toBe(false);
    expect(reviewActionOutcome('unmark', { ok: true, changed: 0 }).ok).toBe(false);
    expect(reviewActionOutcome('mark-no-translation', { ok: false, error: 'entry not found' })).toMatchObject({ ok: false });
    expect(reviewActionOutcome('mark-no-translation', { ok: true, message: 'row changed' })).toMatchObject({ ok: false });
  });

  it('保留原文区分跳过、备份和无备份，缺少 changed 不冒充成功', () => {
    expect(reviewActionOutcome('keep-original', { ok: true, skipped: true, changed: false }).ok).toBe(false);
    expect(reviewActionOutcome('keep-original', { ok: true, changed: false }).ok).toBe(false);
    expect(reviewActionOutcome('keep-original', { ok: true, changed: true, backupSaved: true })).toEqual({ ok: true, message: '已保留原文（旧译文已备份，可用「找回旧译文」恢复）' });
    expect(reviewActionOutcome('keep-original', { ok: true, changed: true, backupSaved: false })).toEqual({ ok: true, message: '已保留原文（没有可备份的旧译文或候选）' });
    expect(reviewActionOutcome('keep-original', {}).ok).toBe(false);
  });

  it('应用译文与找回旧译文要求服务端给出明确结果', () => {
    expect(reviewActionOutcome('apply', { ok: true, changed: true, backupSaved: false })).toEqual({ ok: true, message: '译文已保存' });
    expect(reviewActionOutcome('apply', { ok: true, changed: false }).ok).toBe(false);
    expect(reviewActionOutcome('apply', { ok: true }).ok).toBe(false);
    expect(reviewActionOutcome('apply', { error: 'text required' }).ok).toBe(false);
    expect(reviewActionOutcome('restore-backup', { ok: true, target: '旧译文' })).toEqual({ ok: true, message: '已找回旧译文' });
    expect(reviewActionOutcome('restore-backup', { ok: true, target: '' }).ok).toBe(false);
    expect(reviewActionOutcome('restore-backup', { error: 'backup not found' }).ok).toBe(false);
  });

  it('批量结果报告受影响、无变化、跳过、无效和备份，零影响不算成功', () => {
    expect(reviewBatchOutcome('retranslate', {
      ok: true, affected: 2, unchanged: 1, skippedManual: 3, invalid: 4, includeManual: false,
    })).toMatchObject({ ok: true, affected: 2, unchanged: 1, skipped: 3, invalid: 4 });
    const kept = reviewBatchOutcome('keep-original', { ok: true, affected: 1, unchanged: 2, skipped: 3, invalid: 4, backupsSaved: 1 });
    expect(kept.ok).toBe(true);
    expect(kept.message).toContain('已保留原文 1 条');
    expect(kept.message).toContain('已备份旧译文 1 条');
    expect(reviewBatchOutcome('translated', { ok: true, affected: 0, unchanged: 2, invalid: 1 })).toMatchObject({ ok: false });
    expect(reviewBatchOutcome('translated', {}).ok).toBe(false);
    expect(reviewBatchOutcome('translated', { error: 'lock timeout' }).ok).toBe(false);
  });

  it('状态徽章只提供当前状态对应的单项操作', () => {
    expect(reviewRowActions('retranslated', true)).toEqual({ keepOriginal: true, backup: true, mark: true, unmark: false, markNoTranslation: false, edit: true, candidates: true });
    expect(reviewRowActions('no_translation', false)).toEqual({ keepOriginal: false, backup: false, mark: false, unmark: false, markNoTranslation: true, edit: true, candidates: true });
    expect(reviewRowActions('needs_retranslate', false)).toEqual({ keepOriginal: true, backup: false, mark: false, unmark: true, markNoTranslation: false, edit: true, candidates: true });
  });
});

describe('翻译审校页摘要', () => {
  it('校验进度展示百分比和剩余时间，不越界', () => {
    expect(formatValidateProgress({ processed: 5, total: 20, etaMs: 65000 })).toBe('全量校验中 5/20（25%） · 约剩 1:05');
    expect(formatValidateProgress({ processed: 20, total: 20, etaMs: 0 })).toContain('99%');
    expect(formatValidateProgress(null)).toBe('全量校验中 0/?（0%）');
  });

  it('完成摘要覆盖命中原因、复检、审校调整、检查项和当前状态', () => {
    const text = buildValidateDetail({
      checked: 10, passed: 5, needsRetranslate: 3, existingNeedsRetranslate: 2,
      byReason: { term: 1, qa: 1, term_qa: 1 }, releasedKept: 1, releasedZeroCandidate: 1,
      restoredNeeds: 1, resetUntranslated: 1,
      byCheck: { term_mismatch: 2 },
      byDisposition: { toNoTranslation: 1, toKeptOriginal: 2 },
      currentNeedsRetranslate: 3, pendingSelection: 1, untranslatedRemaining: 2,
    });
    expect(text).toContain('共校验 10 条，通过 5 条');
    expect(text).toContain('复检仍未过 2 条');
    expect(text).toContain('原「保留原文」');
    expect(text).toContain('无需翻译 1 条、保留原文 2 条');
    expect(text).toContain('当前状态：需重译 3 条、待选择 1 条、未翻译 2 条');
  });

  it('统计优先用服务端 counts，缺失时由完整旧版数组推导', () => {
    expect(formatReviewSummary({ translated: 2, needs_retranslate: 1 }, 3)).toContain('当前筛选 3 条 · 本任务共 3 条 · 无需翻译 0 · 翻译完成 2 · 需重译 1');
    const rows = [{ state: 'translated' }, { state: 'kept_original' }, { state: 'translated' }, { state: 'failed' }];
    const text = formatReviewSummary(null, 4, rows, (row) => String(row.state));
    expect(text).toContain('当前筛选 4 条 · 本任务共 4 条');
    expect(text).toContain('翻译完成 2');
    expect(text).toContain('保留原文 1');
    expect(text).toContain('翻译失败 1');
  });
});
