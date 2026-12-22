import { state, pageSizeFor } from '../state';
import { api } from '../api';
import { esc, reviewStatusOf, reviewStatusZh, diffTokens, formatCheckErrorList } from '../utils';
import { showToast, pager } from '../ui';
import { errorMessage, ledgerEntryPath, loadTaskSelect, postJson, retranslateReasonZh, runTask } from './ledger-shared';
import { clampPage, interpretRetranslateResponse, parseRetranslatePage } from '../view/retranslate-state';
import type { ActionFailure, RetranslateEntry, RetranslateVersion } from '../view/retranslate-state';

// 重译页请求与交互状态只在进入路由后生效；离开后旧响应一律作废。
let activeCtx: AppContext | null = null;
let requestSeq = 0;
let renderedTid = '';
let openCompare: { tid: string; idx: number; version: string } | null = null;
let refreshTimer: ReturnType<typeof setTimeout> | null = null;
let actionBusy = false;
let pendingTaskId: unknown = undefined;

function clearRefreshTimer(): void {
  if (refreshTimer !== null) {
    clearTimeout(refreshTimer);
    refreshTimer = null;
  }
}

function setRetranslateAlert(message: string | null): void {
  const box = document.getElementById('rtAlert');
  const text = document.getElementById('rtAlertText');
  if (box) box.hidden = !message;
  if (text) text.textContent = message || '';
}

function setRetranslateSummary(message: string): void {
  const el = document.getElementById('rtSummary');
  if (el) el.textContent = message;
}

function clearRetranslatePager(): void {
  const pagerEl = document.getElementById('rtPager');
  if (pagerEl) pagerEl.innerHTML = '';
}

const FAILURE_LABELS: Record<string, string> = {
  importing: '任务正在导入，请等待导入完成后再操作',
  'already running': '任务已经在运行，请等待当前翻译结束',
  'version not found': '所选版本已不存在，可能已被采用、清除或替换，请刷新后重试',
  'not found': '任务或词条不存在，可能已被其他操作更新，请刷新后重试',
};

function actionFailureText(out: ActionFailure): string {
  if (FAILURE_LABELS[out.code]) return FAILURE_LABELS[out.code];
  if (out.message && out.message !== out.code) return out.message;
  return out.message || out.code || '操作失败';
}

async function refreshRetranslateViews(ctx: AppContext, tid: string): Promise<void> {
  await Promise.allSettled([Promise.resolve(ctx.loadRetranslate(tid)), Promise.resolve(ctx.loadReview())]);
}

function bindStartButton(ctx: AppContext, tid: string): void {
  const btn = document.getElementById('rtStartBtn') as HTMLButtonElement | null;
  if (!btn) return;
  btn.disabled = !tid;
  btn.onclick = async () => {
    if (!tid) {
      showToast('请先选择任务', 'error');
      return;
    }
    if (actionBusy) {
      showToast('上一项操作仍在处理，请稍候', 'error');
      return;
    }
    actionBusy = true;
    btn.disabled = true;
    btn.setAttribute('aria-busy', 'true');
    try {
      const marked = interpretRetranslateResponse('retranslate-marked', await postJson('/tasks/' + encodeURIComponent(tid) + '/retranslate-marked', {}));
      if (!marked.ok) {
        showToast('设为需重译失败：' + actionFailureText(marked), 'error');
      } else if (marked.count > 0) {
        const started = interpretRetranslateResponse('run-task', await runTask(tid));
        if (!started.ok) {
          showToast('已标记 ' + marked.count + ' 条词条，但启动翻译失败：' + actionFailureText(started), 'error');
        } else {
          state.notifyTaskId = tid;
          state.notifyKind = '重译';
          showToast('已将 ' + marked.count + ' 条词条设为需重译并启动任务翻译队列（队列中的其他待处理词条也可能运行）', 'ok');
        }
      } else {
        showToast('没有需重译的词条，未启动翻译队列', 'ok');
      }
    } catch (e) {
      showToast('操作失败：' + errorMessage(e), 'error');
    } finally {
      actionBusy = false;
      btn.disabled = !tid;
      btn.removeAttribute('aria-busy');
      await refreshRetranslateViews(ctx, tid);
    }
  };
}

