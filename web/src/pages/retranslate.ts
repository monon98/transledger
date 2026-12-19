import { state, pageSizeFor } from '../state';
import { api } from '../api';
import { esc, reviewStatusOf, reviewStatusZh, diffTokens, formatCheckErrorList } from '../utils';
import { showToast, pager } from '../ui';
import { errorMessage, ledgerEntryPath, loadTaskSelect, postJson, retranslateReasonZh, runTask } from './ledger-shared';

function bindStartButton(ctx: AppContext, tid: string): void {
  const btn = document.getElementById('rtStartBtn') as HTMLButtonElement | null;
  if (!btn) return;
  btn.disabled = !tid;
  btn.onclick = async () => {
    if (!tid) {
      showToast('请先选择任务', 'error');
      return;
    }
    btn.disabled = true;
    try {
      const r = await postJson('/tasks/' + encodeURIComponent(String(tid)) + '/retranslate-marked', {});
      if (r && r.error === 'importing') {
        showToast('任务正在导入，请等待导入完成后再操作', 'error');
        ctx.loadRetranslate();
        return;
      }
      if (r && r.ok && (r.count || 0) > 0) {
        const rr = await runTask(tid);
        if (rr && rr.error === 'importing') showToast('任务正在导入，请等待导入完成后再运行', 'error');
        else if (rr && rr.error) showToast('启动失败：' + (rr.message || rr.error), 'error');
        else {
          state.notifyTaskId = String(tid);
          state.notifyKind = '重译';
          showToast('已开始重译 ' + r.count + ' 条词条', 'ok');
        }
      } else {
        showToast((r && (r.message || r.error)) || '没有需重译的词条', r && r.error ? 'error' : 'ok');
      }
    } catch (e) {
      showToast('操作失败：' + errorMessage(e), 'error');
    }
    btn.disabled = false;
    ctx.loadRetranslate();
    ctx.loadReview();
  };
}

function buildVersionListHtml(entry: Record<string, unknown>, group: string, tid: string): string {
  const versionList = (Array.isArray(entry.versions) ? entry.versions as Record<string, unknown>[] : []);
  const html = versionList.map((v, i) => {
    const full = String(v.target || '-');
    const label = esc(full.length > 120 ? full.slice(0, 120) + '…' : full);
    if (group === 'retranslate') {
      // 需重译组：版本仅只读参照，不给选择/对比入口（标记时版本已清空，旧译文保留在 entry_backups 备份中可找回）
      return `<div class="ver-row"><span class="ver-num">v${i + 1}</span> <span class="ver-target" title="${esc(full)}">${label}</span></div>`;
    }
    return `<div class="ver-row"><span class="ver-num">v${i + 1}</span> <span class="ver-target" title="${esc(full)}">${label}</span> <button class="small-btn" data-action="select-version" data-version="${esc(v.id)}" data-task="${esc(tid)}" data-idx="${esc(entry.idx)}">${v.selected ? '已选' : '采用'}</button> <button class="small-btn" data-action="compare-version" data-version="${esc(v.id)}" data-idx="${esc(entry.idx)}">对比</button></div>`;
  }).join('');
  if (html) return html;
  return group === 'retranslate'
    ? '<span class="empty-note">无历史版本（设为需重译时已清除；旧译文可通过「找回旧译文」恢复）</span>'
    : '<span class="empty-note">无历史版本</span>';
}

function buildTargetCells(entry: Record<string, unknown>, group: string, tid: string): { targetCell: string; actionsCell: string } {
  const backupTarget = entry.backupTarget != null ? String(entry.backupTarget) : '';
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
    const actionsCell = `<button class="small-btn" data-action="run-retranslate" data-task="${esc(tid)}" data-idx="${esc(entry.idx)}">开始重译</button> <button class="small-btn" data-action="keep-original" data-task="${esc(tid)}" data-idx="${esc(entry.idx)}">保留原文</button>${backupBtn}`;
    return { targetCell, actionsCell };
  }
  const st = reviewStatusOf(entry);
  const statusLabel = reviewStatusZh(st);
  const targetCell = `${esc(entry.currentTarget || '-')} <span class="note-faint">（${esc(statusLabel)}）</span>`;
  const actionsCell = `<button class="small-btn" data-action="mark-retranslate" data-task="${esc(tid)}" data-idx="${esc(entry.idx)}">设为需重译</button> <button class="small-btn" data-action="keep-original" data-task="${esc(tid)}" data-idx="${esc(entry.idx)}">保留原文</button>${backupBtn}`;
  return { targetCell, actionsCell };
}

