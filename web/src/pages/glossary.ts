import { state, pageSizeFor } from '../state';
import { api } from '../api';
import { esc } from '../utils';
import { showToast, pager } from '../ui';

export async function loadGlossary(ctx: AppContext) {
  const sel = document.getElementById('termScopeSelect')!;
  const kindFilter = document.getElementById('termKindFilter')?.value || 'all';
  const scopeParam = state.termScopeFilter || 'global';
  const params = new URLSearchParams({ scope: scopeParam, kind: kindFilter, page: String(state.pageState.terms || 1), pageSize: String(pageSizeFor('terms')) });
  // 范围选项与术语页并发加载；仅服务端分页返回当前页数据，翻页不再全量拉取 glossary
  const [tasks, gRes] = await Promise.all([
    api('/tasks').catch(() => []),
    api('/glossary?' + params.toString()).catch(() => null),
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
    tr.innerHTML = `<td>${esc(x.term)}</td>
      <td>
        <select data-term="${esc(x.term)}" data-field="kind" class="w90">
          <option value="keep" ${x.kind==='keep'?'selected':''}>保留原文</option>
          <option value="fixed" ${x.kind==='fixed'?'selected':''}>固定译文</option>
          <option value="candidate" ${x.kind==='candidate'?'selected':''}>候选术语</option>
        </select>
      </td>
      <td>${esc(x.target || '-')}</td>
      <td>${esc(x.count ?? 1)}</td>
      <td>
        <button data-action="edit-target" data-term="${esc(x.term)}">译文</button>
        <button data-action="translate-term" data-term="${esc(x.term)}">翻译</button>
        ${(x.kind === 'keep' || x.kind === 'fixed') ? '<button data-action="force-retranslate" data-term="' + esc(x.term) + '">强制重译</button>' : ''}
        <button data-action="delete-term" data-term="${esc(x.term)}">删除</button>
      </td>`;
    tbody.appendChild(tr);
  });
  pager('glossaryPager', total, state.pageState.terms, (p: number) => { state.pageState.terms = p; ctx.loadGlossary(); }, pageSizeFor('terms'), 'terms');
  tbody.querySelectorAll('button[data-action=delete-term]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const term = btn.dataset.term;
      const row = btn.closest('tr')!;
      const kindSel = row.querySelector('select[data-field=kind]')!;
      const kind = kindSel ? kindSel.value : 'candidate';
      if (!confirm('确定删除术语「' + term + '」？' + (kind === 'fixed' ? ' 受影响词条将标记需重译。' : ''))) return;
      const scope = (state.termScopeFilter && state.termScopeFilter !== 'all' && state.termScopeFilter !== 'global') ? state.termScopeFilter : '';
      const params = new URLSearchParams();
      params.set('taskId', scope);
      // 固定译文删除需要重译受影响词条；候选术语/保留原文删除不需要
      if (kind === 'fixed') { params.set('retranslateAffected','1'); params.set('async','1'); }
      try {
        const res = await api('/glossary/' + encodeURIComponent(String(term)) + '?' + params.toString(), { method: 'DELETE' }) as { resetKept?: number } | null;
        if (kind === 'keep') {
          const rk = Number(res?.resetKept ?? 0);
          showToast('术语已删除' + (rk > 0 ? `，已重置 ${rk} 条保留原文词条为需重译（译文未修改）` : ''), 'ok');
          row.remove();
          ctx.loadGlossary();
          return;
        }
      } catch (e) { showToast('删除失败：' + (e && (e as { message?: string })?.message ? (e as { message?: string })?.message : e), 'error'); ctx.loadGlossary(); return; }
      row.remove();
      showToast(kind === 'fixed' ? '术语已删除，受影响词条正在后台标记重译' : '术语已删除', 'ok');
      ctx.loadGlossary();
    });
  });
  // 保留原文：强制重新翻译相关词条
  tbody.querySelectorAll('button[data-action=force-retranslate]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const term = btn.dataset.term;
      if (!confirm('将引用术语「' + term + '」的词条标记为需重译，确定？')) return;
      const scope = (state.termScopeFilter && state.termScopeFilter !== 'all' && state.termScopeFilter !== 'global') ? state.termScopeFilter : '';
      const params = new URLSearchParams();
      if (scope) params.set('taskId', scope);
      try {
        await api('/glossary/' + encodeURIComponent(String(term)) + '/retranslate-affected?' + params.toString(), { method: 'POST' });
      } catch (e) { showToast('标记失败：' + (e && (e as { message?: string })?.message ? (e as { message?: string })?.message : e), 'error'); return; }
      showToast('已标记相关词条需重译', 'ok');
    });
  });
  // 自动保存：类型下拉变更
  tbody.querySelectorAll('select[data-field=kind]').forEach((sel) => {
    sel.addEventListener('change', async () => {
      const term = sel.dataset.term;
      const kind = sel.value;
      const row = sel.closest('tr')!;
      const target = row.querySelector('td:nth-child(3)')!.textContent.trim();
      const targetVal = target === '-' ? null : target;
      const taskId = (state.termScopeFilter && state.termScopeFilter !== 'all' && state.termScopeFilter !== 'global') ? state.termScopeFilter : null;
      try {
        await api('/glossary/' + encodeURIComponent(String(term)), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ kind, target: kind === 'keep' ? null : targetVal, taskId }) });
      } catch (e) { showToast('更新失败：' + (e && (e as { message?: string })?.message ? (e as { message?: string })?.message : e), 'error'); ctx.loadGlossary(); return; }
      showToast('类型已更新', 'ok');
    });
  });

  tbody.querySelectorAll('button[data-action=edit-target]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const term = btn.dataset.term;
      const row = btn.closest('tr')!;
      const cur = row.querySelector('td:nth-child(3)')!.textContent.trim();
      const val = prompt('输入译文（留空清除）', cur === '-' ? '' : cur);
      if (val === null) return;
      const target = val.trim() || null;
      const kind = row.querySelector('select[data-field=kind]')!.value;
      const taskId = (state.termScopeFilter && state.termScopeFilter !== 'all' && state.termScopeFilter !== 'global') ? state.termScopeFilter : null;
      try {
        await api('/glossary/' + encodeURIComponent(String(term)), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ kind, target, taskId }) });
      } catch (e) { showToast('保存失败：' + (e && (e as { message?: string })?.message ? (e as { message?: string })?.message : e), 'error'); return; }
      showToast('译文已更新', 'ok');
      ctx.loadGlossary();
    });
  });
  tbody.querySelectorAll('button[data-action=translate-term]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const term = btn.dataset.term;
      const first = await api('/glossary/' + encodeURIComponent(String(term)) + '/translate-single', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({}) }).catch(()=>null);
      if (!first || !first.ok) { showToast('翻译失败：' + (first?.error || 'unknown'), 'error'); return; }
      const cands = Array.isArray(first.candidates) ? first.candidates : [];
      if (!cands.length) { showToast('无可用翻译节点', 'error'); return; }
      const list = cands.map((c: Record<string, unknown>, i: number) => (i + 1) + '. [' + c.nodeId + '] ' + c.translated).join('\n');
      const pick = prompt('选择翻译节点（输入序号）：\n' + list, '1');
      if (pick === null) return;
      const idx = parseInt(pick, 10) - 1;
      if (!Number.isFinite(idx) || idx < 0 || idx >= cands.length) { showToast('序号无效，已取消', 'error'); return; }
      const chosen = cands[idx];
      const res = await api('/glossary/' + encodeURIComponent(String(term)) + '/translate-single', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ nodeId: chosen.nodeId }) }).catch(()=>null);
      if (res && res.ok) {
        showToast('术语已翻译（' + chosen.nodeId + '）：' + (res.translated || chosen.translated || ''), 'ok');
      } else {
        showToast('翻译失败：' + (res?.error || 'unknown'), 'error');
      }
      ctx.loadGlossary();
    });
  });
}