function buildVersionListHtml(entry: RetranslateEntry, group: string, tid: string): string {
  const html = entry.versions.map((v: RetranslateVersion, i: number) => {
    const full = v.target || '-';
    const label = esc(full.length > 120 ? full.slice(0, 120) + '…' : full);
    if (group === 'retranslate') {
      // 需重译组：版本仅只读参照，不给选择/对比入口（标记时版本已清空，旧译文保留在 entry_backups 备份中可找回）
      return `<div class="ver-row"><span class="ver-num">v${i + 1}</span> <span class="ver-target" title="${esc(full)}">${label}</span></div>`;
    }
    return `<div class="ver-row"><span class="ver-num">v${i + 1}</span> <span class="ver-target" title="${esc(full)}">${label}</span> <button class="small-btn" data-action="select-version" data-version="${esc(v.id)}" data-task="${esc(tid)}" data-idx="${esc(entry.idx)}">${v.selected ? '已选' : '采用'}</button> <button class="small-btn" data-action="compare-version" data-version="${esc(v.id)}" data-idx="${esc(entry.idx)}">对比</button></div>`;
  }).join('');
  if (html) return html;
  return group === 'retranslate'
    ? '<span class="empty-note">无历史版本（设为需重译时已清除；保留原文前的旧译文可通过「找回旧译文」恢复）</span>'
    : '<span class="empty-note">无历史版本</span>';
}

function buildTargetCells(entry: RetranslateEntry, group: string, tid: string): { targetCell: string; actionsCell: string } {
  const backupTarget = entry.backupTarget || '';
  const backupBtn = backupTarget ? ` <button class="small-btn" data-action="restore-backup" data-task="${esc(tid)}" data-idx="${esc(entry.idx)}" title="${esc(backupTarget)}">找回旧译文</button>` : '';
  if (group === 'retranslate') {
    const reasonParts: string[] = [];
    const reasonLabel = retranslateReasonZh(entry.stateReason);
    if (reasonLabel) reasonParts.push('原因：' + reasonLabel);
    if (entry.error) {
      const checkList = formatCheckErrorList(entry.error);
      if (checkList) reasonParts.push('未过检查：' + checkList);
    }
    const targetCell = `${esc(entry.currentTarget || '-')} <span class="note-faint">（旧译文，仅参照${reasonParts.length ? ' · ' + esc(reasonParts.join(' · ')) : ''}）</span>`;
    const actionsCell = `<button class="small-btn" data-action="run-retranslate" data-task="${esc(tid)}" data-idx="${esc(entry.idx)}" title="启动整个任务的翻译队列，会处理队列中全部待翻译/需重译词条，不只当前词条">启动任务翻译</button> <button class="small-btn" data-action="keep-original" data-task="${esc(tid)}" data-idx="${esc(entry.idx)}">保留原文</button>${backupBtn}`;
    return { targetCell, actionsCell };
  }
  const st = reviewStatusOf(entry);
  const statusLabel = reviewStatusZh(st);
  const fallback = entry.currentTarget === entry.source ? ' · 当前为原文回退，候选未采用' : '';
  const targetCell = `${esc(entry.currentTarget || '-')} <span class="note-faint">（${esc(statusLabel + fallback)}）</span>`;
  const actionsCell = `<button class="small-btn" data-action="mark-retranslate" data-task="${esc(tid)}" data-idx="${esc(entry.idx)}">设为需重译</button> <button class="small-btn" data-action="keep-original" data-task="${esc(tid)}" data-idx="${esc(entry.idx)}">保留原文</button>${backupBtn}`;
  return { targetCell, actionsCell };
}

function closeAllCompare(): void {
  const boxes = document.querySelectorAll('#rtBody .ver-compare') as NodeListOf<HTMLElement>;
  boxes.forEach((el) => {
    el.hidden = true;
    el.innerHTML = '';
  });
}

function drawCompare(button: HTMLButtonElement, entries: RetranslateEntry[]): boolean {
  const row = button.closest('tr');
  const box = row?.querySelector('.ver-compare') as HTMLElement | null;
  if (!box) return false;
  const idx = Number(button.dataset.idx);
  const entry = entries.find((x) => Number(x.idx) === idx);
  const ver = entry?.versions.find((v) => String(v.id) === String(button.dataset.version));
  if (!entry || !ver) return false;
  const cur = entry.currentTarget;
  const tgt = ver.target;
  const parts = diffTokens(cur, tgt);
  const side = (want: 'del' | 'ins'): string => parts.filter((p) => p.type === 'eq' || p.type === want).map((p) => p.type === 'eq' ? esc(p.text) : '<span class="' + (want === 'del' ? 'diff-del' : 'diff-ins') + '">' + esc(p.text) + '</span>').join('');
  const leftTitle = entry.state === 'retranslated'
    ? '当前台账译文（候选尚未采用，可能是原文回退）'
    : '当前旧译文';
  box.innerHTML = '<div class="ver-compare-cols"><div class="ver-compare-col"><div class="ver-compare-title">' + leftTitle + '</div>' + (side('del') || esc(cur || '-')) + '</div><div class="ver-compare-col"><div class="ver-compare-title">' + esc(ver.node_id || '版本') + '</div>' + (side('ins') || esc(tgt || '-')) + '</div></div>';
  box.hidden = false;
  return true;
}

