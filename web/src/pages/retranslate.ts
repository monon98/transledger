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
  // F1: 展示“待选择或需重译”的词条（retranslated 现为待选择语义）
  const data = tid ? await api('/tasks/' + encodeURIComponent(String(tid)) + '/versions?managed=1').catch(() => ({ entries: [] })) : { entries: [] };
  const entries = (Array.isArray(data.entries) ? data.entries : []).filter((e: Record<string, unknown>) => {
    const hasVersions = Array.isArray(e.versions) && e.versions.length >= 2;
    const needs = e.state === 'needs_retranslate';
    const done = e.state === 'retranslated';
    return hasVersions || needs || done;
  });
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
  entries.slice(start, start + rtPs).forEach((e: Record<string, unknown>) => {
    const tr = document.createElement('tr');
    const versionsHtml = (Array.isArray(e.versions) ? (e.versions as Record<string, unknown>[]) : []).map((v: Record<string, unknown>, i: number) => {
      const full = String(v.target || '-');
      const label = esc(full.length > 120 ? full.slice(0, 120) + '…' : full);
      return `<div class="ver-row"><span class="ver-num">v${i + 1}</span> <span class="ver-target" title="${esc(full)}">${label}</span> <button class="small-btn" data-action="select-version" data-version="${esc(v.id)}" data-task="${esc(tid)}" data-idx="${esc(e.idx)}">${v.selected ? '已选' : '选择'}</button> <button class="small-btn" data-action="compare-version" data-version="${esc(v.id)}" data-idx="${esc(e.idx)}">对比</button></div>`;
    }).join('') || '<span class="empty-note">无历史版本</span>';
    const st = reviewStatusOf(e);
    const statusLabel = reviewStatusZh(st);
    tr.innerHTML = `<td>${esc(tid)}</td><td>${esc(e.idx)}</td><td class="cell-wrap-md">${esc(e.source || '-')}</td><td class="cell-wrap-md">${esc(e.currentTarget || '-')} <span class="note-faint">(${esc(statusLabel)})</span></td><td class="cell-versions">${versionsHtml}<div class="ver-compare" hidden></div></td>
      <td>
        <button class="small-btn" data-action="mark-retranslate" data-task="${esc(tid)}" data-idx="${esc(e.idx)}">需重译</button>
        <button class="small-btn" data-action="keep-original" data-task="${esc(tid)}" data-idx="${esc(e.idx)}">保持原文</button>
        <span class="note-faint" title="选择后将该版本设为当前译文并删除其他版本">选择即应用</span>
      </td>`;
    tbody.appendChild(tr);
  });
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
  tbody.querySelectorAll('button[data-action=keep-original]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const t = btn.dataset.task;
      const idx = btn.dataset.idx;
      try {
        const r = await api('/ledger/' + encodeURIComponent(String(t)) + '/' + idx + '/retranslate', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ keepOriginal: true }) });
        if (r && r.error) throw new Error(r.error);
        showToast('已保留原文（旧译文保留在历史版本中）', 'ok');
      } catch { showToast('保持原文失败', 'error'); }
      ctx.loadRetranslate(t);
      ctx.loadReview();
    });
  });
}
