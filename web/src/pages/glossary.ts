import { state, pageSizeFor } from '../state';
import { api } from '../api';
import { esc } from '../utils';
import { showToast, pager } from '../ui';

type TermSaveResponse = { reset?: number; skippedManual?: number; translated?: string; pendingTranslation?: boolean; translationError?: string } | null;

let activeSingleTerm: string | null = null;

function syncSingleTermButtons(): void {
  document.querySelectorAll<HTMLButtonElement>('button[data-action="translate-term"]').forEach((btn) => {
    btn.disabled = activeSingleTerm !== null;
    btn.textContent = activeSingleTerm !== null && btn.dataset.term === activeSingleTerm ? '翻译中…' : '翻译';
  });
  const allBtn = document.getElementById('translateAllTermsBtn') as HTMLButtonElement | null;
  const pendingBtn = document.getElementById('translatePendingTermsBtn') as HTMLButtonElement | null;
  if (allBtn) allBtn.disabled = activeSingleTerm !== null;
  if (pendingBtn) pendingBtn.disabled = activeSingleTerm !== null;
}

type SingleTermProgress = { setPhase: (phase: string) => void; finish: (text: string) => void; release: () => void };

function beginSingleTermProgress(term: string): SingleTermProgress {
  const progressEl = document.getElementById('termJobProgress') as HTMLProgressElement | null;
  const statusEl = document.getElementById('termJobStatus');
  const startedAt = Date.now();
  let phase = '正在获取多个翻译节点的候选译文';
  let finalText: string | null = null;
  const render = () => {
    if (!statusEl) return;
    if (finalText) { statusEl.textContent = finalText; return; }
    const waited = Math.max(0, Math.floor((Date.now() - startedAt) / 1000));
    statusEl.textContent = `术语「${term}」${phase}（已等待 ${waited} 秒）`;
  };
  if (progressEl) {
    progressEl.removeAttribute('value');
    progressEl.style.display = '';
  }
  render();
  const timer = window.setInterval(render, 1000);
  return {
    setPhase(next: string) { phase = next; render(); },
    finish(text: string) { finalText = text; render(); },
    release() {
      window.clearInterval(timer);
      if (progressEl) {
        progressEl.style.display = 'none';
        progressEl.setAttribute('value', '0');
      }
    },
  };
}

