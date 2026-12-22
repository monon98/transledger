import { state, pageSizeFor } from '../state';
import { api } from '../api';
import { esc, reviewStatusOf, reviewStatusZh, statusBadge, failureTypeZh } from '../utils';
import { showToast, pager } from '../ui';
import { errorMessage, ledgerEntryPath, loadTaskSelect, postJson, retranslateReasonZh, runTask } from './ledger-shared';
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
} from '../view/review-state';
import type { ReviewValidateJob, ReviewValidateSummary } from '../view/review-state';

interface ReviewFilters {
  status: string;
  source: string;
  target: string;
  regex: boolean;
  srcRe: RegExp | null;
  tgtRe: RegExp | null;
  srcNeedle: string;
  tgtNeedle: string;
}

interface ValidateRecord {
  text: string;
  kind: 'ok' | 'error' | 'muted';
}

interface ValidateWatch {
  jobId: string;
  taskId: string;
  lastJob: ReviewValidateJob | null;
  error: string | null;
  cancelRequested: boolean;
  polling: boolean;
}

interface EditCandidate {
  nodeId: string;
  text: string;
}

interface EditState {
  ctx: AppContext;
  tid: string;
  idx: string;
  source: string;
  originalText: string;
  currentText: string;
  mode: 'edit' | 'candidates';
  candidates: EditCandidate[];
  missingNodes: string[];
  dirty: boolean;
  applying: boolean;
  returnFocus: HTMLElement | null;
}

const RUN_DISABLED_STATUSES = ['running', 'importing', 'done', 'cancelled', 'failed', 'pending_delete'];
const PAUSE_ENABLED_STATUSES = ['running', 'importing', 'pending'];
const REFRESH_MS = 5000;

// 审校页请求与交互状态只在路由激活时生效；空值表示页面处于后台。
let activeCtx: AppContext | null = null;
let requestSeq = 0;
let currentAbort: AbortController | null = null;
let refreshTimer: ReturnType<typeof setTimeout> | null = null;
let renderedTid = '';
let renderedRows: Record<string, unknown>[] = [];
let lastSummaryText = '';
let pendingTaskId: unknown = undefined;
let appliedFilters: ReviewFilters | null = null;
let dialogInitialized = false;
let editState: EditState | null = null;
let candidateAbort: AbortController | null = null;
let validateWatch: ValidateWatch | null = null;
let validatePollToken = 0;
const validateRecords = new Map<string, ValidateRecord>();

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function clearRefreshTimer(): void {
  if (refreshTimer !== null) {
    clearTimeout(refreshTimer);
    refreshTimer = null;
  }
}

function cancelCandidateLookup(): void {
  if (candidateAbort) {
    candidateAbort.abort();
    candidateAbort = null;
  }
}

function setReviewAlert(message: string | null): void {
  const box = document.getElementById('reviewAlert');
  const text = document.getElementById('reviewAlertText');
  if (box) box.hidden = !message;
  if (text) text.textContent = message || '';
}

function setReviewSummary(message: string): void {
  lastSummaryText = message;
  const el = document.getElementById('reviewSummary');
  if (el) el.textContent = message;
}

function clearReviewPager(): void {
  const el = document.getElementById('reviewPager');
  if (el) el.innerHTML = '';
}

function setReviewBodyMessage(text: string): void {
  const tbody = document.getElementById('reviewBody');
  if (tbody) tbody.innerHTML = '<tr><td colspan="5"><span class="empty-note">' + esc(text) + '</span></td></tr>';
}

function selectedTid(): string {
  return (document.getElementById('reviewTaskSelect') as HTMLSelectElement | null)?.value || '';
}

function currentSelectedTask(tasks: Record<string, unknown>[], tid: string): Record<string, unknown> | undefined {
  return tasks.find((t) => String(t.id) === String(tid));
}

function readFiltersFromDom(): ReviewFilters | { error: string } {
  const statusFilter = (document.getElementById('reviewStatusFilter') as HTMLSelectElement | null)?.value || 'all';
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
      return { error: '正则表达式无效：' + (e instanceof Error ? e.message : String(e)) };
    }
  }
  return {
    status: statusFilter,
    source: srcKw.trim(),
    target: tgtKw.trim(),
    regex: useRegex,
    srcRe,
    tgtRe,
    srcNeedle: srcKw.trim().toLowerCase(),
    tgtNeedle: tgtKw.trim().toLowerCase(),
  };
}

function buildQuery(tid: string, filters: ReviewFilters, page: number, pageSize: number): string {
  const params = new URLSearchParams({ paged: '1', page: String(Math.max(1, page)), pageSize: String(pageSize) });
  if (tid) params.set('taskId', String(tid));
  if (filters.status !== 'all') params.set('status', filters.status);
  if (filters.regex) params.set('regex', '1');
  if (filters.source) params.set('sourceKeyword', filters.source);
  if (filters.target) params.set('targetKeyword', filters.target);
  return params.toString();
}

function matchesLegacyFilters(row: Record<string, unknown>, filters: ReviewFilters): boolean {
  if (filters.status !== 'all' && reviewStatusOf(row) !== filters.status) return false;
  const source = String(row.source || '');
  const target = String(row.target || '');
  if (filters.srcRe ? !filters.srcRe.test(source) : (filters.srcNeedle && !source.toLowerCase().includes(filters.srcNeedle))) return false;
  if (filters.tgtRe ? !filters.tgtRe.test(target) : (filters.tgtNeedle && !target.toLowerCase().includes(filters.tgtNeedle))) return false;
  return true;
}

function filterSnapshot(): ReviewFilters {
  return {
    status: 'all', source: '', target: '', regex: false, srcRe: null, tgtRe: null, srcNeedle: '', tgtNeedle: '',
  };
}

