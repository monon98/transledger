import { state, pageSizeFor } from '../state';
import { api } from '../api';
import { esc, reviewStatusOf, reviewStatusZh, statusBadge, failureTypeZh } from '../utils';
import { showToast, pager } from '../ui';
import { errorMessage, ledgerEntryPath, loadTaskSelect, postJson, retranslateReasonZh, runTask } from './ledger-shared';
import {
  formatReviewSummary,
  parseReviewPageResponse,
  reviewActionOutcome,
  reviewBatchOutcome,
  reviewRowActions,
  safeReviewPage,
} from '../view/review-state';
import { createReviewEditDialog } from './review/review-edit-dialog';
import { createReviewValidateController } from './review/review-validate';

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

function clearRefreshTimer(): void {
  if (refreshTimer !== null) {
    clearTimeout(refreshTimer);
    refreshTimer = null;
  }
}

const editDialog = createReviewEditDialog({
  activeCtx: () => activeCtx,
  scheduleRefresh: (delay) => scheduleReviewRefresh(delay),
  clearRefreshTimer,
  refreshViews: refreshReviewViews,
  clearAlert: () => setReviewAlert(null),
});

const validateController = createReviewValidateController({
  activeCtx: () => activeCtx,
  selectedTid,
  scheduleRefresh: (delay) => scheduleReviewRefresh(delay),
});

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
    if (editDialog.isDirty()) {
      scheduleReviewRefresh(REFRESH_MS);
      return;
    }
    void loadReview(activeCtx, undefined, { readDom: false, background: true });
  }, delay);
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

async function handleRowAction(ctx: AppContext, button: HTMLButtonElement, action: string, tid: string | undefined, idx: string | undefined): Promise<void> {
  const taskId = String(tid || selectedTid());
  const idxText = String(idx ?? '');
  if (!taskId || idxText === '') return;
  const row = renderedRows.find((r) => String(r.task_id ?? renderedTid) === taskId && String(r.idx) === idxText) || { idx: idxText, source: '' };
  if (action === 'manual-target') {
    editDialog.openEdit(ctx, row, taskId, idxText);
    return;
  }
  if (action === 'manual-translate') {
    await editDialog.openCandidates(ctx, row, taskId, idxText, button);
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
    validateController.bind(ctx, '');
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
  validateController.bind(ctx, tid);
  validateController.render(tid);
  await bindTaskControls(ctx, tid, curTaskStatus);
  if (opts.background && activeCtx === ctx) scheduleReviewRefresh(REFRESH_MS);
}

function searchReview(ctx: AppContext): void {
  state.pageState.review = 1;
  void loadReview(ctx, undefined, { readDom: true, background: false, keepOptions: true });
}

export function enterReview(ctx: AppContext): void {
  activeCtx = ctx;
  editDialog.bind();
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
    validateController.retry();
  };
  const requested = pendingTaskId;
  pendingTaskId = undefined;
  void loadReview(ctx, requested, { readDom: true, background: true, keepOptions: false });
  validateController.resumePolling();
  validateController.render(selectedTid());
}

export function leaveReview(): void {
  if (!activeCtx) return;
  activeCtx = null;
  requestSeq++;
  currentAbort?.abort();
  currentAbort = null;
  editDialog.leave();
  clearRefreshTimer();
  validateController.leave();
}
