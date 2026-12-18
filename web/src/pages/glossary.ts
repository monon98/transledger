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
  let phase = '正在请求多节点候选';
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
      <td>${x.source === 'manual' ? '手动' : '自动提取'}</td>
      <td>${esc(x.count ?? 1)}</td>
      <td>
        <button data-action="edit-target" data-term="${esc(x.term)}">手动输入译文</button>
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
      if (!confirm('确定删除术语「' + term + '」？引用该术语的已译词条将重置为需重译（译文保留）。')) return;
      const scope = (state.termScopeFilter && state.termScopeFilter !== 'all' && state.termScopeFilter !== 'global') ? state.termScopeFilter : '';
      const params = new URLSearchParams();
      params.set('taskId', scope);
      try {
        const res = await api('/glossary/' + encodeURIComponent(String(term)) + '?' + params.toString(), { method: 'DELETE' }) as { reset?: number; resetKept?: number; skippedManual?: number } | null;
        const rk = Number(res?.reset ?? res?.resetKept ?? 0);
        const skipped = Number(res?.skippedManual ?? 0);
        showToast('术语已删除' + (rk > 0 ? `，已重置 ${rk} 条相关词条为需重译（译文保留）` : '') + (skipped > 0 ? `，跳过 ${skipped} 条人工词条` : ''), 'ok');
        row.remove();
        ctx.loadGlossary();
      } catch (e) { showToast('删除失败：' + (e && (e as { message?: string })?.message ? (e as { message?: string })?.message : e), 'error'); ctx.loadGlossary(); }
    });
  });
  // 保留原文：强制重新翻译相关词条
  tbody.querySelectorAll('button[data-action=force-retranslate]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const term = btn.dataset.term;
      if (!confirm('将把引用术语「' + term + '」的相关词条标记为需重译（包括「无需翻译」条目）。被强制重译的条目如果仍命中代码/数字等跳过规则，全量校验时可能再次判回无需翻译，确定？')) return;
      const scope = (state.termScopeFilter && state.termScopeFilter !== 'all' && state.termScopeFilter !== 'global') ? state.termScopeFilter : '';
      const params = new URLSearchParams();
      if (scope) params.set('taskId', scope);
      params.set('includeNoTranslation', '1');
      try {
        type RetranslateRes = { ok?: boolean; affected?: number; skippedManual?: number; error?: string } | null;
        const res = await api('/glossary/' + encodeURIComponent(String(term)) + '/retranslate-affected?' + params.toString(), { method: 'POST' }) as RetranslateRes;
        if (res && res.ok === false) throw new Error(res.error || '标记失败');
        const n = Number(res?.affected ?? 0);
        const skipped = Number(res?.skippedManual ?? 0);
        let msg = n > 0 ? `已标记 ${n} 条相关词条需重译` : '没有需要重译的相关词条';
        if (skipped > 0) msg += `，跳过 ${skipped} 条人工词条`;
        showToast(msg, 'ok');
        if (skipped > 0 && confirm(`默认已跳过 ${skipped} 条人工词条；是否强制包含人工词条并置为需重译？`)) {
          params.set('includeManual', '1');
          const forced = await api('/glossary/' + encodeURIComponent(String(term)) + '/retranslate-affected?' + params.toString(), { method: 'POST' }) as RetranslateRes;
          if (forced && forced.ok === false) throw new Error(forced.error || '强制标记失败');
          const fn = Number(forced?.affected ?? 0);
          const fs = Number(forced?.skippedManual ?? 0);
          showToast(`已强制标记 ${fn} 条需重译` + (fs > 0 ? `，仍跳过 ${fs} 条` : ''), 'ok');
        }
      } catch (e) { showToast('标记失败：' + (e && (e as { message?: string })?.message ? (e as { message?: string })?.message : e), 'error'); return; }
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
        showToast('类型已更新，但自动翻译失败，待补译：' + String(resK.translationError || '无可用节点'), 'error');
      } else {
        showToast('类型已更新' + (resK?.translated ? '，已自动翻译：' + resK.translated : '') + (Number(resK?.reset ?? 0) > 0 ? `，已重置 ${Number(resK?.reset ?? 0)} 条相关词条为需重译` : '') + (Number(resK?.skippedManual ?? 0) > 0 ? `，人工词条跳过 ${Number(resK?.skippedManual)} 条` : ''), 'ok');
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
      const val = prompt('手动输入译文（留空清除）', cur === '-' ? '' : cur);
      if (val === null) return;
      const target = val.trim() || null;
      const kind = row.querySelector('select[data-field=kind]')!.value;
      const taskId = (state.termScopeFilter && state.termScopeFilter !== 'all' && state.termScopeFilter !== 'global') ? state.termScopeFilter : null;
      let resT: TermSaveResponse = null;
      try {
        resT = await api('/glossary/' + encodeURIComponent(String(term)), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ kind, target, taskId }) }) as TermSaveResponse;
      } catch (e) { showToast('保存失败：' + (e && (e as { message?: string })?.message ? (e as { message?: string })?.message : e), 'error'); return; }
      if (resT?.pendingTranslation) {
        showToast('空译文已保存，自动翻译失败，待补译：' + String(resT.translationError || '无可用节点'), 'error');
      } else {
        showToast('译文已更新' + (resT?.translated ? '，已自动翻译：' + resT.translated : '') + (Number(resT?.reset ?? 0) > 0 ? `，已重置 ${Number(resT?.reset ?? 0)} 条相关词条为需重译` : '') + (Number(resT?.skippedManual ?? 0) > 0 ? `，人工词条跳过 ${Number(resT?.skippedManual)} 条` : ''), 'ok');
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
          showToast(busy ? '该术语正在翻译中，请稍后再试' : '翻译失败：' + (first?.error || 'unknown'), 'error');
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
          ? '；失败节点：' + nodeErrors.slice(0, 4).map((s: string) => s.length > 140 ? s.slice(0, 140) + '…' : s).join(' | ')
          : '';
        const candidateSummary = cands.length === 1
          ? (nodeErrors.length
            ? `仅 ${sampled} 个节点返回有效译文（尝试 ${attempted.length || '?'} 个）${failureText}`
            : `${sampled} 个节点译文一致（无失败节点）`)
          : `${sampled} 个有效节点，${cands.length} 个候选${failureText}`;
        const list = cands.map((c: Record<string, unknown>, i: number) => (i + 1) + '. [' + c.nodeId + '] ' + c.translated + (c.votes != null ? '（' + c.votes + ' 票）' : '')).join('\n');
        progress.setPhase('等待选择翻译节点');
        const pick = prompt('选择翻译节点（输入序号）：\n' + candidateSummary + '\n' + list, '1');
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
        progress.setPhase('正在通过节点 ' + String(chosen.nodeId) + ' 翻译');
        const res = await api('/glossary/' + encodeURIComponent(String(term)) + '/translate-single', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ nodeId: chosen.nodeId, ...scopePayload }) }).catch(() => null);
        resForLoad = res;
        if (res && res.ok) {
          const usedNode = String(res.resolvedNodeId || chosen.nodeId);
          progress.finish('术语「' + term + '」翻译完成（' + usedNode + '）');
          const diagnostic = cands.length === 1 && nodeErrors.length ? `（${sampled} 个节点成功；${nodeErrors.slice(0, 2).join('；')}）` : '';
          const skipped = Number(res.skippedManual ?? 0);
          const skipNote = skipped > 0 ? `；联动人工词条跳过 ${skipped} 条` : '';
          showToast('术语已翻译（' + usedNode + (res.fallback ? '，原节点不可用已回退' : '') + '）：' + (res.translated || chosen.translated || '') + diagnostic + skipNote, nodeErrors.length ? 'error' : 'ok');
        } else {
          const busy = !!res?.busy;
          progress.finish('术语「' + term + '」' + (busy ? '正在其他位置翻译中' : '翻译失败'));
          showToast(busy ? '该术语正在翻译中，请稍后再试' : '翻译失败：' + (res?.error || 'unknown'), 'error');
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