export function scheduleReviewRefresh(delay = 150): void {
  if (!activeCtx) return;
  if (refreshTimer !== null) return;
  refreshTimer = setTimeout(() => {
    refreshTimer = null;
    if (!activeCtx) return;
    if (editState?.dirty) {
      scheduleReviewRefresh(REFRESH_MS);
      return;
    }
    void loadReview(activeCtx, undefined, { readDom: false, background: true });
  }, delay);
}

function validateJobLabel(watch: ValidateWatch): string {
  const job = watch.lastJob;
  if (watch.cancelRequested) return '正在取消任务 ' + watch.taskId + ' 的全量校验…';
  const text = job ? formatValidateProgress(job) : '全量校验中…';
  return '任务 ' + watch.taskId + ' · ' + text;
}

function renderValidateSummary(tid: string): void {
  if (!activeCtx) return;
  const el = document.getElementById('reviewValidateSummary');
  if (!el) return;
  let text = '';
  let kind: ValidateRecord['kind'] = 'muted';
  if (validateWatch) {
    if (validateWatch.error) {
      text = '任务 ' + validateWatch.taskId + ' · ' + validateWatch.error;
      kind = 'error';
    } else {
      text = validateJobLabel(validateWatch);
      kind = 'muted';
    }
  } else if (tid && validateRecords.has(tid)) {
    const rec = validateRecords.get(tid)!;
    text = rec.text;
    kind = rec.kind;
  }
  el.style.display = text ? '' : 'none';
  el.className = 'review-validate-summary' + (kind === 'error' ? ' is-error' : kind === 'ok' ? ' is-ok' : '');
  el.textContent = text;
  el.setAttribute('role', kind === 'error' ? 'alert' : 'status');
  const retryRow = document.getElementById('reviewValidateRetryRow');
  if (retryRow) retryRow.hidden = !validateWatch?.error;
}

function updateValidateControls(tid: string): void {
  const validateBtn = document.getElementById('reviewValidateBtn') as HTMLButtonElement | null;
  const cancelBtn = document.getElementById('reviewValidateCancelBtn') as HTMLButtonElement | null;
  const running = !!validateWatch;
  if (validateBtn) validateBtn.disabled = !tid || running || !activeCtx;
  if (cancelBtn) {
    cancelBtn.style.display = running ? '' : 'none';
    cancelBtn.disabled = !running || !!validateWatch?.cancelRequested || !activeCtx;
  }
}

function recordValidateResult(taskId: string, text: string, kind: ValidateRecord['kind']): void {
  if (taskId) validateRecords.set(taskId, { text, kind });
  if (activeCtx) {
    renderValidateSummary(selectedTid() || taskId);
    updateValidateControls(selectedTid());
  }
}

function finishValidateWatch(watch: ValidateWatch, job: ReviewValidateJob): void {
  if (validateWatch !== watch) return;
  validateWatch = null;
  const taskId = job.taskId || watch.taskId;
  if (job.status === 'done') {
    const text = '任务 ' + taskId + ' · ' + buildValidateDetail((job.summary || {}) as ReviewValidateSummary);
    recordValidateResult(taskId, text, 'ok');
    if (activeCtx) {
      showToast('全量校验完成，结果已更新', 'ok');
      scheduleReviewRefresh(0);
    }
  } else if (job.status === 'cancelled') {
    recordValidateResult(taskId, '任务 ' + taskId + ' · 全量校验已取消；已校验结果保留，未校验部分不变', 'muted');
    if (activeCtx) showToast('全量校验已取消', 'ok');
  } else {
    recordValidateResult(taskId, '任务 ' + taskId + ' · 全量校验失败：' + (job.error || '未知错误'), 'error');
    if (activeCtx) showToast('全量校验失败：' + (job.error || '未知错误'), 'error');
  }
}

async function pollValidateWatch(watch: ValidateWatch, token: number): Promise<void> {
  try {
    while (validateWatch === watch && validatePollToken === token && watch.polling && activeCtx !== null) {
      let raw: unknown;
      try {
        raw = await api('/ledger/validate-all/' + encodeURIComponent(watch.jobId), { timeoutMs: 12000 });
      } catch (e) {
        if (validateWatch !== watch) return;
        if (activeCtx) {
          watch.error = '校验进度获取失败：' + errorMessage(e);
          renderValidateSummary(selectedTid());
          updateValidateControls(selectedTid());
        }
        return;
      }
      if (validateWatch !== watch) return;
      const job = parseValidateJob(raw);
      if (!job) {
        if (activeCtx) {
          watch.error = '校验进度响应格式异常，请重试获取进度';
          renderValidateSummary(selectedTid());
          updateValidateControls(selectedTid());
        }
        return;
      }
      watch.lastJob = job;
      watch.error = null;
      if (job.status !== 'running') {
        finishValidateWatch(watch, job);
        return;
      }
      if (activeCtx) {
        renderValidateSummary(selectedTid());
        updateValidateControls(selectedTid());
      }
      await sleep(1500);
    }
  } finally {
    if (validateWatch === watch && token === validatePollToken) {
      watch.polling = false;
      if (activeCtx) updateValidateControls(selectedTid());
    }
  }
}

function resumeValidatePolling(): void {
  const watch = validateWatch;
  if (!watch || watch.polling || !activeCtx) return;
  watch.polling = true;
  const token = ++validatePollToken;
  void pollValidateWatch(watch, token);
}

