import { state, pageSizeFor } from '../state';
import { api } from '../api';
import { esc, reviewStatusOf, reviewStatusZh } from '../utils';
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
  // F1: 展示“需重译或已有重译版本”的词条（含已重译）
  const data = tid ? await api('/tasks/' + encodeURIComponent(String(tid)) + '/versions').catch(() => ({ entries: [] })) : { entries: [] };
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
      const label = esc(v.target || '-');
      return `<div style="margin:2px 0;"><span style="font-size:11px;color:#666;">v${i + 1}</span> ${label} <button data-action="select-version" data-version="${esc(v.id)}" data-task="${esc(tid)}" data-idx="${esc(e.idx)}" style="font-size:11px;">${v.selected ? '已选' : '选择'}</button></div>`;
    }).join('') || '<span style="color:#999;">无历史版本</span>';
    // diff 对比：原文 vs 重译（第一个版本 vs 最新版本）
    const firstVer = (Array.isArray(e.versions) ? (e.versions as Record<string, unknown>[])[0] : undefined);
    const latestVer = Array.isArray(e.versions) && e.versions.length > 1 ? (e.versions as Record<string, unknown>[])[e.versions.length - 1] : null;
    const diffHtml = (firstVer && latestVer && firstVer.target !== latestVer.target)
      ? `<details style="margin-top:4px;"><summary style="font-size:11px;cursor:pointer;color:#2563eb;">对比 v1 vs v${Array.isArray(e.versions) ? e.versions.length : 0}</summary>
         <div style="display:flex;gap:8px;margin-top:4px;">
           <div style="flex:1;max-width:160px;white-space:pre-wrap;font-size:11px;background:#fef2f2;padding:4px;border-radius:4px;">${esc(firstVer.target || '-')}</div>
           <div style="flex:1;max-width:160px;white-space:pre-wrap;font-size:11px;background:#f0fdf4;padding:4px;border-radius:4px;">${esc(latestVer.target || '-')}</div>
         </div></details>` : '';
    const st = reviewStatusOf(e);
    const statusLabel = reviewStatusZh(st);
    tr.innerHTML = `<td>${esc(tid)}</td><td>${esc(e.idx)}</td><td style="max-width:180px;white-space:pre-wrap;">${esc(e.source || '-')}</td><td style="max-width:180px;white-space:pre-wrap;">${esc(e.currentTarget || '-')} <span style="font-size:11px;color:#666;">(${esc(statusLabel)})</span></td><td style="max-width:320px;">${versionsHtml}${diffHtml}</td>
      <td>
        <button data-action="mark-retranslate" data-task="${esc(tid)}" data-idx="${esc(e.idx)}" style="font-size:11px;">需重译</button>
        <button data-action="keep-original" data-task="${esc(tid)}" data-idx="${esc(e.idx)}" style="font-size:11px;">保持原文</button>
        <span style="font-size:11px;color:#999;" title="选择版本后自动替换当前译文并删除其他版本">选择即应用</span>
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
        showToast('已保持原文（无需翻译）', 'ok');
      } catch { showToast('保持原文失败', 'error'); }
      ctx.loadRetranslate(t);
      ctx.loadReview();
    });
  });
}