function toggleVersionCompare(button: HTMLButtonElement, entries: RetranslateEntry[], tid: string): void {
  const key = { tid, idx: Number(button.dataset.idx), version: String(button.dataset.version) };
  const row = button.closest('tr');
  const box = row?.querySelector('.ver-compare') as HTMLElement | null;
  if (openCompare && box && !box.hidden && openCompare.tid === key.tid && openCompare.idx === key.idx && openCompare.version === key.version) {
    box.hidden = true;
    box.innerHTML = '';
    openCompare = null;
    return;
  }
  closeAllCompare();
  openCompare = drawCompare(button, entries) ? key : null;
}

function restoreOpenCompare(tbody: HTMLElement, entries: RetranslateEntry[], tid: string): void {
  const target = openCompare;
  if (!target || target.tid !== tid) {
    openCompare = null;
    return;
  }
  const buttons = Array.from(tbody.querySelectorAll('button[data-action="compare-version"]')) as HTMLButtonElement[];
  const button = buttons.find((b) => Number(b.dataset.idx) === target.idx && String(b.dataset.version) === target.version);
  if (!button || !drawCompare(button, entries)) openCompare = null;
}

async function applyPageSelectionBulk(ctx: AppContext, tid: string, selectionIdxs: number[], keepOriginal: boolean): Promise<void> {
  if (!tid || selectionIdxs.length === 0) return;
  const confirmText = keepOriginal
    ? '将本页 ' + selectionIdxs.length + ' 条待选择词条全部保留原文？\n\n候选版本行将被删除；系统会先备份每条第最新一条非空候选译文，可在「找回旧译文」中恢复。'
    : '将本页 ' + selectionIdxs.length + ' 条待选择全部设为需重译？候选版本将清除，随后可开始重译生成新译文。';
  if (!confirm(confirmText)) return;
  let okCount = 0;
  let noopCount = 0;
  let failCount = 0;
  let backupCount = 0;
  let lastError = '';
  const body = keepOriginal ? { keepOriginal: true } : { retranslate: true };
  const action = keepOriginal ? 'keep-original' : 'mark-retranslate';
  for (const idx of selectionIdxs) {
    try {
      const out = interpretRetranslateResponse(action, await postJson(ledgerEntryPath(tid, idx, 'retranslate'), body));
      if (!out.ok) {
        failCount++;
        lastError = actionFailureText(out);
        continue;
      }
      if (out.noop) noopCount++;
      else okCount++;
      if (keepOriginal && out.backupSaved) backupCount++;
    } catch (e) {
      failCount++;
      lastError = errorMessage(e);
    }
  }
  const doneText = keepOriginal
    ? '已保留 ' + okCount + ' 条词条的原文' + (okCount > 0 ? '，其中 ' + backupCount + ' 条已备份最新候选/旧译文，可用「找回旧译文」恢复' : '')
    : '已将 ' + okCount + ' 条词条设为需重译';
  const noopText = noopCount > 0 ? '，' + noopCount + ' 条状态未变更' : '';
  const failText = failCount > 0 ? '，' + failCount + ' 条失败' + (lastError ? '（' + lastError + '）' : '') : '';
  showToast(doneText + noopText + failText, failCount > 0 ? 'error' : 'ok');
  await refreshRetranslateViews(ctx, tid);
}