function bindValidateActions(ctx: AppContext, tid: string): void {
  updateValidateControls(tid);
  const validateBtn = document.getElementById('reviewValidateBtn') as HTMLButtonElement | null;
  if (validateBtn) {
    validateBtn.onclick = async () => {
      const taskId = selectedTid();
      if (!taskId || validateWatch) return;
      if (!confirm('将对当前任务全部词条执行全量校验（人工调整到最终状态的词条除外；未过检查的词条将设为需重译，复检通过的需重译词条恢复为翻译完成）；同时审校并纠正误保留原文、误判为无需翻译或误跳过的词条？')) return;
      validateBtn.disabled = true;
      try {
        const start = await postJson('/ledger/validate-all', { taskId, async: true });
        const started = parseValidateJob(start);
        if (!started) {
          const detail = start && typeof start === 'object' && start.error ? String(start.error) : '服务端未返回校验任务信息';
          recordValidateResult(taskId, '任务 ' + taskId + ' · 启动全量校验失败：' + detail, 'error');
          showToast('启动全量校验失败：' + detail, 'error');
          return;
        }
        if (started.status !== 'running') {
          const watch: ValidateWatch = { jobId: started.jobId, taskId: started.taskId || taskId, lastJob: started, error: null, cancelRequested: false, polling: false };
          validateWatch = watch;
          finishValidateWatch(watch, started);
          return;
        }
        validateWatch = { jobId: started.jobId, taskId: started.taskId || taskId, lastJob: started, error: null, cancelRequested: false, polling: false };
        if (ctx === activeCtx) {
          renderValidateSummary(selectedTid());
          updateValidateControls(selectedTid());
          resumeValidatePolling();
        }
      } catch (e) {
        const text = '启动全量校验失败：' + errorMessage(e);
        recordValidateResult(taskId, '任务 ' + taskId + ' · ' + text, 'error');
        showToast(text, 'error');
      } finally {
        if (!activeCtx || ctx === activeCtx) updateValidateControls(selectedTid());
      }
    };
  }
  const cancelBtn = document.getElementById('reviewValidateCancelBtn') as HTMLButtonElement | null;
  if (cancelBtn) {
    cancelBtn.onclick = async () => {
      const watch = validateWatch;
      if (!watch || watch.cancelRequested) return;
      if (!confirm('取消正在运行的全量校验？已校验词条的结果保留，未校验部分不变。')) return;
      watch.cancelRequested = true;
      updateValidateControls(selectedTid());
      renderValidateSummary(selectedTid());
      try {
        const r = await postJson('/ledger/validate-all/' + encodeURIComponent(watch.jobId) + '/cancel', {});
        if (r && (r.error || r.ok === false)) throw new Error(String(r.error || r.message || '服务端拒绝取消'));
        showToast('已请求取消校验，等待后台停止', 'ok');
      } catch (e) {
        watch.cancelRequested = false;
        watch.error = '取消校验失败：' + errorMessage(e);
        if (activeCtx) {
          renderValidateSummary(selectedTid());
          updateValidateControls(selectedTid());
        }
        showToast(watch.error, 'error');
      }
    };
  }
}

async function refreshReviewViews(ctx: AppContext, tid: string): Promise<void> {
  if (!tid) return;
  await Promise.allSettled([
    loadReview(ctx, tid, { readDom: false, background: true }),
    Promise.resolve(ctx.loadRetranslate(tid)),
  ]);
}

async function bindTaskControls(ctx: AppContext, tid: string, curTaskStatus: unknown): Promise<void> {
  const runBtn = document.getElementById('reviewRunBtn') as HTMLButtonElement | null;
  const pauseBtn = document.getElementById('reviewPauseBtn') as HTMLButtonElement | null;
  const retryBtn = document.getElementById('reviewRetryFailedBtn') as HTMLButtonElement | null;
  const status = String(curTaskStatus ?? '');
  if (runBtn) {
    runBtn.disabled = !tid || RUN_DISABLED_STATUSES.includes(status);
    runBtn.onclick = async () => {
      const taskId = selectedTid();
      if (!taskId || runBtn.disabled) return;
      runBtn.disabled = true;
      try {
        const r = await runTask(taskId);
        if (r && r.error === 'importing') showToast('任务正在导入，请等待导入完成后再开始翻译', 'error');
        else if (r && (r.error || r.ok === false)) showToast('启动失败：' + (r.message || r.error || '服务端未确认启动'), 'error');
        else showToast('已开始翻译任务 ' + taskId + ' 的翻译队列（队列中的待处理词条均可能运行）', 'ok');
      } catch (e) {
        showToast('启动失败：' + errorMessage(e), 'error');
      } finally {
        if (activeCtx === ctx) await refreshReviewViews(ctx, selectedTid() || taskId);
      }
    };
  }
  if (pauseBtn) {
    pauseBtn.disabled = !tid || !PAUSE_ENABLED_STATUSES.includes(status);
    pauseBtn.onclick = async () => {
      const taskId = selectedTid();
      if (!taskId || pauseBtn.disabled) return;
      if (!confirm('确认暂停任务 ' + taskId + ' 的翻译？')) return;
      pauseBtn.disabled = true;
      try {
        const r = await postJson('/tasks/' + encodeURIComponent(taskId) + '/pause', {});
        if (r && (r.error || r.ok === false)) showToast('暂停失败：' + (r.message || r.error || '服务端未确认暂停'), 'error');
        else showToast('已暂停任务 ' + taskId, 'ok');
      } catch (e) {
        showToast('暂停失败：' + errorMessage(e), 'error');
      } finally {
        if (activeCtx === ctx) await refreshReviewViews(ctx, selectedTid() || taskId);
      }
    };
  }
  if (retryBtn) {
    retryBtn.disabled = !tid || status !== 'failed';
    retryBtn.onclick = async () => {
      const taskId = selectedTid();
      if (!taskId || retryBtn.disabled) return;
      retryBtn.disabled = true;
      try {
        const rf = await postJson('/tasks/' + encodeURIComponent(taskId) + '/retry-failed', {});
        if (rf && rf.error === 'importing') {
          showToast('任务正在导入，请等待导入完成后再操作', 'error');
          return;
        }
        if (rf && (rf.error || rf.ok === false)) {
          showToast('重试失败：' + (rf.message || rf.error || '服务端未确认重置失败词条'), 'error');
          return;
        }
        const rr = await runTask(taskId);
        if (rr && rr.error === 'importing') showToast('任务正在导入，请等待导入完成后再操作', 'error');
        else if (rr && (rr.error || rr.ok === false)) showToast('启动失败：' + (rr.message || rr.error || '服务端未确认启动'), 'error');
        else {
          state.notifyTaskId = taskId;
          state.notifyKind = '重试';
          showToast('已开始重试翻译失败词条', 'ok');
        }
      } catch (e) {
        showToast('操作失败：' + errorMessage(e), 'error');
      } finally {
        if (activeCtx === ctx) await refreshReviewViews(ctx, selectedTid() || taskId);
      }
    };
  }
}

