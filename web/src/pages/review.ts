import { state, pageSizeFor } from '../state';
import { api } from '../api';
import { esc, reviewStatusOf, reviewStatusZh, statusBadge, failureTypeZh } from '../utils';
import { showToast, pager } from '../ui';

export async function loadReview(ctx: AppContext, taskId: unknown) {
  const sel = document.getElementById('reviewTaskSelect')!;
  // populate task select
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
  const tbody = document.getElementById('reviewBody')!;
  tbody.innerHTML = '';
  let pageEntries: Array<Record<string, unknown>> = [];
  let totalFiltered = 0;
  let serverCounts: Record<string, number> | null = null;
  let summaryRows: Record<string, unknown>[] = [];
  if (data && !Array.isArray(data) && Array.isArray(data.rows)) {
    totalFiltered = Number(data.total || 0);
    serverCounts = (data.counts && typeof data.counts === 'object') ? data.counts : null;
    const maxPage = Math.max(1, Math.ceil(totalFiltered / reviewPs0));
    if (pg0 > maxPage && totalFiltered > 0) { state.pageState.review = maxPage; return ctx.loadReview(); }
    pageEntries = data.rows;
  } else {
    // 旧后端回退：整表拉取后前端过滤（新后端恒走 paged 分支，此支仅作版本错配兜底）
    const rows = (Array.isArray(data) ? data : []) as Record<string, unknown>[];
    summaryRows = rows;
    const filtered = rows.filter(r => {
      const st = reviewStatusOf(r);
      if (statusFilter === 'all') return true;
      return st === statusFilter;
    }).filter(r => {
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
  const reviewPs = reviewPs0;
  const markBtn = document.getElementById('reviewMarkPageBtn')!;
  if (markBtn) {
    markBtn.disabled = !pageEntries.length;
    markBtn.onclick = async () => {
      if (!pageEntries.length) return;
      if (!confirm('将当前分页 ' + pageEntries.length + ' 条全部置为需重译？')) return;
      markBtn.disabled = true;
      try {
        const res = await api('/ledger/batch-retranslate', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ entries: pageEntries.map(r => ({ taskId: r.task_id, idx: r.idx })) }) });
        showToast('已置为需重译 ' + ((res && res.affected) ?? pageEntries.length) + ' 条', 'ok');
      } catch { showToast('批量标记失败', 'error'); }
      ctx.loadReview(); ctx.loadRetranslate();
    };
  }
  const keepPageBtn = document.getElementById('reviewKeepPageBtn')!;
  if (keepPageBtn) {
    keepPageBtn.disabled = !pageEntries.length;
    keepPageBtn.onclick = async () => {
      if (!pageEntries.length) return;
      if (!confirm('将当前分页 ' + pageEntries.length + ' 条全部保留原文（译文回退原文）？')) return;
      keepPageBtn.disabled = true;
      try {
        const res = await api('/ledger/batch-keep-original', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ entries: pageEntries.map(r => ({ taskId: r.task_id, idx: r.idx })) }) });
        showToast('已保留原文 ' + ((res && res.affected) ?? pageEntries.length) + ' 条', 'ok');
      } catch { showToast('批量保留原文失败', 'error'); }
      ctx.loadReview(); ctx.loadRetranslate();
    };
  }
  const translatedPageBtn = document.getElementById('reviewTranslatedPageBtn')!;
  if (translatedPageBtn) {
    translatedPageBtn.disabled = !pageEntries.length;
    translatedPageBtn.onclick = async () => {
      if (!pageEntries.length) return;
      if (!confirm('将当前分页 ' + pageEntries.length + ' 条全部置为翻译完成（仅对需重译条目生效）？')) return;
      translatedPageBtn.disabled = true;
      try {
        const res = await api('/ledger/batch-translated', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ entries: pageEntries.map(r => ({ taskId: r.task_id, idx: r.idx })) }) });
        showToast('已置为翻译完成 ' + ((res && res.affected) ?? pageEntries.length) + ' 条', 'ok');
      } catch { showToast('批量置为翻译完成失败', 'error'); }
      ctx.loadReview(); ctx.loadRetranslate();
    };
  }
  const validateCancelBtn = document.getElementById('reviewValidateCancelBtn') as HTMLButtonElement | null;
  let activeValidateJobId: string | null = null;
  if (validateCancelBtn) {
    validateCancelBtn.onclick = async () => {
      if (!activeValidateJobId) return;
      if (!confirm('取消正在运行的全量校验？已校验条目的结果保留，未校验部分不变。')) return;
      try { await api('/ledger/validate-all/' + encodeURIComponent(activeValidateJobId) + '/cancel', { method: 'POST' }); showToast('已请求取消校验', 'ok'); } catch { showToast('取消校验失败', 'error'); }
    };
  }
  const validateBtn = document.getElementById('reviewValidateBtn')!;
  if (validateBtn) {
    validateBtn.disabled = !tid;
    validateBtn.onclick = async () => {
      if (!tid) return;
      if (!confirm('将对当前任务全部条目跑一遍全量校验（手动调整到最终状态的条目除外；未过门禁的置为需重译，复检通过的需重译条目恢复已译）；同时复核释放误保留原文/门禁未过/误跳过条目？')) return;
      validateBtn.disabled = true;
      const origLabel = validateBtn.textContent;
      try {
        const start = await api('/ledger/validate-all', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ taskId: tid, async: true }) });
        let jobId = start?.jobId;
        activeValidateJobId = jobId ?? null;
        if (validateCancelBtn) validateCancelBtn.style.display = '';
        if (start?.error && !jobId) throw new Error(String(start.error));
        let res = start?.summary ?? null;
        for (let i = 0; i < 1200 && !res; i++) {
          const job = await api('/ledger/validate-all/' + encodeURIComponent(String(jobId)));
          if (job?.error && !job?.status) throw new Error(String(job.error));
          if (job?.status === 'done') { res = job.summary; break; }
          if (job?.status === 'failed') throw new Error(String(job?.error || '校验失败'));
          if (job?.status === 'cancelled') throw new Error('校验已取消');
          const pct = job?.total ? Math.min(99, Math.floor(((job.processed ?? 0) / job.total) * 100)) : 0;
          const etaMs = job?.etaMs;
          const etaText = (typeof etaMs === 'number' && etaMs > 0) ? ' · 约剩 ' + Math.floor(etaMs / 60000) + ':' + String(Math.floor((etaMs % 60000) / 1000)).padStart(2, '0') : '';
          validateBtn.textContent = '全量校验中 ' + (job?.processed ?? 0) + '/' + (job?.total ?? '?') + '（' + pct + '%）' + etaText;
          await new Promise((r) => setTimeout(r, 1500));
        }
        if (!res) { showToast('全量校验仍在后台运行，可稍后刷新查看结果', 'error'); }
        else {
          const br = (res && res.byReason) || {};
          const validateDetail = '校验完成：共 ' + ((res && res.checked) ?? 0) + ' 条，通过 ' + ((res && res.passed) ?? 0) + '，置为需重译 ' + ((res && res.needsRetranslate) ?? 0) + '（术语 ' + (br.term || 0) + ' / 质量 ' + (br.qa || 0) + ' / 两者 ' + (br.term_qa || 0) + '）；复核释放保留原文 ' + ((res && res.releasedKept) ?? 0) + ' 条、无需翻译 ' + ((res && res.releasedNoTranslation) ?? 0) + ' 条' + ((res && res.releasedToNoTranslation) ? '、转无需翻译 ' + res.releasedToNoTranslation + ' 条' : '') + ((res && res.restoredNeeds) ? '、恢复已译 ' + res.restoredNeeds + ' 条' : '') + ((res && res.resetUntranslated) ? '、空译文降待译 ' + res.resetUntranslated + ' 条' : '') + ((res && res.byCheck && Object.keys(res.byCheck).length) ? '；失败检查项：' + Object.entries(res.byCheck).map(([k, n]) => k + ' ' + n).join('、') : '') + ((res && res.byDisposition && ((res.byDisposition.toNoTranslation || 0) + (res.byDisposition.toKeptOriginal || 0)) > 0) ? '；转无需翻译 ' + (res.byDisposition.toNoTranslation || 0) + ' 条、转保留原文 ' + (res.byDisposition.toKeptOriginal || 0) + ' 条' : '');
          const validateSummaryEl = document.getElementById('reviewValidateSummary');
          if (validateSummaryEl) { validateSummaryEl.textContent = validateDetail + '（' + new Date().toLocaleString() + '）'; validateSummaryEl.style.display = ''; }
          showToast('校验完成，详情见下方汇总', 'ok');
        }
      } catch (e) { const failText = '全量校验失败：' + (e && (e as { message?: string })?.message ? (e as { message?: string })?.message : e); const failEl = document.getElementById('reviewValidateSummary'); if (failEl) { failEl.textContent = failText + '（' + new Date().toLocaleString() + '）'; failEl.style.display = ''; } showToast(failText, 'error'); }
      finally { validateBtn.disabled = false; validateBtn.textContent = origLabel; activeValidateJobId = null; if (validateCancelBtn) validateCancelBtn.style.display = 'none'; }
      ctx.loadReview(); ctx.loadRetranslate();
    };
  }
  const reviewRunBtn = document.getElementById('reviewRunBtn')!;
  const reviewPauseBtn = document.getElementById('reviewPauseBtn')!;
  const reviewRetryBtn = document.getElementById('reviewRetryFailedBtn')!;
  const curTaskStatus = (Array.isArray(tasks) ? tasks : []).find((t) => String(t.id) === String(tid))?.status;
  if (reviewRunBtn) {
    reviewRunBtn.disabled = !tid || ['running','importing','done','cancelled','failed','pending_delete'].includes(String(curTaskStatus ?? ''));
    reviewRunBtn.onclick = async () => {
      if (!tid) return;
      reviewRunBtn.disabled = true;
      try {
        const r = await api('/tasks/' + encodeURIComponent(String(tid)) + '/run', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ targetLang: 'zh-CN' }) });
        if (r && r.error === 'importing') { showToast('任务正在导入，请等待导入完成后再开始翻译', 'error'); }
        else if (r && r.error) { showToast('启动失败：' + (r.message || r.error), 'error'); }
        else showToast('已开始翻译', 'ok');
      } catch (e) { showToast('启动失败：' + (e && (e as { message?: string })?.message ? (e as { message?: string })?.message : e), 'error'); }
      ctx.loadReview(); ctx.loadRetranslate();
    };
  }
  if (reviewPauseBtn) {
    reviewPauseBtn.disabled = !tid || !['running','importing','pending'].includes(String(curTaskStatus ?? ''));
    reviewPauseBtn.onclick = async () => {
      if (!tid) return;
      await api('/tasks/' + encodeURIComponent(String(tid)) + '/pause', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({}) }).catch(()=>{});
      showToast('已暂停', 'ok');
      ctx.loadReview(); ctx.loadRetranslate();
    };
  }
  if (reviewRetryBtn) {
    reviewRetryBtn.disabled = !tid || String(curTaskStatus ?? '') !== 'failed';
    reviewRetryBtn.onclick = async () => {
      if (!tid) return;
      reviewRetryBtn.disabled = true;
      try {
        const rf = await api('/tasks/' + encodeURIComponent(String(tid)) + '/retry-failed', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({}) });
        if (rf && rf.error === 'importing') { showToast('任务正在导入，请等待导入完成后再操作', 'error'); ctx.loadReview(); return; }
        if (rf && rf.error) { showToast('重置失败：' + (rf.message || rf.error), 'error'); ctx.loadReview(); return; }
        const rr = await api('/tasks/' + encodeURIComponent(String(tid)) + '/run', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ targetLang: 'zh-CN' }) });
        if (rr && rr.error === 'importing') { showToast('任务正在导入，请等待导入完成后再运行', 'error'); }
        else if (rr && rr.error) { showToast('启动失败：' + (rr.message || rr.error), 'error'); }
        else { state.notifyTaskId = String(tid); state.notifyKind = '重试'; showToast('已开始重译失败条目', 'ok'); }
      } catch (e) { showToast('操作失败：' + (e && (e as { message?: string })?.message ? (e as { message?: string })?.message : e), 'error'); }
      ctx.loadReview(); ctx.loadRetranslate();
    };
  }
  pageEntries.forEach(r => {
    const tr = document.createElement('tr');
    const st = reviewStatusOf(r);
    const failType = (r.error && st === 'failed') ? failureTypeZh(r.error) : '';
    const nrReasonMap: Record<string, string> = { manual: '手动标记', qa: '校验未过', term: '术语不符', 'term+qa': '术语+校验', glossary: '术语变更', revalidate: '复核释放' };
    const nrReason = st === 'needs_retranslate' ? (nrReasonMap[String(r.state_reason || '')] || '') : '';
    const label = st === 'failed' && failType ? `${reviewStatusZh(st)}（${failType}）` : nrReason ? `${reviewStatusZh(st)}（${nrReason}）` : reviewStatusZh(st);
    const canMark = st !== 'no_translation' && st !== 'untranslated';
    const manualBadge = (String(r.origin || '') === 'manual' || String(r.state_reason || '') === 'manual_keep') ? ' <span class="manual-badge" title="手动录入/手动选择，豁免自动校验与术语联动重置">手动</span>' : '';
    tr.innerHTML = `<td>${esc(r.idx)}</td><td class="cell-wrap">${esc(r.source || '-')}</td><td class="cell-wrap">${esc(r.target || '-')}</td><td>${statusBadge(st, label)}${manualBadge}</td>
      <td>
        <button data-action="keep-original" data-task="${esc(r.task_id)}" data-idx="${esc(r.idx)}">不翻译</button>
        ${canMark ? `<button data-action="mark" data-task="${esc(r.task_id)}" data-idx="${esc(r.idx)}" ${st !== 'needs_retranslate' ? '' : 'disabled'}>置为需重译</button>` : ''}
        <button data-action="unmark" data-task="${esc(r.task_id)}" data-idx="${esc(r.idx)}" ${canMark ? '' : 'disabled'}>置为翻译完成</button>
        ${st === 'no_translation' ? `<button data-action="manual-translate" data-task="${esc(r.task_id)}" data-idx="${esc(r.idx)}">翻译</button> <button data-action="manual-target" data-task="${esc(r.task_id)}" data-idx="${esc(r.idx)}">手动译文</button> <button data-action="mark-no-translation" data-task="${esc(r.task_id)}" data-idx="${esc(r.idx)}">置为需重译</button>` : ''}
      </td>`;
    tbody.appendChild(tr);
  });

  pager('reviewPager', totalFiltered, pg, (p: number) => { state.pageState.review = p; ctx.loadReview(); }, pageSizeFor('review'), 'review');
  const summary = document.getElementById('reviewSummary')!;
  if (summary) {
    const counts: Record<string, number> = { untranslated:0, translated:0, needs_retranslate:0, retranslated:0, no_translation:0, kept_original:0, failed:0 };
    let totalAll = 0;
    if (serverCounts) {
      for (const [k, v] of Object.entries(serverCounts)) { if (k in counts) counts[k] = Number(v) || 0; totalAll += Number(v) || 0; }
    } else {
      summaryRows.forEach(r => { const st = reviewStatusOf(r); counts[st] = (counts[st] || 0) + 1; });
      totalAll = summaryRows.length;
    }
    const parts = [
      ['no_translation','无需翻译'],['untranslated','未翻译'],['translated','翻译完成'],['needs_retranslate','需重译'],['retranslated','待选择'],['kept_original','保留原文'],['failed','翻译失败']
    ].map(([k,label]) => ({ k, label, n: counts[k] || 0 }));
    const shown = parts.filter(p => p.n > 0 || p.k === 'no_translation');
    summary.textContent = `共 ${totalAll} 条` + (shown.length ? ' · ' + shown.map(p => `${p.label} ${p.n}`).join(' · ') : '');
  }

  tbody.querySelectorAll('button[data-action=mark]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const tid = btn.dataset.task;
      const idx = btn.dataset.idx;
      try {
        await api('/ledger/' + encodeURIComponent(String(tid)) + '/' + idx + '/retranslate', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ retranslate: true }) });
        showToast('已标记需重译', 'ok');
      } catch { showToast('标记失败，请稍后重试', 'error'); }
      ctx.loadReview();
      ctx.loadRetranslate();
    });
  });
  tbody.querySelectorAll('button[data-action=unmark]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const tid = btn.dataset.task;
      const idx = btn.dataset.idx;
      try {
        await api('/ledger/' + encodeURIComponent(String(tid)) + '/' + idx + '/retranslate', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ retranslate: false }) });
        showToast('已置为翻译完成', 'ok');
      } catch { showToast('操作失败，请稍后重试', 'error'); }
      ctx.loadReview();
      ctx.loadRetranslate();
    });
  });
  tbody.querySelectorAll('button[data-action=mark-no-translation]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const tid = btn.dataset.task;
      const idx = btn.dataset.idx;
      try {
        await api('/ledger/' + encodeURIComponent(String(tid)) + '/' + idx + '/retranslate', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ retranslate: true }) });
        showToast('已置为需重译', 'ok');
      } catch { showToast('操作失败，请稍后重试', 'error'); }
      ctx.loadReview();
      ctx.loadRetranslate();
    });
  });
  tbody.querySelectorAll('button[data-action=manual-target]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const tid = btn.dataset.task; const idx = btn.dataset.idx;
      const text = prompt('请输入译文');
      if (text === null) return;
      if (!text.trim()) { showToast('译文不能为空', 'error'); return; }
      try {
        await api('/ledger/' + encodeURIComponent(String(tid)) + '/' + idx + '/apply-translation', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text }) });
        showToast('译文已保存', 'ok');
      } catch { showToast('保存失败，请稍后重试', 'error'); }
      ctx.loadReview(); ctx.loadRetranslate();
    });
  });
  tbody.querySelectorAll('button[data-action=manual-translate]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const tid = btn.dataset.task; const idx = btn.dataset.idx;
      btn.disabled = true; btn.textContent = '翻译中…';
      try {
        const r = await api('/ledger/' + encodeURIComponent(String(tid)) + '/' + idx + '/translate-candidates', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
        const cands = (r && Array.isArray(r.candidates)) ? r.candidates : [];
        const missing = (r && Array.isArray(r.missingNodes)) ? r.missingNodes : [];
        if (missing.length) { showToast('未全部输出译文，缺失节点：' + missing.join('、') + '（保持原文）', 'error'); ctx.loadReview(); return; }
        if (!cands.length) { showToast('无可用翻译候选（保持原文）', 'error'); ctx.loadReview(); return; }
        const lines = cands.map((c: Record<string, unknown>, i: number) => (i + 1) + '. [' + c.nodeId + '] ' + c.text);
        const pick = prompt('请选择译文（输入序号，取消则保持原文）：\n' + lines.join('\n'));
        if (pick === null || !pick.trim()) { showToast('已取消，保持原文', 'ok'); ctx.loadReview(); return; }
        const n = parseInt(pick, 10);
        if (!Number.isFinite(n) || n < 1 || n > cands.length) { showToast('序号无效，保持原文', 'error'); ctx.loadReview(); return; }
        const chosen = cands[n - 1];
        await api('/ledger/' + encodeURIComponent(String(tid)) + '/' + idx + '/apply-translation', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: chosen.text, nodeId: chosen.nodeId }) });
        showToast('已选用 ' + chosen.nodeId + ' 译文', 'ok');
      } catch (e) { showToast('翻译失败：' + (e && (e as { message?: string })?.message ? (e as { message?: string })?.message : e), 'error'); }
      ctx.loadReview(); ctx.loadRetranslate();
    });
  });
  tbody.querySelectorAll('button[data-action=keep-original]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const tid = btn.dataset.task; const idx = btn.dataset.idx;
      try {
        const r = await api('/ledger/' + encodeURIComponent(String(tid)) + '/' + idx + '/retranslate', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ keepOriginal: true }) });
        if (r && r.error) throw new Error(r.error);
        showToast('已保留原文（译文回退原文，旧译文保留在历史版本中）', 'ok');
      } catch { showToast('保留原文失败，请稍后重试', 'error'); }
      ctx.loadReview(); ctx.loadRetranslate();
    });
  });
}
