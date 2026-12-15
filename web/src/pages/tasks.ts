import { state } from '../state';
import { api, downloadWithAuth } from '../api';
import { esc, statusZh, statusBadge } from '../utils';
import { showToast, pager } from '../ui';

export async function loadTasks(ctx: AppContext, force: unknown) {
  const tasks = await api('/tasks').catch(() => []);
  const _rawTasks = Array.isArray(tasks) ? tasks : [];
  // 供任务页轮询兜底判定：存在运行中/导入中任务才定时拉列表（须在签名去重早返回之前更新）
  state.hasActiveTasks = _rawTasks.some((t) => t?.status === 'running' || t?.status === 'importing');
  const _sig = JSON.stringify({ d: _rawTasks, p: state.pageState.tasks });
  const _forced = !!force || state.forceTaskRender;
  state.forceTaskRender = false;
  if (!_forced && _sig === state.lastTasksSig) return;
  state.lastTasksSig = _sig;
  const tbody = document.getElementById('tasksBody')!;
  tbody.innerHTML = '';
  const allTasksRaw = _rawTasks;
  const seen = new Set();
  const allTasks = allTasksRaw.filter(t => {
    const id = String(t?.id ?? '');
    if (!id || seen.has(id)) return false;
    seen.add(id);
    return true;
  });
  const baseSel = document.getElementById('newTaskBase')!;
  if (baseSel) {
    const cur = baseSel.value;
    baseSel.innerHTML = '<option value="">无</option>' + allTasks.map(t => `<option value="${esc(t.id)}">任务 ${esc(t.id)}</option>`).join('');
    if (cur) baseSel.value = cur;
  }
  const kwEl = document.getElementById('tasksKeyword') as HTMLInputElement | null;
  const stEl = document.getElementById('tasksStatusFilter') as HTMLSelectElement | null;
  const kw = (kwEl?.value || '').trim().toLowerCase();
  const stf = stEl?.value || '';
  const filteredTasks = allTasks.filter(t => (!kw || String(t.id ?? '').toLowerCase().includes(kw) || String(t.name ?? '').toLowerCase().includes(kw)) && (!stf || t.status === stf));
  let pg = state.pageState.tasks;
  const maxPage = Math.max(1, Math.ceil(filteredTasks.length / state.PAGE_SIZE));
  if (pg > maxPage) { pg = maxPage; state.pageState.tasks = pg; }
  const start = (pg - 1) * state.PAGE_SIZE;
  const pageTasks = filteredTasks.slice(start, start + state.PAGE_SIZE);
  pageTasks.forEach(t => {
    const tr = document.createElement('tr');
    const importing = t.status === 'importing';
    const sc = (t.stateCounts && typeof t.stateCounts === 'object') ? t.stateCounts as Record<string, unknown> : {};
    const noTr = Number(sc.no_translation ?? 0) || 0;
    const gateFailed = Number(sc.gate_failed ?? 0) || 0;
    const rtPending = Number(t.pendingSelection ?? sc.retranslated ?? 0) || 0;
    const rtNeeds = Number(t.needsRetranslate ?? sc.needs_retranslate ?? 0) || 0;
    const rtDone = Number(t.retranslateDone ?? 0) || 0;
    const keptOriginal = Number(sc.kept_original ?? 0) || 0;
    const progressText = ((t.progress && t.progress !== '-') ? '已结算 ' + t.progress : (t.progress || '-'))
      + (noTr > 0 ? ` <span class="status-badge status-no_translation" title="纯数字/纯代码/命令词等规则跳过条目（已结算）">无需翻译 ${noTr}</span>` : '')
      + (keptOriginal > 0 ? ` <span class="status-badge status-kept_original" title="保留原文条目（已结算）">保留原文 ${keptOriginal}</span>` : '')
      + (gateFailed > 0 ? ` <span class="status-badge status-gate_failed" title="门禁未过、已回落原文的条目，可在检查翻译管理处置">门禁未过 ${gateFailed}</span>` : '')
      + (importing ? ' <span class="status-badge status-needs_retranslate">导入中</span>' : '')
      + (rtNeeds > 0 ? ` <span class="status-badge status-needs_retranslate" title="译文被判失效、待重新翻译的条目（旧译文仅作参照）">待重译 ${rtNeeds}</span>` : '')
      + (rtPending > 0 ? ` <span class="status-badge status-retranslated" title="重译已产生新译文、待选择版本的条目">待选择 ${rtPending}</span>` : '')
      + (rtDone > 0 ? ` <span class="status-badge status-translated" title="有重译历史的词条中已采纳译文的条目数">历史已采纳 ${rtDone}</span>` : '')
      + (Number(t.inFlight ?? 0) > 0 ? ` <span class="status-badge" title="翻译中使用的条数（并行 ${esc(t.inFlight)}/${esc(t.cap)}）与各节点条数">${(() => { const nc = Object.entries(t.nodeCounts || {}).filter(([, c]) => Number(c) > 0); const s = nc.length ? nc.map(([n, c]) => esc(n) + '节点：' + c).join('、') : esc((t.activeNodes || []).join('、')); return s ? ('（' + s + '）') : ''; })()}</span>` : '');
    const durMs = Number(t.runDurationMs ?? 0) || 0;
    const durText = durMs > 0 ? (() => { const s = Math.floor(durMs / 1000); const h = Math.floor(s / 3600); const m = Math.floor((s % 3600) / 60); const ss = s % 60; return (h > 0 ? `${h}小时${m}分` : `${m}:${String(ss).padStart(2, '0')}`) + (t.status === 'running' ? '（进行中）' : ''); })() : '-';
    tr.innerHTML = `
      <td>${esc(t.name || t.id)}</td><td>${statusBadge(t.status, statusZh(t.status))}</td><td>${progressText}</td><td>${new Date(t.created_at).toLocaleString()}</td><td>${durText}</td>
      <td>
        <div><span class="actions-label">跳转：</span>
        <button data-action="terms" data-id="${esc(t.id)}">术语管理</button>
        <button data-action="review" data-id="${esc(t.id)}">检查翻译管理</button>
        <button data-action="retranslate-mgmt" data-id="${esc(t.id)}">重译词条管理</button></div>
        <div><span class="actions-label">状态变更：</span>
        <button data-action="run" data-id="${esc(t.id)}" ${importing ? 'disabled title="导入完成后可开始翻译"' : ''}>开始翻译</button>
        <button data-action="export-download" data-id="${esc(t.id)}">下载产物</button>
        <button data-action="delete" data-id="${esc(t.id)}" ${t.status==='pending_delete'?'disabled':''}>删除</button></div>
      </td>`;
    tbody.appendChild(tr);
  });
  pager('tasksPager', filteredTasks.length, pg, (p: number) => { state.pageState.tasks = p; ctx.loadTasks(); });
  tbody.querySelectorAll('button').forEach((btn) => {
    btn.addEventListener('click', async () => {
      state.forceTaskRender = true;
      const id = btn.dataset.id as string;
      const action = btn.dataset.action;
      if (action === 'terms') { state.termScopeFilter = id as string; state.pageState.terms = 1; location.hash = '#/terms'; ctx.loadGlossary(); return; }
       if (action === 'reterms') {
         btn.disabled = true;
         try {
           showToast('正在重新进行术语分析…', 'ok');
           const r = await api('/tasks/' + id + '/terms/extract', { method: 'POST' });
           if (r && r.error) { showToast('术语分析失败：' + (r.message || r.error), 'error'); }
           else showToast('术语分析完成，共 ' + ((r && r.terms) ?? 0) + ' 个术语', 'ok');
         } catch (e) { showToast('术语分析失败：' + (e && (e as { message?: string })?.message ? (e as { message?: string })?.message : e), 'error'); }
         ctx.scheduleLoadAll();
         return;
       }
       if (action === 'review') { location.hash = '#/review'; ctx.loadReview(id); return; }
       if (action === 'retranslate-mgmt') { location.hash = '#/retranslate'; ctx.loadRetranslate(id); return; }
       if (action === 'progress') {
         const p = await api('/tasks/' + id + '/progress').catch(()=>null);
         showToast('进度：' + (p && p.stage ? p.stage : '未知'), 'ok');
         return;
       }
       if (action === 'export') {
         const ex = await api('/tasks/' + id + '/export').catch(()=>null);
         if (ex) {
           await downloadWithAuth('/artifacts/' + encodeURIComponent(String(id + '.json')) + '/download', id + '.json');
           showToast('已生成产物 ' + (Array.isArray(ex) ? ex.length : Object.keys(ex).length) + ' 条', 'ok');
         }
         return;
       }
        if (action === 'export-txt') {
          await downloadWithAuth('/tasks/' + encodeURIComponent(String(id)) + '/export?format=rvpacker-txt', id + '.txt').catch(() => downloadWithAuth('/artifacts/' + encodeURIComponent(String(id + '.txt')) + '/download', id + '.txt'));
          showToast('已生成 rvpacker TXT 产物 ' + id + '.txt', 'ok');
          ctx.scheduleLoadAll();
          return;
        }
        if (action === 'run' || action === 'resume') { // 继续翻译走 /run 真正重启循环（旧 /resume 只改状态）
         btn.disabled = true;
         try {
           const r = await api('/tasks/' + id + '/run', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ targetLang: 'zh-CN' }) });
           if (r && r.error === 'importing') { showToast('任务正在导入，请等待导入完成后再开始翻译', 'error'); ctx.scheduleLoadAll(); return; }
           if (r && r.error) { showToast('启动失败：' + (r.message || r.error), 'error'); ctx.scheduleLoadAll(); return; }
           showToast('已开始翻译', 'ok');
         } catch (e) { showToast('启动失败：' + (e && (e as { message?: string })?.message ? (e as { message?: string })?.message : e), 'error'); }
         ctx.scheduleLoadAll();
         return;
       }
        if (action === 'retry-failed') {
          btn.disabled = true;
          try {
            const rf = await api('/tasks/' + id + '/retry-failed', { method: 'POST' });
            if (rf && rf.error === 'importing') { showToast('任务正在导入，请等待导入完成后再操作', 'error'); ctx.scheduleLoadAll(); return; }
            if (rf && rf.error) { showToast('重置失败：' + (rf.message || rf.error), 'error'); ctx.scheduleLoadAll(); return; }
            const rr = await api('/tasks/' + id + '/run', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ targetLang: 'zh-CN' }) });
            if (rr && rr.error === 'importing') { showToast('任务正在导入，请等待导入完成后再运行', 'error'); ctx.scheduleLoadAll(); return; }
            if (rr && rr.error) { showToast('启动失败：' + (rr.message || rr.error), 'error'); ctx.scheduleLoadAll(); return; }
            state.notifyTaskId = String(id); state.notifyKind = '重试';
            showToast('已开始重译失败条目', 'ok');
          } catch (e) { showToast('操作失败：' + (e && (e as { message?: string })?.message ? (e as { message?: string })?.message : e), 'error'); }
          ctx.scheduleLoadAll();
          return;
        }
         if (action === 'retranslate-marked') {
           btn.disabled = true;
           try {
             const r = await api('/tasks/' + id + '/retranslate-marked', { method: 'POST' });
             if (r && r.error === 'importing') { showToast('任务正在导入，请等待导入完成后再操作', 'error'); ctx.scheduleLoadAll(); return; }
             if (r && r.ok && (r.count||0) > 0) {
               const rr = await api('/tasks/' + id + '/run', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ targetLang: 'zh-CN' }) });
               if (rr && rr.error === 'importing') { showToast('任务正在导入，请等待导入完成后再运行', 'error'); ctx.scheduleLoadAll(); return; }
               if (rr && rr.error) { showToast('启动失败：' + (rr.message || rr.error), 'error'); ctx.scheduleLoadAll(); return; }
               state.notifyTaskId = String(id); state.notifyKind = '重译';
               showToast('已重置 ' + r.count + ' 条标记词条并开始重译', 'ok');
             } else {
               showToast((r && (r.message||r.error)) || '无标记词条', r && r.error ? 'error' : 'ok');
             }
           } catch (e) { showToast('操作失败：' + (e && (e as { message?: string })?.message ? (e as { message?: string })?.message : e), 'error'); }
           ctx.scheduleLoadAll();
           return;
         }
       if (action === 'export-download') {
         try {
           await downloadWithAuth('/tasks/' + encodeURIComponent(String(id)) + '/export', String(id) + '.json');
           showToast('已生成并下载产物', 'ok');
         } catch (e) { showToast('下载失败：' + (e && (e as { message?: string })?.message ? (e as { message?: string })?.message : e), 'error'); }
         ctx.scheduleLoadAll();
         return;
       }
       if (action === 'delete' && !confirm('确认删除任务？')) return;
       const path = action === 'delete' ? '/tasks/' + id : '/tasks/' + id + '/' + action;
      const method = action === 'delete' ? 'DELETE' : 'POST';
      await api(path, { method }).catch(()=>{});
      const labels = { pause:'已暂停', resume:'已恢复', cancel:'已取消', run:'已开始翻译', delete:'已删除' };
      showToast((labels as Record<string, string>)[String(action)] || '操作完成', 'ok');
      ctx.scheduleLoadAll();
    });
  });
}
