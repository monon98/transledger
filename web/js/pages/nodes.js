import { state, pageSizeFor } from '../state.js';
import { api, downloadWithAuth } from '../api.js';
import { esc, formatBytes, todayStr, statusZh, importStageZh, failureTypeZh, isNoTranslateStatus, reviewStatusOf, reviewStatusZh, statusBadge } from '../../utils.js';
import { showToast, pager } from '../ui.js';

export async function loadNodes(ctx) {
  // 编辑进行中（焦点在节点表格内）时不重建 DOM，避免输入被刷新冲掉
  const active = document.activeElement;
  if (active && active.closest && active.closest('#nodesBody')) return;
  const nodes = await api('/nodes').catch(() => []);
  try { const ec = await api('/settings/entry-concurrency'); const ecEl = document.getElementById('entryConcurrency'); if (ecEl && ec) ecEl.value = ec.value ?? 5; } catch {}
  const tbody = document.getElementById('nodesBody');
  tbody.innerHTML = '';
  const allNodes = Array.isArray(nodes) ? nodes : [];
   allNodes.sort((a, b) => (b.priority ?? 0) - (a.priority ?? 0));
  allNodes.forEach(n => {
    const tr = document.createElement('tr');
    tr.innerHTML = `
      <td>${esc(n.id)}</td><td>${esc(n.type)}</td>
      <td><input type="checkbox" ${n.enabled ? 'checked' : ''} data-id="${esc(n.id)}" data-field="enabled"/></td>
      <td><input type="text" inputmode="numeric" value="${esc(n.priority ?? 0)}" data-id="${esc(n.id)}" data-field="priority" style="width:60px"/></td>
      <td>${esc(n.max_chars ?? '-')}</td>
      <td>${n.batch ? '✓' : '✗'}</td>
      <td>${n.adult ? '✓' : '✗'}</td>`;
    tbody.appendChild(tr);
  });
  const np = document.getElementById('nodesPager'); if (np) np.innerHTML = '共 ' + allNodes.length + ' 个节点';
  tbody.querySelectorAll('input').forEach(inp => {
    inp.addEventListener('change', async (e) => {
      const id = e.target.dataset.id;
      const field = e.target.dataset.field;
      const val = e.target.type === 'checkbox' ? e.target.checked : Number(e.target.value);
      if (field === 'priority' && !Number.isFinite(val)) { showToast('优先级必须是数字', 'error'); ctx.loadNodes(); return; }
      await api('/nodes/' + id, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ [field]: val }) }).catch(()=>{});
      showToast('节点已更新', 'ok');
    });
  });
}