export async function loadGlossary(ctx: AppContext) {
  const sel = document.getElementById('termScopeSelect')!;
  const kindFilter = document.getElementById('termKindFilter')?.value || 'all';
  const scopeParam = state.termScopeFilter || 'global';
  const params = new URLSearchParams({ scope: scopeParam, kind: kindFilter, page: String(state.pageState.terms || 1), pageSize: String(pageSizeFor('terms')) });
  const pendingOnly = !!(document.getElementById('termPendingOnly') as HTMLInputElement | null)?.checked;
  if (pendingOnly) params.set('pending', '1');
  const targetSource = (document.getElementById('termTargetSource') as HTMLSelectElement | null)?.value || 'all';
  if (targetSource && targetSource !== 'all') params.set('targetSource', targetSource);
  const keyword = ((document.getElementById('termSearchInput') as HTMLInputElement | null)?.value || '').trim();
  if (keyword) params.set('q', keyword);
  // 范围选项与术语页并发加载；仅服务端分页返回当前页数据，翻页不再全量拉取 glossary
  const [tasks, gRes, conflictsRes] = await Promise.all([
    api('/tasks').catch(() => []),
    api('/glossary?' + params.toString()).catch(() => null),
    api('/glossary/conflicts?scope=' + encodeURIComponent(scopeParam)).catch(() => null),
  ]);
  // populate options (keep current selection)，签名未变不重建 DOM
  const cur = state.termScopeFilter || sel.value || 'global';
  const opts = ['<option value="global">全局</option>'];
  (Array.isArray(tasks) ? tasks : []).filter(t => !['pending_delete','deleted','cancelled'].includes(t.status)).forEach(t => opts.push(`<option value="${esc(t.id)}">任务 ${esc(t.id)}</option>`));
  const optsHtml = opts.join('');
  if (sel.dataset.opts !== optsHtml) { sel.innerHTML = optsHtml; sel.dataset.opts = optsHtml; }
  if (!cur) state.termScopeFilter = 'global';
  if (state.termScopeFilter) sel.value = state.termScopeFilter;
  if (sel.value) state.termScopeFilter = sel.value;
  const retermsBtn = document.getElementById('glossaryRetermsBtn');
  if (retermsBtn) {
    retermsBtn.onclick = async () => {
      const scope = state.termScopeFilter || 'global';
      if (scope === 'global') { showToast('请先选择具体任务再重新术语分析', 'error'); return; }
      (retermsBtn as HTMLButtonElement).disabled = true;
      try {
        showToast('正在重新进行术语分析…', 'ok');
        const r = await api('/tasks/' + encodeURIComponent(scope) + '/terms/extract', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({}) });
        if (r && r.error) { showToast('术语分析失败：' + (r.message || r.error), 'error'); }
        else showToast('术语分析完成，共 ' + ((r && r.terms) ?? 0) + ' 个术语', 'ok');
      } catch (e) { showToast('术语分析失败：' + (e && (e as { message?: string })?.message ? (e as { message?: string })?.message : e), 'error'); }
      (retermsBtn as HTMLButtonElement).disabled = false;
      ctx.loadGlossary();
    };
  }

  const tbody = document.getElementById('glossaryBody')!;
  tbody.innerHTML = '';
  const pageRows = (gRes && Array.isArray(gRes.rows)) ? gRes.rows : [];
  const total = (gRes && typeof gRes.total === 'number') ? gRes.total : pageRows.length;
  // 删除后当前页可能为空但总数>0：回退到最后一页
  if (!pageRows.length && total > 0 && state.pageState.terms > Math.max(1, Math.ceil(total / pageSizeFor('terms')))) {
    state.pageState.terms = Math.max(1, Math.ceil(total / pageSizeFor('terms')));
    return ctx.loadGlossary();
  }
  pageRows.forEach((x: Record<string, unknown>) => {
    const tr = document.createElement('tr');
    const targetRaw = x.target != null ? String(x.target) : '';
    const pendingFixed = x.kind === 'fixed' && !targetRaw;
    const targetSource = String(x.target_source ?? 'auto');
    const targetNode = x.target_node_id != null ? String(x.target_node_id) : '';
    const reviewedAt = Number(x.reviewed_at);
    const reviewedNote = Number.isFinite(reviewedAt) && reviewedAt > 0 ? ` · 人工确认 ${esc(new Date(reviewedAt).toLocaleString())}` : '';
    const provenance = targetRaw && (targetSource === 'manual' || targetSource === 'auto')
      ? `<div class="hint">${targetSource === 'manual' ? '人工译文' : '自动译文'}${targetNode ? ' · ' + esc(targetNode) : ''}${targetSource === 'manual' ? reviewedNote : ''}</div>`
      : '';
    const targetHtml = pendingFixed
      ? '<span style="color:#d97706">待补译</span>'
      : esc(targetRaw || '-') + provenance;
    tr.innerHTML = `<td>${esc(x.term)}</td>
      <td>
        <select data-term="${esc(x.term)}" data-field="kind" class="w90">
          <option value="keep" ${x.kind==='keep'?'selected':''}>保留原文</option>
          <option value="fixed" ${x.kind==='fixed'?'selected':''}>固定译文</option>
        </select>
      </td>
      <td data-target="${esc(targetRaw)}">${targetHtml}</td>
      <td>${x.source === 'manual' ? '人工' : '自动提取'}</td>
      <td>${esc(x.count ?? 1)}</td>
      <td>
        <button data-action="edit-target" data-term="${esc(x.term)}">修改译文</button>
        <button data-action="translate-term" data-term="${esc(x.term)}"${activeSingleTerm !== null ? ' disabled' : ''}>${activeSingleTerm === String(x.term) ? '翻译中…' : '翻译'}</button>
        <button data-action="force-retranslate" data-term="${esc(x.term)}">强制重译相关词条</button>
        <button data-action="delete-term" data-term="${esc(x.term)}">删除</button>
      </td>`;
    tbody.appendChild(tr);
  });
  pager('glossaryPager', total, state.pageState.terms, (p: number) => { state.pageState.terms = p; ctx.loadGlossary(); }, pageSizeFor('terms'), 'terms');
  const conflictBox = document.getElementById('glossaryConflictBox');
  if (conflictBox) {
    const conflicts = conflictsRes?.ok && Array.isArray(conflictsRes.conflicts) ? conflictsRes.conflicts as Array<Record<string, unknown>> : [];
    if (conflicts.length) {
      conflictBox.style.display = '';
      conflictBox.innerHTML = `<b>发现 ${conflicts.length} 组术语冲突/提醒：</b>`
        + conflicts.slice(0, 10).map((c) => `<div>· ${esc(String(c.message ?? ''))}</div>`).join('')
        + (conflicts.length > 10 ? `<div>…其余 ${conflicts.length - 10} 组</div>` : '');
    } else {
      conflictBox.style.display = 'none';
      conflictBox.innerHTML = '';
    }
  }
  tbody.querySelectorAll('button[data-action=delete-term]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const term = btn.dataset.term;
      const row = btn.closest('tr')!;
      const kindSel = row.querySelector('select[data-field=kind]')!;
      const kind = kindSel ? kindSel.value : 'keep';
      void kind;
      if (!confirm('确定删除术语「' + term + '」？引用该术语的相关词条将设为需重译（译文保留）。')) return;
      const scope = (state.termScopeFilter && state.termScopeFilter !== 'all' && state.termScopeFilter !== 'global') ? state.termScopeFilter : '';
      const params = new URLSearchParams();
      params.set('taskId', scope);
      try {
        const res = await api('/glossary/' + encodeURIComponent(String(term)) + '?' + params.toString(), { method: 'DELETE' }) as { reset?: number; resetKept?: number; skippedManual?: number } | null;
        const rk = Number(res?.reset ?? res?.resetKept ?? 0);
        const skipped = Number(res?.skippedManual ?? 0);
        showToast('术语已删除' + (rk > 0 ? `，已将 ${rk} 条相关词条设为需重译（译文保留）` : '') + (skipped > 0 ? `，跳过 ${skipped} 条人工词条` : ''), 'ok');
        row.remove();
        ctx.loadGlossary();
      } catch (e) { showToast('删除失败：' + (e && (e as { message?: string })?.message ? (e as { message?: string })?.message : e), 'error'); ctx.loadGlossary(); }
    });
  });
  // 保留原文：强制重新翻译相关词条
  tbody.querySelectorAll('button[data-action=force-retranslate]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const term = btn.dataset.term;
      if (!confirm('将把引用术语「' + term + '」的相关词条设为需重译（包括「无需翻译」词条）。强制重译的词条如果仍命中代码、数字等跳过规则，全量校验时可能再次判回无需翻译，确定？')) return;
      const scope = (state.termScopeFilter && state.termScopeFilter !== 'all' && state.termScopeFilter !== 'global') ? state.termScopeFilter : '';
      const params = new URLSearchParams();
      if (scope) params.set('taskId', scope);
      params.set('includeNoTranslation', '1');
      try {
        type RetranslateRes = { ok?: boolean; affected?: number; skippedManual?: number; error?: string } | null;
        const res = await api('/glossary/' + encodeURIComponent(String(term)) + '/retranslate-affected?' + params.toString(), { method: 'POST' }) as RetranslateRes;
        if (res && res.ok === false) throw new Error(res.error || '设为需重译失败');
        const n = Number(res?.affected ?? 0);
        const skipped = Number(res?.skippedManual ?? 0);
        let msg = n > 0 ? `已设为需重译 ${n} 条相关词条` : '没有需要重译的相关词条';
        if (skipped > 0) msg += `，跳过 ${skipped} 条人工词条`;
        showToast(msg, 'ok');
        if (skipped > 0 && confirm(`默认已跳过 ${skipped} 条人工词条；是否强制包含人工词条并设为需重译？`)) {
          params.set('includeManual', '1');
          const forced = await api('/glossary/' + encodeURIComponent(String(term)) + '/retranslate-affected?' + params.toString(), { method: 'POST' }) as RetranslateRes;
          if (forced && forced.ok === false) throw new Error(forced.error || '强制设为需重译失败');
          const fn = Number(forced?.affected ?? 0);
          const fs = Number(forced?.skippedManual ?? 0);
          showToast(`已强制设为需重译 ${fn} 条` + (fs > 0 ? `，仍跳过 ${fs} 条人工词条` : ''), 'ok');
        }
      } catch (e) { showToast('设为需重译失败：' + (e && (e as { message?: string })?.message ? (e as { message?: string })?.message : e), 'error'); return; }
    });
  });
  // 自动保存：类型下拉变更
  tbody.querySelectorAll('select[data-field=kind]').forEach((sel) => {
    sel.addEventListener('change', async () => {
      const term = sel.dataset.term;
      const kind = sel.value;
      const row = sel.closest('tr')!;
      const targetCell = row.querySelector('td:nth-child(3)') as HTMLElement | null;
      const targetVal = targetCell?.dataset.target || null;
      const taskId = (state.termScopeFilter && state.termScopeFilter !== 'all' && state.termScopeFilter !== 'global') ? state.termScopeFilter : null;
      let resK: TermSaveResponse = null;
      try {
        resK = await api('/glossary/' + encodeURIComponent(String(term)), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ kind, target: kind === 'keep' ? null : targetVal, taskId }) }) as TermSaveResponse;
      } catch (e) { showToast('更新失败：' + (e && (e as { message?: string })?.message ? (e as { message?: string })?.message : e), 'error'); ctx.loadGlossary(); return; }
      if (resK?.pendingTranslation) {
        showToast('类型已更新，但自动翻译失败，已设为待补译：' + String(resK.translationError || '无可用翻译节点'), 'error');
      } else {
        showToast('类型已更新' + (resK?.translated ? '，已自动翻译：' + resK.translated : '') + (Number(resK?.reset ?? 0) > 0 ? `，已将 ${Number(resK?.reset ?? 0)} 条相关词条设为需重译` : '') + (Number(resK?.skippedManual ?? 0) > 0 ? `，跳过 ${Number(resK?.skippedManual)} 条人工词条` : ''), 'ok');
      }
      ctx.loadGlossary();
    });
  });

  tbody.querySelectorAll('button[data-action=edit-target]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const term = btn.dataset.term;
      const row = btn.closest('tr')!;
      const targetCell = row.querySelector('td:nth-child(3)') as HTMLElement | null;
      const cur = targetCell?.dataset.target || '';
      const val = prompt('请输入译文（留空则清除）：', cur === '-' ? '' : cur);
      if (val === null) return;
      const target = val.trim() || null;
      const kind = row.querySelector('select[data-field=kind]')!.value;
      const taskId = (state.termScopeFilter && state.termScopeFilter !== 'all' && state.termScopeFilter !== 'global') ? state.termScopeFilter : null;
      let resT: TermSaveResponse = null;
      try {
        resT = await api('/glossary/' + encodeURIComponent(String(term)), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ kind, target, taskId }) }) as TermSaveResponse;
      } catch (e) { showToast('保存失败：' + (e && (e as { message?: string })?.message ? (e as { message?: string })?.message : e), 'error'); return; }
      if (resT?.pendingTranslation) {
        showToast('空译文已保存，自动翻译失败，已设为待补译：' + String(resT.translationError || '无可用翻译节点'), 'error');
      } else {
        showToast('译文已更新' + (resT?.translated ? '，已自动翻译：' + resT.translated : '') + (Number(resT?.reset ?? 0) > 0 ? `，已将 ${Number(resT?.reset ?? 0)} 条相关词条设为需重译` : '') + (Number(resT?.skippedManual ?? 0) > 0 ? `，跳过 ${Number(resT?.skippedManual)} 条人工词条` : ''), 'ok');
      }
      ctx.loadGlossary();
    });
  });
  tbody.querySelectorAll('button[data-action=translate-term]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const term = btn.dataset.term;
      if (!term || activeSingleTerm) return;
      const batchAll = document.getElementById('translateAllTermsBtn') as HTMLButtonElement | null;
      const batchPending = document.getElementById('translatePendingTermsBtn') as HTMLButtonElement | null;
      if (batchAll?.disabled || batchPending?.disabled) {
        showToast('批量翻译任务进行中，请稍后再试', 'error');
        return;
      }
      activeSingleTerm = term;
      syncSingleTermButtons();
      const progress = beginSingleTermProgress(term);
      const scopeTaskId = (state.termScopeFilter && state.termScopeFilter !== 'all' && state.termScopeFilter !== 'global') ? state.termScopeFilter : null;
      const scopePayload = scopeTaskId ? { taskId: scopeTaskId } : {};
      let resForLoad: Record<string, unknown> | null = null;
      try {
        const first = await api('/glossary/' + encodeURIComponent(String(term)) + '/translate-single', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(scopePayload) }).catch(() => null);
        if (!first || !first.ok) {
          const busy = !!first?.busy;
          progress.finish('术语「' + term + '」' + (busy ? '正在其他位置翻译中' : '翻译失败'));
          showToast(busy ? '该术语正在翻译中，请稍后再试' : '翻译失败：' + (first?.error || '未知错误'), 'error');
          return;
        }
        const cands = Array.isArray(first.candidates) ? first.candidates : [];
        if (!cands.length) {
          progress.finish('术语「' + term + '」翻译失败');
          showToast('无可用翻译节点', 'error');
          return;
        }
        const attempted = Array.isArray(first.attempted) ? first.attempted.map(String) : [];
        const nodeErrors = Array.isArray(first.errors) ? first.errors.map(String) : [];
        const sampled = Number(first.sampled ?? cands.reduce((n: number, c: Record<string, unknown>) => n + Number(c.votes ?? 1), 0));
        const failureText = nodeErrors.length
          ? '；失败的翻译节点：' + nodeErrors.slice(0, 4).map((s: string) => s.length > 140 ? s.slice(0, 140) + '…' : s).join(' | ')
          : '';
        const candidateSummary = cands.length === 1
          ? (nodeErrors.length
            ? `仅 ${sampled} 个翻译节点返回有效译文（尝试 ${attempted.length || '?'} 个）${failureText}`
            : `${sampled} 个翻译节点译文一致（无失败翻译节点）`)
          : `${sampled} 个有效翻译节点，${cands.length} 个候选${failureText}`;
        const list = cands.map((c: Record<string, unknown>, i: number) => (i + 1) + '. [' + c.nodeId + '] ' + c.translated + (c.votes != null ? '（' + c.votes + ' 票）' : '')).join('\n');
        progress.setPhase('等待采用候选译文');
        const pick = prompt('选择要采用的译文（输入序号）：\n' + candidateSummary + '\n' + list, '1');
        if (pick === null) {
          progress.finish('已取消术语「' + term + '」翻译');
          return;
        }
        const idx = parseInt(pick, 10) - 1;
        if (!Number.isFinite(idx) || idx < 0 || idx >= cands.length) {
          progress.finish('术语「' + term + '」翻译已取消');
          showToast('序号无效，已取消', 'error');
          return;
        }
        const chosen = cands[idx];
        progress.setPhase('正在通过翻译节点 ' + String(chosen.nodeId) + ' 获取译文');
        const res = await api('/glossary/' + encodeURIComponent(String(term)) + '/translate-single', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ nodeId: chosen.nodeId, ...scopePayload }) }).catch(() => null);
        resForLoad = res;
        if (res && res.ok) {
          const usedNode = String(res.resolvedNodeId || chosen.nodeId);
          progress.finish('术语「' + term + '」翻译完成（' + usedNode + '）');
          const diagnostic = cands.length === 1 && nodeErrors.length ? `（${sampled} 个翻译节点成功；${nodeErrors.slice(0, 2).join('；')}）` : '';
          const skipped = Number(res.skippedManual ?? 0);
          const skipNote = skipped > 0 ? `；跳过 ${skipped} 条人工词条` : '';
          showToast('术语已翻译（' + usedNode + (res.fallback ? '，原翻译节点不可用，已回退' : '') + '）：' + (res.translated || chosen.translated || '') + diagnostic + skipNote, nodeErrors.length ? 'error' : 'ok');
        } else {
          const busy = !!res?.busy;
          progress.finish('术语「' + term + '」' + (busy ? '正在其他位置翻译中' : '翻译失败'));
          showToast(busy ? '该术语正在翻译中，请稍后再试' : '翻译失败：' + (res?.error || '未知错误'), 'error');
        }
      } catch (e) {
        progress.finish('术语「' + term + '」翻译失败');
        showToast('翻译失败：' + (e && (e as { message?: string })?.message ? (e as { message?: string })?.message : e), 'error');
      } finally {
        progress.release();
        activeSingleTerm = null;
        syncSingleTermButtons();
        if (resForLoad) ctx.loadGlossary();
      }
    });
  });
}