function toggleVersionCompare(button: HTMLButtonElement, entries: Record<string, unknown>[]): void {
  const row = button.closest('tr');
  const box = row?.querySelector('.ver-compare') as HTMLElement | null;
  if (!box) return;
  if (!box.hidden) {
    box.hidden = true;
    box.innerHTML = '';
    return;
  }
  const idx = Number(button.dataset.idx);
  const entry = entries.find((x) => Number(x.idx) === idx);
  const versionList = (entry && Array.isArray(entry.versions) ? entry.versions : []) as Record<string, unknown>[];
  const ver = versionList.find((v) => String(v.id) === String(button.dataset.version));
  if (!entry || !ver) return;
  const cur = String(entry.currentTarget ?? '');
  const tgt = String(ver.target ?? '');
  const parts = diffTokens(cur, tgt);
  const side = (want: 'del' | 'ins'): string => parts.filter((p) => p.type === 'eq' || p.type === want).map((p) => p.type === 'eq' ? esc(p.text) : '<span class="' + (want === 'del' ? 'diff-del' : 'diff-ins') + '">' + esc(p.text) + '</span>').join('');
  box.innerHTML = '<div class="ver-compare-cols"><div class="ver-compare-col"><div class="ver-compare-title">当前译文</div>' + (side('del') || esc(cur || '-')) + '</div><div class="ver-compare-col"><div class="ver-compare-title">' + esc(String(ver.node_id ?? ver.nodeId ?? '版本')) + '</div>' + (side('ins') || esc(tgt || '-')) + '</div></div>';
  box.hidden = false;
}

async function applyPageSelectionBulk(ctx: AppContext, tid: string, button: HTMLButtonElement, selectionIdxs: number[], keepOriginal: boolean): Promise<void> {
  if (!tid || selectionIdxs.length === 0) return;
  const confirmText = keepOriginal
    ? '将本页 ' + selectionIdxs.length + ' 条待选择词条全部保留原文？版本行将被删除，旧译文会备份，可在「找回旧译文」中恢复。'
    : '将本页 ' + selectionIdxs.length + ' 条待选择全部设为需重译？候选版本将清除，随后可开始重译生成新译文。';
  if (!confirm(confirmText)) return;
  button.disabled = true;
  let okCount = 0;
  let failCount = 0;
  const body = keepOriginal ? { keepOriginal: true } : { retranslate: true };
  for (const idx of selectionIdxs) {
    try {
      const r = await postJson(ledgerEntryPath(tid, idx, 'retranslate'), body);
      if (r && r.error) failCount++;
      else okCount++;
    } catch {
      failCount++;
    }
  }
  const doneText = keepOriginal ? '已保留 ' + okCount + ' 条词条的原文' : '已将 ' + okCount + ' 条词条设为需重译';
  showToast(doneText + (failCount > 0 ? '，' + failCount + ' 条失败' : ''), failCount > 0 ? 'error' : 'ok');
  ctx.loadRetranslate(String(tid));
  ctx.loadReview();
}