async function handleRetranslateAction(ctx: AppContext, tid: string, button: HTMLButtonElement, action: string, selectionIdxs: number[], entry?: RetranslateEntry): Promise<void> {
  if (actionBusy) {
    showToast('上一项操作仍在处理，请稍候', 'error');
    return;
  }
  actionBusy = true;
  const wasDisabled = button.disabled;
  button.disabled = true;
  button.setAttribute('aria-busy', 'true');
  try {
    switch (action) {
      case 'select-version': {
        const t = button.dataset.task || tid;
        const vid = encodeURIComponent(button.dataset.version || '');
        try {
          const out = interpretRetranslateResponse('select-version', await api('/tasks/' + encodeURIComponent(t) + '/versions/' + vid + '/select', { method: 'POST' }));
          if (!out.ok) showToast('采用译文失败：' + actionFailureText(out), 'error');
          else showToast('已采用选中的译文并设为翻译完成', 'ok');
        } catch (e) {
          showToast('采用译文失败：' + errorMessage(e), 'error');
        }
        await refreshRetranslateViews(ctx, t);
        return;
      }
      case 'mark-page-selection': {
        await applyPageSelectionBulk(ctx, tid, selectionIdxs, false);
        return;
      }
      case 'keep-page-selection': {
        await applyPageSelectionBulk(ctx, tid, selectionIdxs, true);
        return;
      }
      case 'mark-retranslate': {
        const t = button.dataset.task || tid;
        const idx = button.dataset.idx;
        try {
          const out = interpretRetranslateResponse('mark-retranslate', await postJson(ledgerEntryPath(t, idx, 'retranslate'), { retranslate: true }));
          if (!out.ok) showToast('设为需重译失败：' + actionFailureText(out), 'error');
          else if (out.noop) showToast('该词条已是需重译状态，无需重复操作', 'ok');
          else showToast('已设为需重译', 'ok');
        } catch (e) {
          showToast('设为需重译失败：' + errorMessage(e), 'error');
        }
        await refreshRetranslateViews(ctx, t);
        return;
      }
      case 'run-retranslate': {
        const t = button.dataset.task || tid;
        try {
          const out = interpretRetranslateResponse('run-task', await runTask(t));
          if (!out.ok) showToast('启动失败：' + actionFailureText(out), 'error');
          else {
            state.notifyTaskId = String(t);
            state.notifyKind = '重译';
            showToast('已启动任务翻译队列（将处理队列中全部待翻译/需重译词条，不限当前词条）', 'ok');
          }
        } catch (e) {
          showToast('启动失败：' + errorMessage(e), 'error');
        }
        await refreshRetranslateViews(ctx, t);
        return;
      }
      case 'keep-original': {
        const t = button.dataset.task || tid;
        const idx = button.dataset.idx;
        const isSelection = entry?.state === 'retranslated';
        const confirmText = isSelection
          ? '保留原文并清除候选译文？\n\n系统会先备份最新一条非空候选译文，可在「找回旧译文」中恢复。'
          : '保留原文并清除当前旧译文？\n\n系统会先备份当前旧译文，可在「找回旧译文」中恢复。';
        if (!confirm(confirmText)) return;
        try {
          const out = interpretRetranslateResponse('keep-original', await postJson(ledgerEntryPath(t, idx, 'retranslate'), { keepOriginal: true }));
          if (!out.ok) {
            showToast('保留原文失败：' + actionFailureText(out), 'error');
          } else if (out.noop) {
            showToast('该词条无需翻译，状态保持不变', 'ok');
          } else if (out.backupSaved) {
            const kindLabel = isSelection ? '最新候选译文' : '旧译文';
            showToast('已保留原文（' + kindLabel + '已备份，可用「找回旧译文」恢复）', 'ok');
          } else {
            showToast('已保留原文，但未找到可备份的候选或旧译文，无法找回', 'ok');
          }
        } catch (e) {
          showToast('保留原文失败：' + errorMessage(e), 'error');
        }
        await refreshRetranslateViews(ctx, t);
        return;
      }
      case 'restore-backup': {
        const t = button.dataset.task || tid;
        const idx = button.dataset.idx;
        const backup = button.title || '';
        const preview = backup.length > 200 ? backup.slice(0, 200) + '…' : backup;
        const isSelection = entry?.state === 'retranslated';
        const lead = isSelection ? '找回备份译文并采用为当前译文？' : '找回旧译文并覆盖当前译文？';
        if (!confirm(lead + (preview ? '\n\n备份内容：' + preview : ''))) return;
        try {
          const out = interpretRetranslateResponse('restore-backup', await postJson(ledgerEntryPath(t, idx, 'restore-backup'), {}));
          if (!out.ok) showToast('找回失败：' + actionFailureText(out), 'error');
          else showToast(isSelection ? '已找回并采用备份译文' : '已找回旧译文并设为翻译完成', 'ok');
        } catch (e) {
          showToast('找回失败：' + errorMessage(e), 'error');
        }
        await refreshRetranslateViews(ctx, t);
        return;
      }
      default:
        return;
    }
  } finally {
    actionBusy = false;
    button.disabled = wasDisabled;
    button.removeAttribute('aria-busy');
  }
}