export function initGlossaryHandlers(ctx: AppContext) {
  document.getElementById('termScopeSelect')!.addEventListener('change', (e) => { state.termScopeFilter = (e.target as HTMLSelectElement).value; state.pageState.terms = 1; ctx.loadGlossary(); });
  document.getElementById('termKindFilter')!.addEventListener('change', () => { state.pageState.terms = 1; ctx.loadGlossary(); });
  document.getElementById('termPendingOnly')?.addEventListener('change', () => { state.pageState.terms = 1; ctx.loadGlossary(); });
  document.getElementById('termTargetSource')?.addEventListener('change', () => { state.pageState.terms = 1; ctx.loadGlossary(); });
  // 术语搜索：输入防抖自动过滤，回车/按钮立即检索，清除后恢复完整列表
  let termSearchTimer: ReturnType<typeof setTimeout> | null = null;
  const runTermSearch = () => { state.pageState.terms = 1; ctx.loadGlossary(); };
  const termSearchInput = document.getElementById('termSearchInput') as HTMLInputElement | null;
  termSearchInput?.addEventListener('input', () => {
    if (termSearchTimer) clearTimeout(termSearchTimer);
    termSearchTimer = setTimeout(() => { termSearchTimer = null; runTermSearch(); }, 300);
  });
  termSearchInput?.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' || e.isComposing) return;
    if (termSearchTimer) { clearTimeout(termSearchTimer); termSearchTimer = null; }
    e.preventDefault();
    runTermSearch();
  });
  document.getElementById('termSearchBtn')?.addEventListener('click', () => {
    if (termSearchTimer) { clearTimeout(termSearchTimer); termSearchTimer = null; }
    runTermSearch();
  });
  document.getElementById('termSearchClearBtn')?.addEventListener('click', () => {
    if (termSearchInput) { termSearchInput.value = ''; termSearchInput.focus(); }
    if (termSearchTimer) { clearTimeout(termSearchTimer); termSearchTimer = null; }
    runTermSearch();
  });
  // 人工加入术语（写入当前范围）：复用 POST /glossary/:term 的 upsert，术语不存在时即新建
  const syncNewTermTargetVisibility = () => {
    const kindSel = document.getElementById('newTermKind') as HTMLSelectElement | null;
    const targetInputEl = document.getElementById('newTermTarget') as HTMLInputElement | null;
    if (targetInputEl) targetInputEl.style.display = kindSel?.value === 'fixed' ? '' : 'none';
  };
  document.getElementById('newTermKind')?.addEventListener('change', syncNewTermTargetVisibility);
  syncNewTermTargetVisibility();
  document.getElementById('addTermBtn')?.addEventListener('click', async () => {
    const input = document.getElementById('newTermText') as HTMLInputElement | null;
    const term = (input?.value || '').trim();
    if (!term) { showToast('请输入术语', 'error'); return; }
    const btn = document.getElementById('addTermBtn') as HTMLButtonElement | null;
    if (btn?.disabled) return;
    if (btn) btn.disabled = true;
    try {
      const kind = document.getElementById('newTermKind')?.value || 'keep';
      const targetInput = document.getElementById('newTermTarget') as HTMLInputElement | null;
      const targetVal = kind === 'fixed' ? (targetInput?.value || '').trim() : '';
      const taskId = (state.termScopeFilter && state.termScopeFilter !== 'all' && state.termScopeFilter !== 'global') ? state.termScopeFilter : null;
      const scopeLabel = taskId ? '当前任务范围' : '全局范围';
      // 人工添加术语前先做存在性与频次预检：已有术语禁止重复添加（少于 5 次时提示确认）；
      // 预检失败不阻断，后端 createOnly 仍会兜底拦截并发重复提交。
      try {
        const freq = await api('/glossary/' + encodeURIComponent(String(term)) + '/frequency' + (taskId ? ('?taskId=' + encodeURIComponent(String(taskId))) : '')) as { count?: unknown; lowFrequency?: unknown; exists?: unknown } | null;
        if (freq?.exists) { showToast(`术语「${term}」在${scopeLabel}已存在，请直接编辑列表中已有行`, 'error'); return; }
        const count = Number(freq?.count ?? 0);
        if (freq?.lowFrequency && !confirm(`术语「${term}」在当前范围仅出现 ${count} 次（少于 5 次），仍要新增术语吗？`)) return;
      } catch { /* 预览失败不阻断 */ }
      const r = await api('/glossary/' + encodeURIComponent(String(term)), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ kind, target: kind === 'fixed' ? (targetVal || null) : null, taskId, source: 'manual', confirmLowFrequency: true, createOnly: true }) }).catch(() => null) as { ok?: boolean; error?: string; message?: string; reset?: number; skippedManual?: number; pendingTranslation?: boolean; translationError?: string; translated?: string } | null;
      if (r && r.ok) {
        let autoNote = '';
        if (r.pendingTranslation) {
          autoNote = '，自动翻译失败（' + String(r.translationError || '无可用翻译节点') + '），已设为待补译，可在列表中重试';
        } else if (kind === 'fixed' && !targetVal && r.translated) {
          autoNote = '，已自动翻译：' + String(r.translated);
        }
        showToast('已新增术语：' + term + (r.reset && r.reset > 0 ? '，联动设为需重译 ' + r.reset + ' 条' : '') + (r.skippedManual && r.skippedManual > 0 ? '，跳过 ' + r.skippedManual + ' 条人工词条' : '') + autoNote, r.pendingTranslation ? 'error' : 'ok');
        if (input) input.value = '';
        if (targetInput) targetInput.value = '';
        state.pageState.terms = 1;
        ctx.loadGlossary();
      } else if (r && r.error === 'exists') {
        showToast(String(r.message || ('术语「' + term + '」已存在，无需重复添加')), 'error');
      } else {
        showToast('新增术语失败' + (r && r.message ? '：' + String(r.message) : ''), 'error');
      }
    } finally {
      if (btn) btn.disabled = false;
    }
  });
  type TranslateJobView = { status?: string; processed?: number; total?: number; okCount?: number; failCount?: number; reset?: number; skippedManual?: number; currentTerm?: string | null; error?: string };
  const termJobStatusEl = () => document.getElementById('termJobStatus');
  const termJobProgressEl = () => document.getElementById('termJobProgress') as HTMLProgressElement | null;
  const termJobButtons = () => ({
    all: document.getElementById('translateAllTermsBtn') as HTMLButtonElement | null,
    pending: document.getElementById('translatePendingTermsBtn') as HTMLButtonElement | null,
    cancel: document.getElementById('translateCancelJobBtn') as HTMLButtonElement | null,
  });
  const hideTermJobProgress = () => {
    const el = termJobProgressEl();
    if (el) el.style.display = 'none';
  };
  const setTermJobBusy = (busy: boolean) => {
    const { all, pending, cancel } = termJobButtons();
    if (all) all.disabled = busy;
    if (pending) pending.disabled = busy;
    if (cancel && !busy) {
      cancel.style.display = 'none';
      cancel.disabled = false;
      cancel.textContent = '取消补译';
    }
  };
  const beginTermJobUi = (label: string) => {
    setTermJobBusy(true);
    const statusEl = termJobStatusEl();
    if (statusEl) statusEl.textContent = label + '启动中…';
    const progressEl = termJobProgressEl();
    if (progressEl) {
      progressEl.max = 1;
      progressEl.value = 0;
      progressEl.style.display = '';
    }
  };
  const renderTermJobStatus = (label: string, job: TranslateJobView) => {
    const total = Math.max(0, Number(job.total) || 0);
    const processed = Math.max(0, Number(job.processed) || 0);
    const statusLabel = job.status === 'running' ? '中' : (job.status === 'done' ? '完成' : (job.status === 'cancelled' ? '已取消' : '失败'));
    const current = job.currentTerm ? `（当前：${job.currentTerm}）` : '';
    const statusEl = termJobStatusEl();
    if (statusEl) statusEl.textContent = `${label}${statusLabel}：${processed}/${total}（成功 ${Number(job.okCount) || 0}，失败 ${Number(job.failCount) || 0}，联动设为需重译 ${Number(job.reset) || 0}，跳过人工词条 ${Number(job.skippedManual) || 0}）${current}`;
    const progressEl = termJobProgressEl();
    if (progressEl) {
      progressEl.max = Math.max(1, total);
      progressEl.value = Math.min(processed, total);
      progressEl.style.display = '';
    }
  };
  const watchTermJob = async (jobId: string, label: string): Promise<void> => {
    const { cancel } = termJobButtons();
    if (cancel) {
      cancel.style.display = '';
      cancel.disabled = false;
      cancel.textContent = '取消' + label;
      cancel.onclick = async () => {
        cancel.disabled = true;
        cancel.textContent = '取消中…';
        const r = await api('/glossary/translate-jobs/' + encodeURIComponent(jobId) + '/cancel', { method: 'POST' }).catch(() => null);
        if (!r || !r.ok) {
          showToast('取消失败：' + String(r?.error || '未知错误'), 'error');
          cancel.disabled = false;
          cancel.textContent = '取消' + label;
        }
      };
    }
    await new Promise<void>((resolve) => {
      const poll = async (): Promise<void> => {
        const res = await api('/glossary/translate-jobs/' + encodeURIComponent(jobId)).catch(() => null);
        const job = res?.job as TranslateJobView | undefined;
        if (!job) {
          const statusEl = termJobStatusEl();
          if (statusEl) statusEl.textContent = label + '状态查询失败';
          hideTermJobProgress();
          setTermJobBusy(false);
          showToast(label + '状态查询失败', 'error');
          resolve();
          return;
        }
        renderTermJobStatus(label, job);
        if (job.status === 'running') {
          setTimeout(() => { void poll(); }, 1000);
          return;
        }
        hideTermJobProgress();
        setTermJobBusy(false);
        const okCount = Number(job.okCount) || 0;
        const failCount = Number(job.failCount) || 0;
        const skippedNote = Number(job.skippedManual) > 0 ? `，跳过 ${Number(job.skippedManual)} 条人工词条` : '';
        if (job.status === 'done') {
          showToast(`${label}完成：成功 ${okCount} / 失败 ${failCount}${skippedNote}`, 'ok');
        } else if (job.status === 'cancelled') {
          showToast(`${label}已取消：已处理 ${Number(job.processed) || 0}/${Number(job.total) || 0}（成功 ${okCount}${skippedNote}）`, 'ok');
        } else {
          showToast(`${label}失败：` + String(job.error || '未知错误'), 'error');
        }
        ctx.loadGlossary();
        resolve();
      };
      void poll();
    });
  };
  document.getElementById('translateAllTermsBtn')!.addEventListener('click', async () => {
    const btn = document.getElementById('translateAllTermsBtn') as HTMLButtonElement | null;
    if (btn?.disabled) return;
    const scope = (state.termScopeFilter && state.termScopeFilter !== 'all' && state.termScopeFilter !== 'global') ? state.termScopeFilter : null;
    const overwriteBox = document.getElementById('termOverwriteManual') as HTMLInputElement | null;
    const overwriteManual = !!overwriteBox?.checked;
    if (overwriteManual && !confirm('将覆盖当前范围内人工确认或人工输入的固定译术语，是否继续？')) return;
    beginTermJobUi('一键翻译');
    try {
      const payload: Record<string, unknown> = scope ? { taskId: scope } : {};
      if (overwriteManual) payload.overwriteManual = true;
      const start = await api('/glossary/translate-all', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) }).catch(() => null);
      if (!start || !start.ok) {
        showToast('一键翻译启动失败：' + String(start?.error || '未知错误'), 'error');
        hideTermJobProgress();
        setTermJobBusy(false);
        return;
      }
      if (!start.jobId) {
        const msg = String(start.message || '没有需要一键翻译的固定译术语');
        const statusEl = termJobStatusEl();
        if (statusEl) statusEl.textContent = msg;
        hideTermJobProgress();
        showToast(msg, 'ok');
        setTermJobBusy(false);
        return;
      }
      const skippedTermRows = Number((start as { skippedManual?: unknown }).skippedManual ?? 0);
      if (skippedTermRows > 0) showToast(`人工译文术语已跳过 ${skippedTermRows} 个；如需覆盖请勾选「覆盖人工译文」后重试`, 'ok');
      await watchTermJob(String(start.jobId), '一键翻译');
    } catch {
      hideTermJobProgress();
      setTermJobBusy(false);
      showToast('一键翻译失败', 'error');
    }
  });
  document.getElementById('translatePendingTermsBtn')?.addEventListener('click', async () => {
    const btn = document.getElementById('translatePendingTermsBtn') as HTMLButtonElement | null;
    if (btn?.disabled) return;
    const scope = state.termScopeFilter === 'global' ? 'global' : (state.termScopeFilter || 'global');
    beginTermJobUi('补译');
    try {
      const start = await api('/glossary/translate-pending', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ scope }) }).catch(() => null);
      if (!start || !start.ok) {
        showToast('补译启动失败：' + String(start?.error || '未知错误'), 'error');
        hideTermJobProgress();
        setTermJobBusy(false);
        return;
      }
      if (!start.jobId) {
        const msg = String(start.message || '没有待补译术语');
        const statusEl = termJobStatusEl();
        if (statusEl) statusEl.textContent = msg;
        hideTermJobProgress();
        showToast(msg, 'ok');
        setTermJobBusy(false);
        return;
      }
      await watchTermJob(String(start.jobId), '补译');
    } catch {
      hideTermJobProgress();
      setTermJobBusy(false);
      showToast('补译失败', 'error');
    }
  });
}