async function handleRetranslateAction(ctx: AppContext, tid: string, button: HTMLButtonElement, action: string, selectionIdxs: number[]): Promise<void> {
  switch (action) {
    case 'select-version': {
      const t = button.dataset.task;
      const vid = button.dataset.version;
      try {
        await api('/tasks/' + encodeURIComponent(String(t)) + '/versions/' + vid + '/select', { method: 'POST' });
        showToast('已采用选中的译文', 'ok');
      } catch {
        showToast('采用译文失败，请稍后重试', 'error');
      }
      ctx.loadRetranslate(t);
      ctx.loadReview();
      return;
    }
    case 'mark-page-selection': {
      await applyPageSelectionBulk(ctx, tid, button, selectionIdxs, false);
      return;
    }
    case 'keep-page-selection': {
      await applyPageSelectionBulk(ctx, tid, button, selectionIdxs, true);
      return;
    }
    case 'mark-retranslate': {
      const t = button.dataset.task;
      const idx = button.dataset.idx;
      try {
        await postJson(ledgerEntryPath(t, idx, 'retranslate'), { retranslate: true });
        showToast('已设为需重译', 'ok');
      } catch {
        showToast('设为需重译失败，请稍后重试', 'error');
      }
      ctx.loadRetranslate(t);
      ctx.loadReview();
      return;
    }
    case 'run-retranslate': {
      const t = button.dataset.task;
      try {
        const rr = await runTask(t);
        if (rr && rr.error === 'importing') showToast('任务正在导入，请等待导入完成后再运行', 'error');
        else if (rr && rr.error) showToast('启动失败：' + (rr.message || rr.error), 'error');
        else {
          state.notifyTaskId = String(t);
          state.notifyKind = '重译';
          showToast('已开始重译该词条', 'ok');
        }
      } catch (e) {
        showToast('操作失败：' + errorMessage(e), 'error');
      }
      ctx.loadRetranslate(t);
      ctx.loadReview();
      return;
    }
    case 'keep-original': {
      const t = button.dataset.task;
      const idx = button.dataset.idx;
      try {
        const r = await postJson(ledgerEntryPath(t, idx, 'retranslate'), { keepOriginal: true });
        if (r && r.error) throw new Error(String(r.error));
        showToast(r && r.backupSaved ? '已保留原文（旧译文已备份，可用「找回旧译文」恢复）' : '已保留原文', 'ok');
      } catch {
        showToast('保留原文失败，请稍后重试', 'error');
      }
      ctx.loadRetranslate(t);
      ctx.loadReview();
      return;
    }
    case 'restore-backup': {
      const t = button.dataset.task;
      const idx = button.dataset.idx;
      const backup = button.title || '';
      const preview = backup.length > 200 ? backup.slice(0, 200) + '…' : backup;
      if (!confirm('找回旧译文并覆盖当前译文？' + (preview ? '\n\n旧译文：' + preview : ''))) return;
      try {
        const r = await postJson(ledgerEntryPath(t, idx, 'restore-backup'), {});
        if (r && r.error) throw new Error(String(r.error));
        showToast('已找回旧译文', 'ok');
      } catch (e) {
        showToast('找回失败：' + errorMessage(e), 'error');
      }
      ctx.loadRetranslate(t);
      ctx.loadReview();
      return;
    }
    default:
      return;
  }
}

function renderRetranslateRows(
  ctx: AppContext,
  tbody: HTMLElement,
  entries: Record<string, unknown>[],
  tid: string,
  pageEntries: Record<string, unknown>[],
  selectionIdxs: number[],
  groupTitles: Record<string, string>,
): void {
  let lastGroup = '';
  pageEntries.forEach((e) => {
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
      toggleVersionCompare(btn, entries);
      return;
    }
    void handleRetranslateAction(ctx, tid, btn, action, selectionIdxs);
  };
}

export async function loadRetranslate(ctx: AppContext, taskId: unknown) {
  const sel = document.getElementById('rtTaskSelect') as HTMLSelectElement;
  const { tid } = await loadTaskSelect(sel, taskId);
  bindStartButton(ctx, tid);
  if (!tid) {
    const tbody = document.getElementById('rtBody') as HTMLElement;
    tbody.innerHTML = '<tr><td colspan="5"><span class="empty-note">暂无可用任务，请先导入或恢复任务</span></td></tr>';
    const pagerEl = document.getElementById('rtPager');
    if (pagerEl) pagerEl.innerHTML = '';
    return;
  }
  // 分两组展示：待选择（retranslated：新译文已生成、版本可选择/对比）
  // 与需重译（needs_retranslate：旧译文被判失效，仅作参照、不可回退选版）
  const data = tid ? await api('/tasks/' + encodeURIComponent(String(tid)) + '/versions?managed=1').catch(() => ({ entries: [] })) : { entries: [] };
  const allEntries = (Array.isArray(data.entries) ? data.entries : []) as Array<Record<string, unknown>>;
  const selectionEntries = allEntries.filter((e) => e.state === 'retranslated');
  const retranslateEntries = allEntries.filter((e) => e.state === 'needs_retranslate');
  const entries = [...selectionEntries, ...retranslateEntries];
  const tbody = document.getElementById('rtBody') as HTMLElement;
  tbody.innerHTML = '';
  const pg = state.pageState.retranslate;
  const rtPs = pageSizeFor('retranslate');
  const start = (pg - 1) * rtPs;
  const groupTitles: Record<string, string> = {
    selection: '待选择（' + selectionEntries.length + ' 条）：已生成候选译文，点「采用」使用该译文',
    retranslate: '需重译（' + retranslateEntries.length + ' 条）：原译文未过校验，仅供参照，不能选为译文；点「开始重译」重新翻译',
  };
  const pageEntries = entries.slice(start, start + rtPs);
  const selectionIdxs = pageEntries.filter((e) => e.state === 'retranslated').map((e) => Number(e.idx));
  renderRetranslateRows(ctx, tbody, entries, tid, pageEntries, selectionIdxs, groupTitles);
  pager('rtPager', entries.length, pg, (p: number) => {
    state.pageState.retranslate = p;
    ctx.loadRetranslate();
  }, pageSizeFor('retranslate'), 'retranslate');
}
