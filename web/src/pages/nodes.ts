import { api } from '../api';
import { esc } from '../utils';
import { showToast } from '../ui';

type NodeRow = { id: string; type: string; enabled: boolean | number; priority?: number; max_chars?: number; batch?: boolean | number; adult?: boolean | number };

export async function loadNodes(ctx: AppContext) {
  // 编辑进行中（焦点在节点表格内）时不重建 DOM，避免输入被刷新冲掉
  const active = document.activeElement;
  if (active && active.closest && active.closest('#nodesBody')) return;
  // 节点列表与全局并发数并行拉取，减少一次串行等待
  const [nodes, ec] = await Promise.all([
    api('/nodes').catch(() => []),
    api('/settings/entry-concurrency').catch(() => null),
  ]);
  const ecEl = document.getElementById('entryConcurrency') as HTMLInputElement | null;
  const ecData = ec as { value?: unknown } | null;
  if (ecEl && ecData) ecEl.value = String(ecData.value ?? 5);
  const tbody = document.getElementById('nodesBody') as HTMLTableSectionElement | null;
  if (!tbody) return;
  const allNodes = Array.isArray(nodes) ? nodes as NodeRow[] : [];
  const showHidden = (document.getElementById('showHiddenNodes') as HTMLInputElement | null)?.checked === true;
  const visibleNodes = (showHidden
    ? allNodes.slice()
    : allNodes.filter((n) => Boolean(n.enabled) && n.type === 'free')
  ).sort((a, b) => (Number(b.priority ?? 0)) - (Number(a.priority ?? 0)) || a.id.localeCompare(b.id));

  // saved.value 记录最近一次成功保存的值，连续修改失败时回滚到它而不是首次渲染值
  const updateNode = async (n: NodeRow, field: 'enabled' | 'priority', input: HTMLInputElement, saved: { value: boolean | number }) => {
    const raw: boolean | number = field === 'enabled' ? input.checked : Number(input.value);
    if (field === 'priority' && (input.value.trim() === '' || !Number.isFinite(raw))) {
      showToast('优先级必须是数字', 'error');
      input.value = String(saved.value);
      return;
    }
    if (input.disabled) return;
    input.disabled = true;
    try {
      const r = await api('/nodes/' + encodeURIComponent(n.id), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ [field]: raw }),
      }) as { ok?: boolean; message?: string } | null;
      if (!r || r.ok === false) throw new Error(r?.message || '服务端未确认更新');
      saved.value = raw;
      showToast('翻译节点已更新', 'ok');
    } catch (e) {
      // 失败时回滚控件显示，避免界面与服务端状态不一致
      if (field === 'enabled') input.checked = Boolean(saved.value);
      else input.value = String(saved.value);
      showToast('翻译节点更新失败：' + (e instanceof Error ? e.message : '网络错误'), 'error');
    } finally {
      input.disabled = false;
    }
  };

  // 先构建好全部行与事件，再替换 tbody 内容，避免边清空边渲染造成闪烁
  const rows: HTMLTableRowElement[] = [];
  visibleNodes.forEach(n => {
    const tr = document.createElement('tr');
    tr.innerHTML = `
      <td>${esc(n.id)}</td><td>${esc(n.type)}</td>
      <td><input type="checkbox" ${n.enabled ? 'checked' : ''} data-id="${esc(n.id)}" data-field="enabled"/></td>
      <td><input type="text" inputmode="numeric" value="${esc(n.priority ?? 0)}" data-id="${esc(n.id)}" data-field="priority" class="w60"/></td>
      <td>${esc(n.max_chars ?? '-')}</td>
      <td>${n.batch ? '✓' : '✗'}</td>
      <td>${n.adult ? '✓' : '✗'}</td>`;
    const enabledInput = tr.querySelector<HTMLInputElement>('input[data-field="enabled"]');
    const priorityInput = tr.querySelector<HTMLInputElement>('input[data-field="priority"]');
    if (enabledInput) {
      const saved = { value: Boolean(n.enabled) };
      enabledInput.addEventListener('change', () => { void updateNode(n, 'enabled', enabledInput, saved); });
    }
    if (priorityInput) {
      const saved = { value: Number(n.priority ?? 0) };
      priorityInput.addEventListener('change', () => {
        // 回车或失焦提交前去掉首尾空白，避免 Number(' 3 ') 之外的奇怪输入
        priorityInput.value = priorityInput.value.trim();
        void updateNode(n, 'priority', priorityInput, saved);
      });
    }
    rows.push(tr);
  });
  tbody.innerHTML = '';
  rows.forEach((tr) => tbody.appendChild(tr));
  const np = document.getElementById('nodesPager');
  if (np) np.textContent = '共 ' + visibleNodes.length + ' 个节点（总 ' + allNodes.length + '）';
  // 用 onchange 赋值而非 addEventListener，反复刷新不会累积重复监听
  const showHiddenEl = document.getElementById('showHiddenNodes') as HTMLInputElement | null;
  if (showHiddenEl) showHiddenEl.onchange = () => { void ctx.loadNodes(); };
}