function makeButton(label: string, action: string, tid: string, idx: unknown, opts: { title?: string; disabled?: boolean } = {}): string {
  const title = opts.title ? ` title="${esc(opts.title)}"` : '';
  return `<button type="button" class="small-btn" data-action="${esc(action)}" data-task="${esc(tid)}" data-idx="${esc(idx)}"${title}${opts.disabled ? ' disabled' : ''}>${esc(label)}</button>`;
}

function rowTargetHtml(row: Record<string, unknown>, st: string): string {
  if (st === 'retranslated') {
    return '<span class="note-faint">尚未采用候选译文（词条为“待选择”，当前不把原文回退显示为已译）</span>';
  }
  if (st === 'untranslated') return '<span class="note-faint">暂无译文</span>';
  if (st === 'needs_retranslate') return esc(String(row.target || '-')) + ' <span class="note-faint">（旧译文，仅参照）</span>';
  if (st === 'kept_original') return esc(String(row.target || row.source || '-')) + ' <span class="note-faint">（原文，已设为保留原文）</span>';
  return esc(String(row.target || '-'));
}

function rowActionsHtml(row: Record<string, unknown>, st: string, tid: string): string {
  const idx = row.idx;
  const hasBackup = row.backup_target != null && String(row.backup_target) !== '';
  const a = reviewRowActions(st, hasBackup);
  const buttons: string[] = [];
  if (a.edit) buttons.push(makeButton('修改译文', 'manual-target', tid, idx));
  if (a.candidates) buttons.push(makeButton('翻译', 'manual-translate', tid, idx, { title: '调用可用翻译节点生成候选，只有确认采用后才修改词条' }));
  if (a.unmark) buttons.push(makeButton('设为翻译完成', 'unmark', tid, idx));
  if (a.mark) buttons.push(makeButton('设为需重译', 'mark', tid, idx));
  if (a.markNoTranslation) buttons.push(makeButton('设为需重译', 'mark-no-translation', tid, idx, { title: '无需翻译词条强制重译；若仍命中跳过规则，校验可能再次判回无需翻译' }));
  if (a.keepOriginal) buttons.push(makeButton('保留原文', 'keep-original', tid, idx, { title: '译文回退为原文；有无可备份的旧译文或候选以服务端结果为准' }));
  if (a.backup) buttons.push(makeButton('找回旧译文', 'restore-backup', tid, idx, { title: String(row.backup_target) }));
  return buttons.join(' ');
}

function renderReviewRows(tbody: HTMLElement, rows: Record<string, unknown>[], tid: string): void {
  tbody.innerHTML = '';
  if (!rows.length) {
    tbody.innerHTML = '<tr><td colspan="5"><span class="empty-note">当前筛选条件下没有词条</span></td></tr>';
    return;
  }
  const frag = document.createDocumentFragment();
  rows.forEach((r) => {
    const st = reviewStatusOf(r);
    const rowTid = String(r.task_id ?? tid);
    const tr = document.createElement('tr');
    const failType = (r.error && st === 'failed') ? failureTypeZh(r.error) : '';
    const nrReason = st === 'needs_retranslate' ? retranslateReasonZh(r.state_reason) : '';
    const label = st === 'failed' && failType ? `${reviewStatusZh(st)}（${failType}）` : nrReason ? `${reviewStatusZh(st)}（${nrReason}）` : reviewStatusZh(st);
    const manualBadge = (String(r.origin || '') === 'manual' || String(r.state_reason || '') === 'manual_keep')
      ? ' <span class="manual-badge" title="人工来源或人工选择，不参与自动校验与术语联动">人工</span>'
      : '';
    tr.innerHTML = `<td>${esc(r.idx)}</td><td class="cell-wrap">${esc(r.source || '-')}</td><td class="cell-wrap">${rowTargetHtml(r, st)}</td><td>${statusBadge(st, label)}${manualBadge}</td><td class="review-actions-cell">${rowActionsHtml(r, st, rowTid)}</td>`;
    frag.appendChild(tr);
  });
  tbody.appendChild(frag);
  tbody.onclick = (event) => {
    const target = event.target;
    if (!(target instanceof Element)) return;
    const btn = target.closest('button[data-action]') as HTMLButtonElement | null;
    if (!btn || !tbody.contains(btn) || btn.disabled || !activeCtx) return;
    const ctx = activeCtx;
    void handleRowAction(ctx, btn, btn.dataset.action || '', btn.dataset.task, btn.dataset.idx);
  };
}

