import { state, pageSizeFor } from '../state';
import { api } from '../api';
import { esc, reviewStatusOf, reviewStatusZh, statusBadge, failureTypeZh, formatCheckCounts } from '../utils';
import { showToast, pager } from '../ui';
import { errorMessage, ledgerEntryPath, loadTaskSelect, postJson, retranslateReasonZh, runTask } from './ledger-shared';

interface ValidateSummary {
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

interface ValidateJob {
  error?: string;
  status?: string;
  summary?: ValidateSummary;
  total?: number;
  processed?: number;
  etaMs?: number;
}

interface BatchAction {
  buttonId: string;
  endpoint: string;
  confirmText: (count: number) => string;
  successText: (affected: number) => string;
  failToast: string;
}

const RUN_DISABLED_STATUSES = ['running', 'importing', 'done', 'cancelled', 'failed', 'pending_delete'];
const PAUSE_ENABLED_STATUSES = ['running', 'importing', 'pending'];
const BATCH_ACTIONS: BatchAction[] = [
  {
    buttonId: 'reviewMarkPageBtn',
    endpoint: '/ledger/batch-retranslate',
    confirmText: (n) => '将本页 ' + n + ' 条词条全部设为需重译？（默认跳过人工词条）',
    successText: (affected) => '已设为需重译 ' + affected + ' 条',
    failToast: '批量设为需重译失败',
  },
  {
    buttonId: 'reviewKeepPageBtn',
    endpoint: '/ledger/batch-keep-original',
    confirmText: (n) => '将本页 ' + n + ' 条全部保留原文（译文回退为原文）？',
    successText: (affected) => '已保留原文 ' + affected + ' 条',
    failToast: '批量保留原文失败',
  },
  {
    buttonId: 'reviewTranslatedPageBtn',
    endpoint: '/ledger/batch-translated',
    confirmText: (n) => '将本页 ' + n + ' 条词条全部设为翻译完成（仅对需重译词条生效）？',
    successText: (affected) => '已设为翻译完成 ' + affected + ' 条',
    failToast: '批量设为翻译完成失败',
  },
];

function formatValidateProgress(job: ValidateJob | null): string {
  const pct = job?.total ? Math.min(99, Math.floor(((job.processed ?? 0) / job.total) * 100)) : 0;
  const etaMs = job?.etaMs;
  const etaText = (typeof etaMs === 'number' && etaMs > 0)
    ? ' · 约剩 ' + Math.floor(etaMs / 60000) + ':' + String(Math.floor((etaMs % 60000) / 1000)).padStart(2, '0')
    : '';
  return '全量校验中 ' + (job?.processed ?? 0) + '/' + (job?.total ?? '?') + '（' + pct + '%）' + etaText;
}

function buildValidateDetail(res: ValidateSummary): string {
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

function showValidateSummary(text: string): void {
  const el = document.getElementById('reviewValidateSummary');
  if (!el) return;
  el.textContent = text + '（' + new Date().toLocaleString() + '）';
  el.style.display = '';
}

function bindBatchActions(ctx: AppContext, pageEntries: Record<string, unknown>[]): void {
  const entries = pageEntries.map((r) => ({ taskId: r.task_id, idx: r.idx }));
  for (const action of BATCH_ACTIONS) {
    const btn = document.getElementById(action.buttonId) as HTMLButtonElement | null;
    if (!btn) continue;
    btn.disabled = !pageEntries.length;
    btn.onclick = async () => {
      if (!pageEntries.length) return;
      const forceManual = action.endpoint === '/ledger/batch-retranslate'
        && !!(document.getElementById('reviewIncludeManual') as HTMLInputElement | null)?.checked;
      if (forceManual && !confirm('已勾选「含人工词条」：将强制包含人工确认或人工保留的词条并设为需重译，是否继续？')) return;
      if (!confirm(action.confirmText(pageEntries.length) + (forceManual ? '（含人工词条）' : ''))) return;
      btn.disabled = true;
      try {
        const payload: Record<string, unknown> = { entries };
        if (action.endpoint === '/ledger/batch-retranslate') payload.includeManual = forceManual;
        const res = await postJson(action.endpoint, payload);
        const affected = Number((res && res.affected) ?? pageEntries.length);
        const skippedManual = Number((res && res.skippedManual) ?? 0);
        showToast(action.successText(affected) + (skippedManual > 0 ? `，跳过人工词条 ${skippedManual} 条` : ''), 'ok');
        if (action.endpoint === '/ledger/batch-retranslate' && skippedManual > 0 && !forceManual
          && confirm(`已跳过 ${skippedManual} 条人工词条；是否强制包含这些人工词条并再次设为需重译？`)) {
          try {
            const forced = await postJson(action.endpoint, { entries, includeManual: true });
            const fSkipped = Number((forced && forced.skippedManual) ?? 0);
            showToast(action.successText(Number((forced && forced.affected) ?? 0)) + (fSkipped > 0 ? `，仍跳过人工词条 ${fSkipped} 条` : ''), 'ok');
          } catch {
            showToast('强制包含人工词条失败', 'error');
          }
        }
      } catch {
        showToast(action.failToast, 'error');
      }
      ctx.loadReview();
      ctx.loadRetranslate();
    };
  }
}

function bindValidateActions(ctx: AppContext, tid: string): void {
  const validateCancelBtn = document.getElementById('reviewValidateCancelBtn') as HTMLButtonElement | null;
  let activeValidateJobId: string | null = null;
  if (validateCancelBtn) {
    validateCancelBtn.onclick = async () => {
      if (!activeValidateJobId) return;
      if (!confirm('取消正在运行的全量校验？已校验词条的结果保留，未校验部分不变。')) return;
      try {
        await api('/ledger/validate-all/' + encodeURIComponent(activeValidateJobId) + '/cancel', { method: 'POST' });
        showToast('已请求取消校验', 'ok');
      } catch {
        showToast('取消校验失败', 'error');
      }
    };
    if (!tid) validateCancelBtn.style.display = 'none';
  }
  const validateBtn = document.getElementById('reviewValidateBtn') as HTMLButtonElement | null;
  if (!validateBtn) return;
  validateBtn.disabled = !tid;
  validateBtn.onclick = async () => {
    if (!tid) return;
    if (!confirm('将对当前任务全部词条执行全量校验（人工调整到最终状态的词条除外；未过检查的词条将设为需重译，复检通过的需重译词条恢复为翻译完成）；同时审校并纠正误保留原文、误判为无需翻译或误跳过的词条？')) return;
    validateBtn.disabled = true;
    const origLabel = validateBtn.textContent;
    try {
      const start = await postJson('/ledger/validate-all', { taskId: tid, async: true });
      const jobId = start?.jobId;
      activeValidateJobId = jobId ?? null;
      if (validateCancelBtn) validateCancelBtn.style.display = '';
      if (start?.error && !jobId) throw new Error(String(start.error));
      let res: ValidateSummary | null = start?.summary ?? null;
      for (let i = 0; i < 1200 && !res; i++) {
        const job = await api('/ledger/validate-all/' + encodeURIComponent(String(jobId))) as ValidateJob | null;
        if (job?.error && !job?.status) throw new Error(String(job.error));
        if (job?.status === 'done') {
          res = job.summary ?? null;
          break;
        }
        if (job?.status === 'failed') throw new Error(String(job?.error || '校验失败'));
        if (job?.status === 'cancelled') throw new Error('校验已取消');
        validateBtn.textContent = formatValidateProgress(job);
        await new Promise((resolve) => setTimeout(resolve, 1500));
      }
      if (!res) {
        showToast('全量校验仍在后台运行，可稍后刷新查看结果', 'error');
      } else {
        showValidateSummary(buildValidateDetail(res));
        showToast('校验完成，详情见下方汇总', 'ok');
      }
    } catch (e) {
      const failText = '全量校验失败：' + errorMessage(e);
      showValidateSummary(failText);
      showToast(failText, 'error');
    } finally {
      validateBtn.disabled = false;
      validateBtn.textContent = origLabel;
      activeValidateJobId = null;
      if (validateCancelBtn) validateCancelBtn.style.display = 'none';
    }
    ctx.loadReview();
    ctx.loadRetranslate();
  };
}

function bindTaskControls(ctx: AppContext, tid: string, curTaskStatus: unknown): void {
  const runBtn = document.getElementById('reviewRunBtn') as HTMLButtonElement | null;
  const pauseBtn = document.getElementById('reviewPauseBtn') as HTMLButtonElement | null;
  const retryBtn = document.getElementById('reviewRetryFailedBtn') as HTMLButtonElement | null;
  if (runBtn) {
    runBtn.disabled = !tid || RUN_DISABLED_STATUSES.includes(String(curTaskStatus ?? ''));
    runBtn.onclick = async () => {
      if (!tid) return;
      runBtn.disabled = true;
      try {
        const r = await runTask(tid);
        if (r && r.error === 'importing') showToast('任务正在导入，请等待导入完成后再开始翻译', 'error');
        else if (r && r.error) showToast('启动失败：' + (r.message || r.error), 'error');
        else showToast('已开始翻译', 'ok');
      } catch (e) {
        showToast('启动失败：' + errorMessage(e), 'error');
      }
      ctx.loadReview();
      ctx.loadRetranslate();
    };
  }
  if (pauseBtn) {
    pauseBtn.disabled = !tid || !PAUSE_ENABLED_STATUSES.includes(String(curTaskStatus ?? ''));
    pauseBtn.onclick = async () => {
      if (!tid) return;
      await postJson('/tasks/' + encodeURIComponent(String(tid)) + '/pause', {}).catch(() => {});
      showToast('已暂停', 'ok');
      ctx.loadReview();
      ctx.loadRetranslate();
    };
  }
  if (retryBtn) {
    retryBtn.disabled = !tid || String(curTaskStatus ?? '') !== 'failed';
    retryBtn.onclick = async () => {
      if (!tid) return;
      retryBtn.disabled = true;
      try {
        const rf = await postJson('/tasks/' + encodeURIComponent(String(tid)) + '/retry-failed', {});
        if (rf && rf.error === 'importing') {
          showToast('任务正在导入，请等待导入完成后再操作', 'error');
          ctx.loadReview();
          return;
        }
        if (rf && rf.error) {
          showToast('重试失败：' + (rf.message || rf.error), 'error');
          ctx.loadReview();
          return;
        }
        const rr = await runTask(tid);
        if (rr && rr.error === 'importing') showToast('任务正在导入，请等待导入完成后再运行', 'error');
        else if (rr && rr.error) showToast('启动失败：' + (rr.message || rr.error), 'error');
        else {
          state.notifyTaskId = String(tid);
          state.notifyKind = '重试';
          showToast('已开始重试翻译失败词条', 'ok');
        }
      } catch (e) {
        showToast('操作失败：' + errorMessage(e), 'error');
      }
      ctx.loadReview();
      ctx.loadRetranslate();
    };
  }
}

async function handleRowAction(ctx: AppContext, button: HTMLButtonElement, action: string, tid: string | undefined, idx: string | undefined): Promise<void> {
  switch (action) {
    case 'mark': {
      try {
        await postJson(ledgerEntryPath(tid, idx, 'retranslate'), { retranslate: true });
        showToast('已设为需重译', 'ok');
      } catch {
        showToast('设为需重译失败，请稍后重试', 'error');
      }
      ctx.loadReview();
      ctx.loadRetranslate();
      return;
    }
    case 'unmark': {
      try {
        await postJson(ledgerEntryPath(tid, idx, 'retranslate'), { retranslate: false });
        showToast('已设为翻译完成', 'ok');
      } catch {
        showToast('操作失败，请稍后重试', 'error');
      }
      ctx.loadReview();
      ctx.loadRetranslate();
      return;
    }
    case 'mark-no-translation': {
      if (!confirm('该词条当前为「无需翻译」。强制重译会将其设为需重译并加入队列；若仍命中代码、数字等跳过规则，全量校验可能再次判回无需翻译，确定？')) return;
      try {
        const r = await postJson(ledgerEntryPath(tid, idx, 'retranslate'), { retranslate: true, includeNoTranslation: true }) as { changed?: number } | null;
        const changed = Number(r?.changed ?? 0);
        showToast(changed > 0 ? '已设为需重译' : '词条状态已变化，未修改', changed > 0 ? 'ok' : 'error');
      } catch {
        showToast('操作失败，请稍后重试', 'error');
      }
      ctx.loadReview();
      ctx.loadRetranslate();
      return;
    }
    case 'manual-target': {
      const text = prompt('请输入译文：');
      if (text === null) return;
      if (!text.trim()) {
        showToast('译文不能为空', 'error');
        return;
      }
      try {
        await postJson(ledgerEntryPath(tid, idx, 'apply-translation'), { text });
        showToast('译文已保存', 'ok');
      } catch {
        showToast('保存失败，请稍后重试', 'error');
      }
      ctx.loadReview();
      ctx.loadRetranslate();
      return;
    }
    case 'manual-translate': {
      button.disabled = true;
      button.textContent = '翻译中…';
      try {
        const r = await postJson(ledgerEntryPath(tid, idx, 'translate-candidates'), {});
        const cands = (r && Array.isArray(r.candidates)) ? r.candidates as Array<Record<string, unknown>> : [];
        const missing = (r && Array.isArray(r.missingNodes)) ? r.missingNodes : [];
        if (missing.length) {
          showToast('翻译节点未全部返回有效译文，缺失的翻译节点：' + missing.join('、') + '（词条未修改）', 'error');
          ctx.loadReview();
          return;
        }
        if (!cands.length) {
          showToast('无可用翻译候选（词条未修改）', 'error');
          ctx.loadReview();
          return;
        }
        const lines = cands.map((c, i) => (i + 1) + '. [' + c.nodeId + '] ' + c.text);
        const pick = prompt('请选择译文（输入序号，取消则不修改）：\n' + lines.join('\n'));
        if (pick === null || !pick.trim()) {
          showToast('已取消，未修改词条', 'ok');
          ctx.loadReview();
          return;
        }
        const n = parseInt(pick, 10);
        if (!Number.isFinite(n) || n < 1 || n > cands.length) {
          showToast('序号无效，未修改词条', 'error');
          ctx.loadReview();
          return;
        }
        const chosen = cands[n - 1];
        await postJson(ledgerEntryPath(tid, idx, 'apply-translation'), { text: chosen.text, nodeId: chosen.nodeId });
        showToast('已采用翻译节点 ' + chosen.nodeId + ' 的译文', 'ok');
      } catch (e) {
        showToast('翻译失败：' + errorMessage(e), 'error');
      }
      ctx.loadReview();
      ctx.loadRetranslate();
      return;
    }
    case 'keep-original': {
      try {
        const r = await postJson(ledgerEntryPath(tid, idx, 'retranslate'), { keepOriginal: true });
        if (r && r.error) throw new Error(String(r.error));
        showToast(r && r.backupSaved ? '已保留原文（旧译文已备份，可用「找回旧译文」恢复）' : '已保留原文', 'ok');
      } catch {
        showToast('保留原文失败，请稍后重试', 'error');
      }
      ctx.loadReview();
      ctx.loadRetranslate();
      return;
    }
    case 'restore-backup': {
      const backup = button.title || '';
      const preview = backup.length > 200 ? backup.slice(0, 200) + '…' : backup;
      if (!confirm('找回旧译文并覆盖当前译文？' + (preview ? '\n\n旧译文：' + preview : ''))) return;
      try {
        const r = await postJson(ledgerEntryPath(tid, idx, 'restore-backup'), {});
        if (r && r.error) throw new Error(String(r.error));
        showToast('已找回旧译文', 'ok');
      } catch (e) {
        showToast('找回失败：' + errorMessage(e), 'error');
      }
      ctx.loadReview();
      ctx.loadRetranslate();
      return;
    }
    default:
      return;
  }
}

function renderReviewRows(ctx: AppContext, tbody: HTMLElement, pageEntries: Record<string, unknown>[]): void {
  pageEntries.forEach((r) => {
    const tr = document.createElement('tr');
    const st = reviewStatusOf(r);
    const failType = (r.error && st === 'failed') ? failureTypeZh(r.error) : '';
    const nrReason = st === 'needs_retranslate' ? retranslateReasonZh(r.state_reason) : '';
    const label = st === 'failed' && failType ? `${reviewStatusZh(st)}（${failType}）` : nrReason ? `${reviewStatusZh(st)}（${nrReason}）` : reviewStatusZh(st);
    const canMark = st !== 'no_translation' && st !== 'untranslated';
    const canKeepOriginal = st !== 'no_translation';
    const manualBadge = (String(r.origin || '') === 'manual' || String(r.state_reason || '') === 'manual_keep') ? ' <span class="manual-badge" title="人工来源或人工选择，不参与自动校验与术语联动">人工</span>' : '';
    const backupTarget = r.backup_target != null ? String(r.backup_target) : '';
    const backupBtn = backupTarget ? ` <button data-action="restore-backup" data-task="${esc(r.task_id)}" data-idx="${esc(r.idx)}" title="${esc(backupTarget)}">找回旧译文</button>` : '';
    tr.innerHTML = `<td>${esc(r.idx)}</td><td class="cell-wrap">${esc(r.source || '-')}</td><td class="cell-wrap">${esc(r.target || '-')}</td><td>${statusBadge(st, label)}${manualBadge}</td>
      <td>
        ${canKeepOriginal ? `<button data-action="keep-original" data-task="${esc(r.task_id)}" data-idx="${esc(r.idx)}">保留原文</button>` : ''}
        ${backupBtn}
        ${canMark ? `<button data-action="mark" data-task="${esc(r.task_id)}" data-idx="${esc(r.idx)}" ${st !== 'needs_retranslate' ? '' : 'disabled'}>设为需重译</button>` : ''}
        <button data-action="unmark" data-task="${esc(r.task_id)}" data-idx="${esc(r.idx)}" ${canMark ? '' : 'disabled'}>设为翻译完成</button>
        ${st === 'no_translation' ? `<button data-action="manual-translate" data-task="${esc(r.task_id)}" data-idx="${esc(r.idx)}">翻译</button> <button data-action="manual-target" data-task="${esc(r.task_id)}" data-idx="${esc(r.idx)}">修改译文</button> <button data-action="mark-no-translation" data-task="${esc(r.task_id)}" data-idx="${esc(r.idx)}">设为需重译</button>` : ''}
      </td>`;
    tbody.appendChild(tr);
  });
  if (pageEntries.length === 0) {
    const tr = document.createElement('tr');
    tr.innerHTML = '<td colspan="5"><span class="empty-note">暂无符合条件的词条</span></td>';
    tbody.appendChild(tr);
  }
  tbody.onclick = (event) => {
    const target = event.target;
    if (!(target instanceof Element)) return;
    const btn = target.closest('button[data-action]') as HTMLButtonElement | null;
    if (!btn || !tbody.contains(btn)) return;
    void handleRowAction(ctx, btn, btn.dataset.action || '', btn.dataset.task, btn.dataset.idx);
  };
}

function renderReviewSummary(serverCounts: Record<string, number> | null, summaryRows: Record<string, unknown>[]): void {
  const summary = document.getElementById('reviewSummary');
  if (!summary) return;
  const counts: Record<string, number> = { untranslated: 0, translated: 0, needs_retranslate: 0, retranslated: 0, no_translation: 0, kept_original: 0, failed: 0 };
  let totalAll = 0;
  if (serverCounts) {
    for (const [k, v] of Object.entries(serverCounts)) {
      if (k in counts) counts[k] = Number(v) || 0;
      totalAll += Number(v) || 0;
    }
  } else {
    summaryRows.forEach((r) => {
      const st = reviewStatusOf(r);
      counts[st] = (counts[st] || 0) + 1;
    });
    totalAll = summaryRows.length;
  }
  const parts = [
    ['no_translation', '无需翻译'], ['untranslated', '未翻译'], ['translated', '翻译完成'], ['needs_retranslate', '需重译'], ['retranslated', '待选择'], ['kept_original', '保留原文'], ['failed', '翻译失败'],
  ].map(([k, label]) => ({ k, label, n: counts[k] || 0 }));
  const shown = parts.filter((p) => p.n > 0 || p.k === 'no_translation');
  summary.textContent = `共 ${totalAll} 条` + (shown.length ? ' · ' + shown.map((p) => `${p.label} ${p.n}`).join(' · ') : '');
}

export async function loadReview(ctx: AppContext, taskId: unknown) {
  const sel = document.getElementById('reviewTaskSelect') as HTMLSelectElement;
  const { tasks, tid } = await loadTaskSelect(sel, taskId);
  if (!tid) {
    const tbody = document.getElementById('reviewBody') as HTMLElement;
    tbody.innerHTML = '<tr><td colspan="5"><span class="empty-note">暂无可用任务，请先导入或恢复任务</span></td></tr>';
    const pagerEl = document.getElementById('reviewPager');
    if (pagerEl) pagerEl.innerHTML = '';
    const summaryEl = document.getElementById('reviewSummary');
    if (summaryEl) summaryEl.textContent = '暂无可用任务';
    bindBatchActions(ctx, []);
    bindValidateActions(ctx, '');
    bindTaskControls(ctx, '', undefined);
    return;
  }
  const statusFilter = (document.getElementById('reviewStatusFilter') as HTMLSelectElement).value;
  // 双框 AND 过滤：原文框只匹配原文、译文框只匹配译文，空框不过滤；正则模式区分大小写，非正则保持小写包含
  const srcKw = (document.getElementById('reviewSourceKeyword') as HTMLInputElement | null)?.value || '';
  const tgtKw = (document.getElementById('reviewTargetKeyword') as HTMLInputElement | null)?.value || '';
  const useRegex = !!(document.getElementById('reviewRegex') as HTMLInputElement | null)?.checked;
  let srcRe: RegExp | null = null;
  let tgtRe: RegExp | null = null;
  if (useRegex) {
    try {
      if (srcKw) srcRe = new RegExp(srcKw);
      if (tgtKw) tgtRe = new RegExp(tgtKw);
    } catch (e) {
      showToast('正则表达式无效：' + (e instanceof Error ? e.message : String(e)), 'error');
      return;
    }
  }
  const srcNeedle = srcKw.trim().toLowerCase();
  const tgtNeedle = tgtKw.trim().toLowerCase();
  const pg0 = state.pageState.review;
  const reviewPs0 = pageSizeFor('review');
  const params = new URLSearchParams({ paged: '1', page: String(pg0), pageSize: String(reviewPs0) });
  if (tid) params.set('taskId', String(tid));
  if (statusFilter !== 'all') params.set('status', statusFilter);
  if (useRegex) params.set('regex', '1');
  if (srcKw.trim()) params.set('sourceKeyword', srcKw.trim());
  if (tgtKw.trim()) params.set('targetKeyword', tgtKw.trim());
  const data = await api('/ledger?' + params.toString()).catch(() => null);
  const tbody = document.getElementById('reviewBody') as HTMLElement;
  tbody.innerHTML = '';
  let pageEntries: Record<string, unknown>[] = [];
  let totalFiltered = 0;
  let serverCounts: Record<string, number> | null = null;
  let summaryRows: Record<string, unknown>[] = [];
  if (data && !Array.isArray(data) && Array.isArray(data.rows)) {
    totalFiltered = Number(data.total || 0);
    serverCounts = (data.counts && typeof data.counts === 'object') ? data.counts as Record<string, number> : null;
    const maxPage = Math.max(1, Math.ceil(totalFiltered / reviewPs0));
    if (pg0 > maxPage && totalFiltered > 0) {
      state.pageState.review = maxPage;
      return ctx.loadReview();
    }
    pageEntries = data.rows as Record<string, unknown>[];
  } else {
    // 旧后端回退：整表拉取后前端过滤（新后端恒走 paged 分支，此支仅作版本错配兜底）
    const rows = (Array.isArray(data) ? data : []) as Record<string, unknown>[];
    summaryRows = rows;
    const filtered = rows.filter((r) => {
      const st = reviewStatusOf(r);
      if (statusFilter === 'all') return true;
      return st === statusFilter;
    }).filter((r) => {
      const source = String(r.source || '');
      const target = String(r.target || '');
      if (srcRe ? !srcRe.test(source) : (srcNeedle && !source.toLowerCase().includes(srcNeedle))) return false;
      if (tgtRe ? !tgtRe.test(target) : (tgtNeedle && !target.toLowerCase().includes(tgtNeedle))) return false;
      return true;
    });
    totalFiltered = filtered.length;
    const start = (pg0 - 1) * reviewPs0;
    pageEntries = filtered.slice(start, start + reviewPs0);
  }
  const pg = state.pageState.review;
  const curTaskStatus = tasks.find((t) => String(t.id) === String(tid))?.status;
  bindBatchActions(ctx, pageEntries);
  bindValidateActions(ctx, tid);
  bindTaskControls(ctx, tid, curTaskStatus);
  renderReviewRows(ctx, tbody, pageEntries);
  pager('reviewPager', totalFiltered, pg, (p: number) => {
    state.pageState.review = p;
    ctx.loadReview();
  }, pageSizeFor('review'), 'review');
  renderReviewSummary(serverCounts, summaryRows);
}