function renderRetranslateRows(
  ctx: AppContext,
  tbody: HTMLElement,
  entries: RetranslateEntry[],
  tid: string,
  selectionIdxs: number[],
  groupTitles: Record<string, string>,
): void {
  let lastGroup = '';
  entries.forEach((e) => {
    const group = e.state === 'retranslated' ? 'selection' : 'retranslate';
    if (group !== lastGroup) {
      lastGroup = group;
      const gr = document.createElement('tr');
      gr.className = 'rt-group-row';
      const bulkBtn = group === 'selection' && selectionIdxs.length > 0
        ? ' <button class="small-btn" data-action="mark-page-selection">本页全部设为需重译（' + selectionIdxs.length + ' 条）</button> <button class="small-btn" data-action="keep-page-selection">本页全部保留原文（' + selectionIdxs.length + ' 条）</button>'
        : '';
      gr.innerHTML = '<td colspan="5">' + esc(groupTitles[group]) + bulkBtn + '</td>';
      tbody.appendChild(gr);
    }
    const tr = document.createElement('tr');
    const versionsHtml = buildVersionListHtml(e, group, tid);
    const { targetCell, actionsCell } = buildTargetCells(e, group, tid);
    tr.innerHTML = `<td>${esc(e.idx)}</td><td class="cell-wrap-md">${esc(e.source || '-')}</td><td class="cell-wrap-md">${targetCell}</td><td class="cell-versions">${versionsHtml}<div class="ver-compare" hidden></div></td>
      <td>${actionsCell}</td>`;
    tbody.appendChild(tr);
  });
  if (entries.length === 0) {
    const tr = document.createElement('tr');
    tr.innerHTML = '<td colspan="5"><span class="empty-note">暂无待选择或需重译词条</span></td>';
    tbody.appendChild(tr);
  }
  tbody.onclick = (event) => {
    const target = event.target;
    if (!(target instanceof Element)) return;
    const btn = target.closest('button[data-action]') as HTMLButtonElement | null;
    if (!btn || !tbody.contains(btn)) return;
    const action = btn.dataset.action || '';
    if (action === 'compare-version') {
      toggleVersionCompare(btn, entries, tid);
      return;
    }
    const idx = Number(btn.dataset.idx);
    const entry = entries.find((e) => Number(e.idx) === idx);
    void handleRetranslateAction(ctx, tid, btn, action, selectionIdxs, entry);
  };
  restoreOpenCompare(tbody, entries, tid);
}

export function enterRetranslate(ctx: AppContext): void {
  activeCtx = ctx;
  openCompare = null;
  const retry = document.getElementById('rtAlertRetry') as HTMLButtonElement | null;
  if (retry) {
    retry.onclick = () => {
      if (activeCtx) void loadRetranslate(activeCtx);
    };
  }
  const requested = pendingTaskId;
  pendingTaskId = undefined;
  void loadRetranslate(ctx, requested);
}

export function leaveRetranslate(): void {
  activeCtx = null;
  pendingTaskId = undefined;
  requestSeq++;
  clearRefreshTimer();
  openCompare = null;
  setRetranslateAlert(null);
}

/** WebSocket 事件后的低频刷新：隐藏标签页不排程，1 秒合并多次事件，不刷新不可见的重译页。 */
export function scheduleRetranslateRefresh(): void {
  if (!activeCtx || document.hidden || refreshTimer !== null) return;
  refreshTimer = setTimeout(() => {
    refreshTimer = null;
    if (activeCtx && !document.hidden) void loadRetranslate(activeCtx, undefined, { background: true });
  }, 1000);
}