function bindBatchActions(ctx: AppContext, rows: Record<string, unknown>[], tid: string): void {
  const pageEntries = rows.map((r) => ({ taskId: String(r.task_id ?? tid), idx: r.idx }));
  const actions = [
    { buttonId: 'reviewMarkPageBtn', action: 'retranslate' as const, endpoint: '/ledger/batch-retranslate' },
    { buttonId: 'reviewKeepPageBtn', action: 'keep-original' as const, endpoint: '/ledger/batch-keep-original' },
    { buttonId: 'reviewTranslatedPageBtn', action: 'translated' as const, endpoint: '/ledger/batch-translated' },
  ];
  for (const item of actions) {
    const btn = document.getElementById(item.buttonId) as HTMLButtonElement | null;
    if (!btn) continue;
    btn.disabled = !tid || !pageEntries.length;
    btn.onclick = async () => {
      const taskId = selectedTid();
      const latestRows = renderedTid === taskId ? renderedRows : [];
      const entries = latestRows.map((r) => ({ taskId: String(r.task_id ?? taskId), idx: r.idx }));
      if (!taskId || !entries.length) {
        showToast('当前页没有可批量处理的词条', 'error');
        return;
      }
      const includeManualEl = document.getElementById('reviewIncludeManual') as HTMLInputElement | null;
      const forceManual = item.endpoint === '/ledger/batch-retranslate' && !!includeManualEl?.checked;
      let text = '';
      if (item.action === 'retranslate') {
        text = '将本页 ' + entries.length + ' 条词条设为需重译？' + (forceManual ? '\n已勾选“含人工词条”：人工确认、人工选择或人工保留的源状态词条也会被处理。' : '\n默认跳过人工词条；带旧译文的词条可能先生成备份，可在重译管理页找回旧译文。');
      } else if (item.action === 'keep-original') {
        text = '将本页 ' + entries.length + ' 条词条设为保留原文？\n译文将回退为原文。待选择候选版本会被清除；服务端先备份的最新一条候选/旧译文才可找回，没有备份时无法恢复。';
      } else {
        text = '将本页 ' + entries.length + ' 条词条设为翻译完成？\n仅“需重译”词条会生效；其他状态保持不变，空译文记录会按后端规则处理。';
      }
      if (!confirm(text)) return;
      if (ctx !== activeCtx) return;
      setBatchBusy();
      try {
        const payload: Record<string, unknown> = { entries };
        if (item.action === 'retranslate') payload.includeManual = forceManual;
        const out = reviewBatchOutcome(item.action, await postJson(item.endpoint, payload));
        showToast(out.message, out.ok ? 'ok' : 'error');
        if (item.action === 'retranslate' && out.skipped > 0 && !forceManual) {
          const manualCount = out.skipped;
          if (confirm(`已跳过 ${manualCount} 条人工词条；是否强制包含这些人工词条并再次设为需重译？`)) {
            const forced = reviewBatchOutcome('retranslate', await postJson(item.endpoint, { entries, includeManual: true }));
            showToast(forced.message, forced.ok ? 'ok' : 'error');
          }
        }
      } catch (e) {
        showToast('批量操作失败：' + errorMessage(e), 'error');
      } finally {
        if (activeCtx === ctx) {
          await refreshReviewViews(ctx, selectedTid() || taskId);
        }
      }
    };
  }
}

function setBatchBusy(): void {
  for (const id of ['reviewMarkPageBtn', 'reviewKeepPageBtn', 'reviewTranslatedPageBtn']) {
    const btn = document.getElementById(id) as HTMLButtonElement | null;
    if (btn) btn.disabled = true;
  }
}

function readCurrentTarget(row: Record<string, unknown>): string {
  return row.target == null ? '' : String(row.target);
}

function dialogEls() {
  return {
    box: document.getElementById('reviewEditDialog') as HTMLElement | null,
    title: document.getElementById('reviewEditTitle') as HTMLElement | null,
    textarea: document.getElementById('reviewEditText') as HTMLTextAreaElement | null,
    candidateBox: document.getElementById('reviewCandidateList') as HTMLElement | null,
    missing: document.getElementById('reviewCandidateMissing') as HTMLElement | null,
    error: document.getElementById('reviewEditError') as HTMLElement | null,
    save: document.getElementById('reviewEditSave') as HTMLButtonElement | null,
    cancel: document.getElementById('reviewEditCancel') as HTMLButtonElement | null,
  };
}

function setEditError(message: string | null): void {
  const el = dialogEls().error;
  if (!el) return;
  el.hidden = !message;
  el.textContent = message || '';
}

function closeEditDialog(force = false): void {
  const st = editState;
  if (st?.applying && !force) return;
  const box = dialogEls().box;
  if (box) box.hidden = true;
  editState = null;
  setEditError(null);
  if (!force && activeCtx) {
    clearRefreshTimer();
    scheduleReviewRefresh(0);
  }
  if (st?.returnFocus?.isConnected) st.returnFocus.focus();
}

function renderEditDialog(): void {
  const st = editState;
  const els = dialogEls();
  if (!st || !els.box) return;
  els.box.hidden = false;
  if (els.title) els.title.textContent = st.mode === 'edit' ? `修改译文 · 词条 #${st.idx}` : `选择翻译候选 · 词条 #${st.idx}`;
  if (els.textarea) {
    els.textarea.hidden = st.mode !== 'edit';
    els.textarea.disabled = st.applying;
    if (st.mode === 'edit' && els.textarea.value !== st.currentText) els.textarea.value = st.currentText;
    els.textarea.setAttribute('aria-label', '译文内容');
  }
  if (els.candidateBox) {
    els.candidateBox.hidden = st.mode !== 'candidates';
    if (st.mode === 'candidates') {
      els.candidateBox.innerHTML = '';
      st.candidates.forEach((c, i) => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'candidate-item';
        btn.disabled = st.applying;
        btn.dataset.candidate = String(i);
        btn.innerHTML = `<span class="candidate-node">${esc(c.nodeId)}</span><span class="candidate-text">${esc(c.text)}</span>`;
        els.candidateBox!.appendChild(btn);
      });
    }
  }
  if (els.missing) {
    els.missing.hidden = !st.missingNodes.length;
    els.missing.textContent = st.missingNodes.length ? '以下翻译节点未返回有效候选（未修改词条）：' + st.missingNodes.join('、') : '';
  }
  if (els.save) {
    els.save.hidden = st.mode !== 'edit';
    els.save.disabled = st.applying || !st.currentText.trim();
    els.save.textContent = st.applying ? '保存中…' : '保存译文';
  }
  if (els.cancel) {
    els.cancel.disabled = st.applying;
    els.cancel.textContent = st.mode === 'edit' ? '取消' : '不采用，关闭';
  }
  if (st.mode === 'edit' && document.activeElement !== els.textarea) els.textarea?.focus();
  if (st.mode === 'candidates' && !st.applying) (els.candidateBox?.querySelector('button') as HTMLButtonElement | null)?.focus();
}

