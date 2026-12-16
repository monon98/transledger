import { state, pageSizeFor } from '../state';
import { api } from '../api';
import { esc, reviewStatusOf, reviewStatusZh, diffTokens } from '../utils';
import { showToast, pager } from '../ui';

export async function loadRetranslate(ctx: AppContext, taskId: unknown) {
  const sel = document.getElementById('rtTaskSelect')!;
  const tasks = await api('/tasks').catch(() => []);
  const cur = taskId || sel.value;
  sel.innerHTML = '';
  (Array.isArray(tasks) ? tasks : []).filter(t => !['pending_delete','deleted','cancelled'].includes(t.status)).forEach(t => {
    const opt = document.createElement('option');
    opt.value = t.id;
    opt.textContent = t.id + ' (' + t.status + ')';
    sel.appendChild(opt);
  });
  if (cur) sel.value = String(cur);
  const tid = (sel as HTMLSelectElement).value || '';
  // 分两组展示：待选择（retranslated：新译文已生成、版本可选择/对比）
  // 与待重译（needs_retranslate：旧译文被判失效，仅作参照、不可回退选版）
  const data = tid ? await api('/tasks/' + encodeURIComponent(String(tid)) + '/versions?managed=1').catch(() => ({ entries: [] })) : { entries: [] };
  const allEntries = (Array.isArray(data.entries) ? data.entries : []) as Array<Record<string, unknown>>;
  const selectionEntries = allEntries.filter((e) => e.state === 'retranslated');
  const retranslateEntries = allEntries.filter((e) => e.state === 'needs_retranslate');
  const entries = [...selectionEntries, ...retranslateEntries];
  const rtStartBtn = document.getElementById('rtStartBtn');
  if (rtStartBtn) {
    rtStartBtn.onclick = async () => {
      if (!tid) { showToast('请先选择任务', 'error'); return; }
      (rtStartBtn as HTMLButtonElement).disabled = true;
      try {
        const r = await api('/tasks/' + encodeURIComponent(String(tid)) + '/retranslate-marked', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({}) });
        if (r && r.error === 'importing') { showToast('任务正在导入，请等待导入完成后再操作', 'error'); ctx.loadRetranslate(); return; }
        if (r && r.ok && (r.count || 0) > 0) {
          const rr = await api('/tasks/' + encodeURIComponent(String(tid)) + '/run', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ targetLang: 'zh-CN' }) });
          if (rr && rr.error === 'importing') { showToast('任务正在导入，请等待导入完成后再运行', 'error'); }
          else if (rr && rr.error) { showToast('启动失败：' + (rr.message || rr.error), 'error'); }
          else { state.notifyTaskId = String(tid); state.notifyKind = '重译'; showToast('已重置 ' + r.count + ' 条标记词条并开始重译', 'ok'); }
        } else {
          showToast((r && (r.message || r.error)) || '无标记词条', r && r.error ? 'error' : 'ok');
        }
      } catch (e) { showToast('操作失败：' + (e && (e as { message?: string })?.message ? (e as { message?: string })?.message : e), 'error'); }
      (rtStartBtn as HTMLButtonElement).disabled = false;
      ctx.loadRetranslate(); ctx.loadReview();
    };
  }
  const tbody = document.getElementById('rtBody')!;
  tbody.innerHTML = '';
  const pg = state.pageState.retranslate;
  const rtPs = pageSizeFor('retranslate');
  const start = (pg - 1) * rtPs;
  const groupTitles: Record<string, string> = {
    selection: '待选择版本（' + selectionEntries.length + ' 条）：新译文已生成，点「选择」采纳该版本',
    retranslate: '待重译（' + retranslateEntries.length + ' 条）：旧译文被判失效，仅作参照、不能回退选版，点「开始重译」生成新译文',
  };
  const nrReasonMap: Record<string, string> = { manual: '手动标记', qa: '校验未过', term: '术语不符', 'term+qa': '术语+校验', glossary: '术语变更', revalidate: '复核释放' };
  const pageEntries = entries.slice(start, start + rtPs);
  const pageSelectionIdxs = pageEntries.filter((e) => e.state === 'retranslated').map((e) => Number(e.idx));
  let lastGroup = '';
  pageEntries.forEach((e: Record<string, unknown>) => {
    const group = e.state === 'retranslated' ? 'selection' : 'retranslate';
    if (group !== lastGroup) {
      lastGroup = group;
      const gr = document.createElement('tr');
      gr.className = 'rt-group-row';
      const bulkBtn = group === 'selection' && pageSelectionIdxs.length > 0
        ? ' <button class="small-btn" data-action="mark-page-selection">本页全部置为需重译（' + pageSelectionIdxs.length + ' 条）</button> <button class="small-btn" data-action="keep-page-selection">本页全部保留原文（' + pageSelectionIdxs.length + ' 条）</button>'
        : '';
      gr.innerHTML = '<td colspan="5">' + esc(groupTitles[group]) + bulkBtn + '</td>';
      tbody.appendChild(gr);
    }
    const tr = document.createElement('tr');
    const versionList = (Array.isArray(e.versions) ? (e.versions as Record<string, unknown>[]) : []);
    const versionsHtml = versionList.map((v: Record<string, unknown>, i: number) => {
      const full = String(v.target || '-');
      const label = esc(full.length > 120 ? full.slice(0, 120) + '…' : full);
      if (group === 'retranslate') {
        // 待重译组：版本仅只读参照，不给选择/对比入口（旧版本已随标记清除，正常为空）
        return `<div class="ver-row"><span class="ver-num">v${i + 1}</span> <span class="ver-target" title="${esc(full)}">${label}</span></div>`;
      }
      return `<div class="ver-row"><span class="ver-num">v${i + 1}</span> <span class="ver-target" title="${esc(full)}">${label}</span> <button class="small-btn" data-action="select-version" data-version="${esc(v.id)}" data-task="${esc(tid)}" data-idx="${esc(e.idx)}">${v.selected ? '已选' : '选择'}</button> <button class="small-btn" data-action="compare-version" data-version="${esc(v.id)}" data-idx="${esc(e.idx)}">对比</button></div>`;
    }).join('') || (group === 'retranslate' ? '<span class="empty-note">无历史版本（标记时已清除，旧译文见译文列）</span>' : '<span class="empty-note">无历史版本</span>');
    let targetCell: string;
    let actionsCell: string;
    if (group === 'retranslate') {
      const reasonParts: string[] = [];
      const reasonLabel = nrReasonMap[String(e.stateReason || '')] || '';
      if (reasonLabel) reasonParts.push('标记原因：' + reasonLabel);
      if (e.error) reasonParts.push('失败检查：' + String(e.error));
      targetCell = `${esc(e.currentTarget || '-')} <span class="note-faint">(旧译文参照${reasonParts.length ? ' · ' + esc(reasonParts.join(' · ')) : ''})</span>`;
      actionsCell = `<button class="small-btn" data-action="run-retranslate" data-task="${esc(tid)}" data-idx="${esc(e.idx)}">开始重译</button> <button class="small-btn" data-action="keep-original" data-task="${esc(tid)}" data-idx="${esc(e.idx)}">保持原文</button>`;
    } else {
      const st = reviewStatusOf(e);
      const statusLabel = reviewStatusZh(st);
      targetCell = `${esc(e.currentTarget || '-')} <span class="note-faint">(${esc(statusLabel)})</span>`;
      actionsCell = `<button class="small-btn" data-action="mark-retranslate" data-task="${esc(tid)}" data-idx="${esc(e.idx)}">需重译</button> <button class="small-btn" data-action="keep-original" data-task="${esc(tid)}" data-idx="${esc(e.idx)}">保持原文</button>`;
    }
    tr.innerHTML = `<td>${esc(e.idx)}</td><td class="cell-wrap-md">${esc(e.source || '-')}</td><td class="cell-wrap-md">${targetCell}</td><td class="cell-versions">${versionsHtml}<div class="ver-compare" hidden></div></td>
      <td>${actionsCell}</td>`;
    tbody.appendChild(tr);
  });
  if (entries.length === 0) {
    const tr = document.createElement('tr');
    tr.innerHTML = '<td colspan="5"><span class="empty-note">无待选择或待重译词条</span></td>';
    tbody.appendChild(tr);
  }
  pager('rtPager', entries.length, pg, (p: number) => { state.pageState.retranslate = p; ctx.loadRetranslate(); }, pageSizeFor('retranslate'), 'retranslate');

  tbody.querySelectorAll('button[data-action=select-version]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const t = btn.dataset.task;
      const vid = btn.dataset.version;
      try {
        await api('/tasks/' + encodeURIComponent(String(t)) + '/versions/' + vid + '/select', { method: 'POST' });
        showToast('已替换当前译文', 'ok');
      } catch { showToast('选择失败', 'error'); }
      ctx.loadRetranslate(t);
      ctx.loadReview();
    });
  });
  tbody.querySelectorAll('button[data-action=compare-version]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const tr = btn.closest('tr');
      const box = tr?.querySelector('.ver-compare') as HTMLElement | null;
      if (!box) return;
      if (!box.hidden) { box.hidden = true; box.innerHTML = ''; return; }
      const idx = Number(btn.dataset.idx);
      const entry = entries.find((x: Record<string, unknown>) => Number(x.idx) === idx);
      const ver = (Array.isArray(entry?.versions) ? (entry.versions as Record<string, unknown>[]) : []).find((v) => String(v.id) === String(btn.dataset.version));
      if (!entry || !ver) return;
      const cur = String(entry.currentTarget ?? '');
      const tgt = String(ver.target ?? '');
      const parts = diffTokens(cur, tgt);
      const side = (want: 'del' | 'ins'): string => parts.filter((p) => p.type === 'eq' || p.type === want).map((p) => p.type === 'eq' ? esc(p.text) : '<span class="' + (want === 'del' ? 'diff-del' : 'diff-ins') + '">' + esc(p.text) + '</span>').join('');
      box.innerHTML = '<div class="ver-compare-cols"><div class="ver-compare-col"><div class="ver-compare-title">当前译文</div>' + (side('del') || esc(cur || '-')) + '</div><div class="ver-compare-col"><div class="ver-compare-title">' + esc(String(ver.node_id ?? ver.nodeId ?? '版本')) + '</div>' + (side('ins') || esc(tgt || '-')) + '</div></div>';
      box.hidden = false;
    });
  });
  tbody.querySelectorAll('button[data-action=mark-page-selection]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      if (!tid || pageSelectionIdxs.length === 0) return;
      if (!confirm('将本页 ' + pageSelectionIdxs.length + ' 条待选择全部置为需重译？候选版本将清除，随后可开始重译生成新译文。')) return;
      const btnEl = btn as HTMLButtonElement;
      btnEl.disabled = true;
      let okCount = 0; let failCount = 0;
      for (const idx of pageSelectionIdxs) {
        try {
          const r = await api('/ledger/' + encodeURIComponent(String(tid)) + '/' + idx + '/retranslate', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ retranslate: true }) });
          if (r && r.error) failCount++; else okCount++;
        } catch { failCount++; }
      }
      showToast('已将 ' + okCount + ' 条待选择置为需重译' + (failCount > 0 ? '，' + failCount + ' 条失败' : ''), failCount > 0 ? 'error' : 'ok');
      ctx.loadRetranslate(String(tid));
      ctx.loadReview();
    });
  });
  tbody.querySelectorAll('button[data-action=keep-page-selection]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      if (!tid || pageSelectionIdxs.length === 0) return;
      if (!confirm('将本页 ' + pageSelectionIdxs.length + ' 条待选择全部保留原文？版本行将被删除。')) return;
      const btnEl = btn as HTMLButtonElement;
      btnEl.disabled = true;
      let okCount = 0; let failCount = 0;
      for (const idx of pageSelectionIdxs) {
        try {
          const r = await api('/ledger/' + encodeURIComponent(String(tid)) + '/' + idx + '/retranslate', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ keepOriginal: true }) });
          if (r && r.error) failCount++; else okCount++;
        } catch { failCount++; }
      }
      showToast('已将 ' + okCount + ' 条保留原文' + (failCount > 0 ? '，' + failCount + ' 条失败' : ''), failCount > 0 ? 'error' : 'ok');
      ctx.loadRetranslate(String(tid));
      ctx.loadReview();
    });
  });
  tbody.querySelectorAll('button[data-action=mark-retranslate]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const t = btn.dataset.task;
      const idx = btn.dataset.idx;
      try {
        await api('/ledger/' + encodeURIComponent(String(t)) + '/' + idx + '/retranslate', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ retranslate: true }) });
        showToast('已标记需重译', 'ok');
      } catch { showToast('标记失败', 'error'); }
      ctx.loadRetranslate(t);
      ctx.loadReview();
    });
  });
  tbody.querySelectorAll('button[data-action=run-retranslate]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const t = btn.dataset.task;
      try {
        const rr = await api('/tasks/' + encodeURIComponent(String(t)) + '/run', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ targetLang: 'zh-CN' }) });
        if (rr && rr.error === 'importing') { showToast('任务正在导入，请等待导入完成后再运行', 'error'); }
        else if (rr && rr.error) { showToast('启动失败：' + (rr.message || rr.error), 'error'); }
        else { state.notifyTaskId = String(t); state.notifyKind = '重译'; showToast('已开始重译队列中的待重译条目', 'ok'); }
      } catch (e) { showToast('操作失败：' + (e && (e as { message?: string })?.message ? (e as { message?: string })?.message : e), 'error'); }
      ctx.loadRetranslate(t);
      ctx.loadReview();
    });
  });
  tbody.querySelectorAll('button[data-action=keep-original]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const t = btn.dataset.task;
      const idx = btn.dataset.idx;
      try {
        const r = await api('/ledger/' + encodeURIComponent(String(t)) + '/' + idx + '/retranslate', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ keepOriginal: true }) });
        if (r && r.error) throw new Error(r.error);
        showToast('已保留原文', 'ok');
      } catch { showToast('保持原文失败', 'error'); }
      ctx.loadRetranslate(t);
      ctx.loadReview();
    });
  });
}