export async function loadRetranslate(ctx: AppContext, taskId?: unknown, opts: { background?: boolean } = {}): Promise<void> {
  if (!activeCtx) {
    // 任务页跳转先写 hash 再请求目标任务；此时路由尚未进入，记住显式任务，由 enterRetranslate 消费。
    if (taskId !== undefined && taskId !== null && String(taskId) !== '') pendingTaskId = String(taskId);
    return;
  }
  const background = !!opts.background;
  if (background && document.hidden) return;
  clearRefreshTimer();
  const seq = ++requestSeq;
  const sel = document.getElementById('rtTaskSelect') as HTMLSelectElement;
  const tbody = document.getElementById('rtBody') as HTMLElement;
  const requested = taskId !== undefined && taskId !== null && String(taskId) !== '' ? String(taskId) : sel.value;
  const keepBoard = renderedTid !== '' && requested === renderedTid;
  if (!keepBoard) {
    openCompare = null;
    tbody.innerHTML = '<tr><td colspan="5"><span class="empty-note">正在加载重译列表…</span></td></tr>';
    tbody.dataset.rendered = '0';
    clearRetranslatePager();
    setRetranslateSummary('正在加载待选择与需重译词条…');
  }
  setRetranslateAlert(null);
  try {
    const { tid, loadError } = await loadTaskSelect(sel, taskId);
    if (seq !== requestSeq || !activeCtx) return;
    if (loadError) {
      bindStartButton(ctx, '');
      setRetranslateAlert('任务列表加载失败：' + loadError + (keepBoard ? '。已保留已显示的数据。' : '。'));
      if (!keepBoard) {
        tbody.innerHTML = '<tr><td colspan="5"><span class="empty-note">加载失败，请点击上方「重试」</span></td></tr>';
        clearRetranslatePager();
        setRetranslateSummary('加载失败');
        tbody.dataset.rendered = '0';
        renderedTid = '';
      }
      return;
    }
    bindStartButton(ctx, tid);
    if (!tid) {
      renderedTid = '';
      openCompare = null;
      tbody.innerHTML = '<tr><td colspan="5"><span class="empty-note">暂无可操作任务（任务列表为空或任务均已删除/取消），请先导入或恢复任务</span></td></tr>';
      tbody.dataset.rendered = '1';
      clearRetranslatePager();
      setRetranslateSummary('共 0 条');
      return;
    }
    const rtPs = pageSizeFor('retranslate');
    const raw = await api('/tasks/' + encodeURIComponent(tid) + '/versions?managed=1&paged=1&page=' + encodeURIComponent(String(state.pageState.retranslate || 1)) + '&pageSize=' + encodeURIComponent(String(rtPs)), { timeoutMs: 20000 });
    if (seq !== requestSeq || !activeCtx) return;
    const parsed = parseRetranslatePage(raw);
    const clamped = clampPage(state.pageState.retranslate, parsed.total, parsed.pageSize);
    if (clamped.page !== parsed.page) {
      state.pageState.retranslate = clamped.page;
      await loadRetranslate(ctx, tid, { background });
      return;
    }
    state.pageState.retranslate = clamped.page;
    if (renderedTid !== tid) openCompare = null;
    renderedTid = tid;
    const selectionIdxs = parsed.entries.filter((e) => e.state === 'retranslated').map((e) => e.idx);
    const groupTitles: Record<string, string> = {
      selection: '待选择（共 ' + parsed.selectionCount + ' 条）：已生成候选译文，尚未采用；点「采用」设为当前译文',
      retranslate: '需重译（共 ' + parsed.retranslateCount + ' 条）：原译文未过校验，仅供参照；「启动任务翻译」会启动整个任务队列',
    };
    tbody.innerHTML = '';
    renderRetranslateRows(ctx, tbody, parsed.entries, tid, selectionIdxs, groupTitles);
    tbody.dataset.rendered = '1';
    setRetranslateAlert(null);
    setRetranslateSummary('共 ' + parsed.total + ' 条：待选择 ' + parsed.selectionCount + ' 条，需重译 ' + parsed.retranslateCount + ' 条；当前第 ' + clamped.page + '/' + clamped.pages + ' 页');
    pager('rtPager', parsed.total, clamped.page, (p: number) => {
      state.pageState.retranslate = p;
      void loadRetranslate(ctx, tid);
    }, parsed.pageSize, 'retranslate');
  } catch (e) {
    if (seq !== requestSeq || !activeCtx) return;
    setRetranslateAlert('重译列表加载失败：' + errorMessage(e) + (keepBoard ? '。已保留已显示的数据。' : ''));
    if (!keepBoard) {
      tbody.innerHTML = '<tr><td colspan="5"><span class="empty-note">加载失败，请点击上方「重试」</span></td></tr>';
      tbody.dataset.rendered = '0';
      clearRetranslatePager();
      setRetranslateSummary('加载失败');
      renderedTid = '';
      openCompare = null;
    }
  }
}