function openEditDialog(ctx: AppContext, row: Record<string, unknown>, tid: string, idx: string): void {
  cancelCandidateLookup();
  const originalText = readCurrentTarget(row);
  const st: EditState = {
    ctx,
    tid,
    idx,
    source: String(row.source || ''),
    originalText,
    currentText: originalText,
    mode: 'edit',
    candidates: [],
    missingNodes: [],
    dirty: false,
    applying: false,
    returnFocus: document.activeElement instanceof HTMLElement ? document.activeElement : null,
  };
  editState = st;
  setEditError(null);
  renderEditDialog();
}

function openCandidatesDialog(ctx: AppContext, row: Record<string, unknown>, tid: string, idx: string, candidates: EditCandidate[], missing: string[], returnFocus: HTMLElement | null): void {
  editState = {
    ctx, tid, idx, source: String(row.source || ''), originalText: readCurrentTarget(row), currentText: readCurrentTarget(row), mode: 'candidates', candidates, missingNodes: missing,
    dirty: false, applying: false, returnFocus,
  };
  setEditError(null);
  renderEditDialog();
}

async function applyEdit(ctx: AppContext, st: EditState, text: string, nodeId?: string): Promise<void> {
  if (st.applying) return;
  st.applying = true;
  setEditError(null);
  renderEditDialog();
  try {
    const payload: Record<string, unknown> = { text };
    if (nodeId) payload.nodeId = nodeId;
    const raw = await postJson(ledgerEntryPath(st.tid, st.idx, 'apply-translation'), payload);
    const out = reviewActionOutcome('apply', raw);
    if (!out.ok) {
      st.applying = false;
      if (activeCtx === ctx && editState === st) {
        setEditError(out.message);
        renderEditDialog();
      }
      return;
    }
    st.applying = false;
    if (editState === st) closeEditDialog(true);
    if (activeCtx !== ctx) return;
    showToast(out.message, 'ok');
    await refreshReviewViews(ctx, st.tid);
  } catch (e) {
    st.applying = false;
    if (activeCtx === ctx && editState === st) {
      setEditError('保存译文失败：' + errorMessage(e));
      renderEditDialog();
    }
  }
}

function bindEditDialog(): void {
  if (dialogInitialized) return;
  dialogInitialized = true;
  const els = dialogEls();
  els.textarea?.addEventListener('input', () => {
    if (!editState) return;
    editState.currentText = els.textarea!.value;
    editState.dirty = editState.currentText !== editState.originalText;
    setEditError(null);
    if (els.save) els.save.disabled = editState.applying || !editState.currentText.trim();
    if (!editState.dirty && refreshTimer === null) scheduleReviewRefresh(REFRESH_MS);
  });
  els.save?.addEventListener('click', () => {
    const st = editState;
    if (!st || st.mode !== 'edit' || st.applying) return;
    const text = st.currentText.trim();
    if (!text) {
      setEditError('译文不能为空');
      return;
    }
    if (text === st.originalText) {
      setEditError('译文未变化，未提交保存');
      return;
    }
    void applyEdit(st.ctx, st, text);
  });
  els.cancel?.addEventListener('click', () => closeEditDialog());
  els.box?.addEventListener('click', (event) => {
    const st = editState;
    if (!st) return;
    const target = event.target;
    if (target === els.box) {
      if (!st.applying) closeEditDialog();
      return;
    }
    if (!(target instanceof Element)) return;
    const btn = target.closest('button[data-candidate]') as HTMLButtonElement | null;
    if (!btn || !els.candidateBox?.contains(btn) || st.applying) return;
    const candidate = st.candidates[Number(btn.dataset.candidate)];
    if (!candidate) return;
    if (!confirm('采用翻译节点 ' + candidate.nodeId + ' 的候选译文并覆盖当前译文？')) return;
    void applyEdit(st.ctx, st, candidate.text, candidate.nodeId);
  });
  els.box?.addEventListener('keydown', (event) => {
    const st = editState;
    if (!st) return;
    if (event.key === 'Escape' && !st.applying) {
      event.preventDefault();
      closeEditDialog();
    }
    if (event.key === 'Tab' && els.box) {
      const focusables = Array.from(els.box.querySelectorAll('button:not([disabled]):not([hidden]), textarea:not([disabled]):not([hidden])')) as HTMLElement[];
      if (!focusables.length) return;
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
    }
  });
}

