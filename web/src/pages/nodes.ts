import { api } from '../api';
import { esc } from '../utils';
import { showToast } from '../ui';

export async function loadNodes(ctx: AppContext) {
  // 编辑进行中（焦点在节点表格内）时不重建 DOM，避免输入被刷新冲掉
  const active = document.activeElement;
  if (active && active.closest && active.closest('#nodesBody')) return;
  const nodes = await api('/nodes').catch(() => []);
  try { const ec = await api('/settings/entry-concurrency'); const ecEl = document.getElementById('entryConcurrency')!; if (ecEl && ec) ecEl.value = ec.value ?? 5; } catch {}
  const tbody = document.getElementById('nodesBody')!;
  tbody.innerHTML = '';
  const allNodes = Array.isArray(nodes) ? nodes : [];
  const showHidden = (document.getElementById('showHiddenNodes') as HTMLInputElement | null)?.checked === true;
  const visibleNodes = showHidden
    ? allNodes
    : allNodes.filter((n: any) => n.enabled && n.type === 'free');
  visibleNodes.sort((a: any, b: any) => (b.priority ?? 0) - (a.priority ?? 0));
  visibleNodes.forEach(n => {
    const tr = document.createElement('tr');
    tr.innerHTML = `
      <td>${esc(n.id)}</td><td>${esc(n.type)}</td>
      <td><input type="checkbox" ${n.enabled ? 'checked' : ''} data-id="${esc(n.id)}" data-field="enabled"/></td>
      <td><input type="text" inputmode="numeric" value="${esc(n.priority ?? 0)}" data-id="${esc(n.id)}" data-field="priority" class="w60"/></td>
      <td>${esc(n.max_chars ?? '-')}</td>
      <td>${n.batch ? '✓' : '✗'}</td>
      <td>${n.adult ? '✓' : '✗'}</td>`;
    tbody.appendChild(tr);
  });
  const np = document.getElementById('nodesPager')!; if (np) np.innerHTML = '共 ' + visibleNodes.length + ' 个节点（总 ' + allNodes.length + '）';
  tbody.querySelectorAll('input').forEach((inp) => {
    inp.addEventListener('change', async (e) => {
      const id = (e.target as HTMLElement).dataset.id;
      const field = (e.target as HTMLElement).dataset.field;
      const val = (e.target as HTMLInputElement).type === 'checkbox' ? (e.target as HTMLInputElement).checked : Number((e.target as HTMLInputElement).value);
      if (field === 'priority' && !Number.isFinite(val)) { showToast('优先级必须是数字', 'error'); ctx.loadNodes(); return; }
      await api('/nodes/' + id, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ [String(field)]: val }) }).catch(()=>{});
      showToast('节点已更新', 'ok');
    });
  });
  document.getElementById("showHiddenNodes")?.addEventListener("change", () => ctx.loadNodes());
}