async function handleRowAction(ctx: AppContext, button: HTMLButtonElement, action: string, tid: string | undefined, idx: string | undefined): Promise<void> {
  const taskId = String(tid || selectedTid());
  const idxText = String(idx ?? '');
  if (!taskId || idxText === '') return;
  const row = renderedRows.find((r) => String(r.task_id ?? renderedTid) === taskId && String(r.idx) === idxText) || { idx: idxText, source: '' };
  if (action === 'manual-target') {
    openEditDialog(ctx, row, taskId, idxText);
    return;
  }
  if (action === 'manual-translate') {
    const returnFocus = button;
    const originalText = button.textContent || '翻译';
    button.disabled = true;
    button.textContent = '翻译中…';
    setReviewAlert(null);
    cancelCandidateLookup();
    const ctrl = new AbortController();
    candidateAbort = ctrl;
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      ctrl.abort();
    }, 26000);
    try {
      const raw = await api(ledgerEntryPath(taskId, idxText, 'translate-candidates'), {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}', signal: ctrl.signal,
      });
      if (ctx !== activeCtx) return;
      const obj = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : null;
      if (!obj || obj.error || obj.ok === false) throw new Error(String(obj?.error || obj?.message || '服务端未返回候选'));
      const candidates: EditCandidate[] = [];
      if (Array.isArray(obj.candidates)) {
        for (const item of obj.candidates) {
          if (!item || typeof item !== 'object') continue;
          const c = item as Record<string, unknown>;
          if (c.text && String(c.text).trim()) candidates.push({ nodeId: String(c.nodeId ?? ''), text: String(c.text) });
        }
      }
      const missing = Array.isArray(obj.missingNodes) ? obj.missingNodes.map(String) : [];
      if (!candidates.length) {
        showToast('没有可用的翻译候选：' + (missing.length ? '以下节点未返回有效译文：' + missing.join('、') : '请确认翻译节点可用'), 'error');
        return;
      }
      openCandidatesDialog(ctx, row, taskId, idxText, candidates, missing, returnFocus);
    } catch (e) {
      if (ctx === activeCtx && candidateAbort === ctrl) showToast(timedOut ? '翻译失败：请求超时，请重试' : '翻译失败：' + errorMessage(e), 'error');
    } finally {
      clearTimeout(timer);
      if (candidateAbort === ctrl) candidateAbort = null;
      if (button.isConnected) {
        button.disabled = false;
        button.textContent = originalText;
      }
    }
    return;
  }
  if (action === 'keep-original') {
    if (!confirm('确认将词条 #' + idxText + ' 设为保留原文？译文将回退为原文；如存在可备份的旧译文或候选会先备份并可用「找回旧译文」恢复。')) return;
  }
  if (action === 'restore-backup') {
    const backup = button.title || '';
    const preview = backup.length > 200 ? backup.slice(0, 200) + '…' : backup;
    if (!confirm('找回旧译文并覆盖当前译文？' + (preview ? '\n\n旧译文：' + preview : ''))) return;
  }
  if (action === 'mark-no-translation') {
    if (!confirm('该词条当前为“无需翻译”。强制重译会将其设为需重译并加入队列；若仍命中代码、数字等跳过规则，全量校验可能再次判回无需翻译，确定？')) return;
  }
  if (!['mark', 'unmark', 'mark-no-translation', 'keep-original', 'restore-backup'].includes(action)) return;
  const originalText = button.textContent || '';
  button.disabled = true;
  try {
    let raw: unknown;
    if (action === 'mark') raw = await postJson(ledgerEntryPath(taskId, idxText, 'retranslate'), { retranslate: true });
    else if (action === 'mark-no-translation') raw = await postJson(ledgerEntryPath(taskId, idxText, 'retranslate'), { retranslate: true, includeNoTranslation: true });
    else if (action === 'unmark') raw = await postJson(ledgerEntryPath(taskId, idxText, 'retranslate'), { retranslate: false });
    else if (action === 'keep-original') raw = await postJson(ledgerEntryPath(taskId, idxText, 'retranslate'), { keepOriginal: true });
    else raw = await postJson(ledgerEntryPath(taskId, idxText, 'restore-backup'), {});
    const outAction = action as 'mark' | 'unmark' | 'mark-no-translation' | 'keep-original' | 'restore-backup';
    const out = reviewActionOutcome(outAction, raw);
    showToast(out.message, out.ok ? 'ok' : 'error');
    if (out.ok && activeCtx === ctx) await refreshReviewViews(ctx, taskId);
  } catch (e) {
    showToast('操作失败：' + errorMessage(e), 'error');
  } finally {
    if (button.isConnected) {
      button.disabled = false;
      button.textContent = originalText;
    }
  }
}

function renderReviewSummary(counts: Record<string, number> | null, totalFiltered: number, rows: Record<string, unknown>[]): void {
  setReviewSummary(formatReviewSummary(counts, totalFiltered, rows, reviewStatusOf));
}

export async function loadReview(ctx: AppContext, taskId?: unknown, opts: { readDom?: boolean; background?: boolean; keepOptions?: boolean } = {}): Promise<void> {
  if (activeCtx !== ctx) {
    if (taskId !== undefined) pendingTaskId = taskId;
    return;
  }
  const seq = ++requestSeq;
  currentAbort?.abort();
  const abort = new AbortController();
  currentAbort = abort;
  const readDom = opts.readDom !== false;
  let filters = appliedFilters;
  if (readDom || !filters) {
    const read = readFiltersFromDom();
    if ('error' in read) {
      setReviewAlert(read.error + '，请修正后重新搜索');
      return;
    }
    filters = read;
    appliedFilters = filters;
  }
  const readTaskId = taskId !== undefined ? taskId : pendingTaskId;
  pendingTaskId = undefined;
  const sel = document.getElementById('reviewTaskSelect') as HTMLSelectElement | null;
  if (!sel) return;
  let loaded: { tasks: Record<string, unknown>[]; tid: string; loadError: string | null };
  try {
    loaded = await loadTaskSelect(sel, readTaskId, { keepOptions: opts.keepOptions !== false });
  } catch (e) {
    if (seq === requestSeq && activeCtx === ctx) setReviewAlert('加载任务列表失败：' + errorMessage(e));
    return;
  }
  if (seq !== requestSeq || activeCtx !== ctx) return;
  const { tasks, tid, loadError } = loaded;
  if (loadError) {
    setReviewAlert('加载任务列表失败：' + loadError + '；' + (renderedTid ? '当前保留上次结果。' : '请重试。'));
    if (!renderedTid) {
      setReviewBodyMessage('加载任务列表失败，请点击重试');
      setReviewSummary('任务列表加载失败');
      clearReviewPager();
    }
    return;
  }
  if (!tid) {
    renderedTid = '';
    renderedRows = [];
    setReviewAlert(null);
    setReviewBodyMessage('暂无可用任务，请先导入任务');
    clearReviewPager();
    setReviewSummary('暂无可用任务');
    bindBatchActions(ctx, [], '');
    bindValidateActions(ctx, '');
    await bindTaskControls(ctx, '', undefined);
    return;
  }
  if (renderedTid && renderedTid !== tid) {
    renderedRows = [];
    setReviewBodyMessage('正在加载任务 ' + tid + ' 的词条…');
    clearReviewPager();
    setReviewSummary('正在加载…');
  } else if (!renderedTid) {
    setReviewBodyMessage('正在加载词条…');
    setReviewSummary('正在加载…');
  }
  setBatchBusy();
  setReviewAlert(null);
  const pageSize = pageSizeFor('review');
  let page = state.pageState.review;
  let url = '/ledger?' + buildQuery(tid, filters, page, pageSize);
  let data: unknown;
  try {
    data = await api(url, { signal: abort.signal });
  } catch (e) {
    if (seq !== requestSeq || activeCtx !== ctx || abort.signal.aborted) return;
    const detail = errorMessage(e);
    setReviewAlert('加载翻译审校词条失败：' + detail);
    if (!renderedRows.length || renderedTid !== tid) {
      renderedTid = '';
      setReviewBodyMessage('加载失败，请点击上方“重试”');
      clearReviewPager();
      setReviewSummary('加载失败');
    } else {
      setReviewSummary(lastSummaryText || '刷新失败，当前保留上次结果');
      bindBatchActions(ctx, renderedRows, tid);
    }
    return;
  }
  if (seq !== requestSeq || activeCtx !== ctx || abort.signal.aborted) return;
  const parsed = parseReviewPageResponse(data);
  let rows = parsed.rows;
  let totalFiltered = parsed.paged ? parsed.total : rows.length;
  let counts: Record<string, number> | null = parsed.paged ? parsed.counts : null;
  if (!parsed.paged) {
    rows = rows.filter((r) => matchesLegacyFilters(r, filters));
    totalFiltered = rows.length;
    counts = {};
    for (const row of rows) {
      const key = reviewStatusOf(row);
      counts[key] = (counts[key] || 0) + 1;
    }
  }
  const safePage = safeReviewPage(page, totalFiltered, pageSize);
  if (safePage !== page) {
    state.pageState.review = safePage;
    if (parsed.paged) {
      // 服务端只返回请求页；夹取后重新取正确页，避免 total>0 但当前页无行。
      await loadReview(ctx, undefined, { readDom: false, background: opts.background === true, keepOptions: true });
      return;
    }
    page = safePage;
  } else {
    page = safePage;
  }
  if (!parsed.paged) {
    const start = (page - 1) * pageSize;
    rows = rows.slice(start, start + pageSize);
  }
  const curTaskStatus = currentSelectedTask(tasks, tid)?.status;
  renderedTid = tid;
  renderedRows = rows;
  const tbody = document.getElementById('reviewBody') as HTMLElement | null;
  if (tbody) renderReviewRows(tbody, rows, tid);
  renderReviewSummary(counts, totalFiltered, parsed.paged ? rows : rows);
  pager('reviewPager', totalFiltered, page, (nextPage: number) => {
    state.pageState.review = nextPage;
    void loadReview(ctx, undefined, { readDom: false, background: false, keepOptions: true });
  }, pageSizeFor('review'), 'review');
  bindBatchActions(ctx, rows, tid);
  bindValidateActions(ctx, tid);
  renderValidateSummary(tid);
  await bindTaskControls(ctx, tid, curTaskStatus);
  if (opts.background && activeCtx === ctx) scheduleReviewRefresh(REFRESH_MS);
}

function searchReview(ctx: AppContext): void {
  state.pageState.review = 1;
  void loadReview(ctx, undefined, { readDom: true, background: false, keepOptions: true });
}

export function enterReview(ctx: AppContext): void {
  activeCtx = ctx;
  bindEditDialog();
  const loadBtn = document.getElementById('reviewLoadBtn');
  if (loadBtn) loadBtn.onclick = () => searchReview(ctx);
  for (const id of ['reviewSourceKeyword', 'reviewTargetKeyword']) {
    const input = document.getElementById(id);
    if (input) input.onkeydown = (e) => { if (e.key === 'Enter') searchReview(ctx); };
  }
  const statusSel = document.getElementById('reviewStatusFilter');
  if (statusSel) statusSel.onchange = () => searchReview(ctx);
  const taskSel = document.getElementById('reviewTaskSelect');
  if (taskSel) taskSel.onchange = () => { state.pageState.review = 1; void loadReview(ctx, undefined, { readDom: false, background: false, keepOptions: true }); };
  const regexBox = document.getElementById('reviewRegex');
  if (regexBox) regexBox.onchange = () => searchReview(ctx);
  const alertRetry = document.getElementById('reviewAlertRetry');
  if (alertRetry) alertRetry.onclick = () => {
    setReviewAlert(null);
    void loadReview(ctx, undefined, { readDom: appliedFilters === null, background: false, keepOptions: true });
  };
  const validateRetry = document.getElementById('reviewValidateRetry');
  if (validateRetry) validateRetry.onclick = () => {
    if (validateWatch) {
      validateWatch.error = null;
      resumeValidatePolling();
      renderValidateSummary(selectedTid());
      updateValidateControls(selectedTid());
    }
  };
  const requested = pendingTaskId;
  pendingTaskId = undefined;
  void loadReview(ctx, requested, { readDom: true, background: true, keepOptions: false });
  resumeValidatePolling();
  renderValidateSummary(selectedTid());
}

export function leaveReview(): void {
  if (!activeCtx) return;
  activeCtx = null;
  requestSeq++;
  currentAbort?.abort();
  currentAbort = null;
  cancelCandidateLookup();
  clearRefreshTimer();
  validatePollToken++;
  if (validateWatch) validateWatch.polling = false;
  closeEditDialog(true);
}
