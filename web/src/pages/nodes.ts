import { api } from '../api';
import { esc } from '../utils';
import { showToast } from '../ui';
import {
  nodeCapabilityText,
  nodeCooldownText,
  nodeFailureText,
  nodeMaxCharsText,
  nodeStateLabel,
  nodeTypeLabel,
  nodeTypeTone,
  normalizeNodeRow,
  normalizeNodeRows,
  readEntryConcurrency,
  validateEntryConcurrencyDraft,
  visibleNodeRows,
  type NodeViewRow,
} from '../format/node-format';

type RowField = 'enabled' | 'priority';
type StatusTone = 'info' | 'working' | 'ok' | 'error';

interface FocusSnapshot {
  id: string;
  field: RowField;
  value: string;
  selectionStart: number | null;
  selectionEnd: number | null;
}

let boundCtx: AppContext | null = null;
let handlersBound = false;
let requestSeq = 0;
let allRows: NodeViewRow[] = [];
let hasLoaded = false;
let nodesLoading = false;
let nodesLoadError = '';
let ecSaved: number | null = null;
let ecDraftDirty = false;
let ecSaving = false;
const rowBusy = new Set<string>();
const rowControls = new Map<string, Partial<Record<RowField, HTMLInputElement>>>();

function setNodesStatus(text: string, tone: StatusTone = 'info') {
  const el = document.getElementById('nodesStatus');
  if (!el) return;
  el.textContent = text;
  el.classList.remove('nodes-status-info', 'nodes-status-working', 'nodes-status-ok', 'nodes-status-error');
  el.classList.add('nodes-status-' + tone);
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error || '未知错误');
}

function setRetryDisabled(disabled: boolean) {
  const retry = document.getElementById('nodesRetryBtn') as HTMLButtonElement | null;
  if (retry) retry.disabled = disabled;
}

function captureRowFocus(): FocusSnapshot | null {
  const active = document.activeElement as HTMLInputElement | null;
  if (!active || typeof active.closest !== 'function' || !active.closest('#nodesBody')) return null;
  const id = active.dataset?.id;
  const field = active.dataset?.field;
  if (!id || (field !== 'enabled' && field !== 'priority')) return null;
  return {
    id,
    field,
    value: String(active.value ?? ''),
    selectionStart: field === 'priority' && typeof active.selectionStart === 'number' ? active.selectionStart : null,
    selectionEnd: field === 'priority' && typeof active.selectionEnd === 'number' ? active.selectionEnd : null,
  };
}

function countsText(visibleCount: number): string {
  const enabledCount = allRows.filter((row) => row.enabled).length;
  const hiddenCount = allRows.length - visibleCount;
  const hiddenPart = hiddenCount > 0 ? ` · 已隐藏 ${hiddenCount}` : '';
  return `显示 ${visibleCount} / ${allRows.length} 个节点 · 已启用 ${enabledCount} · 已禁用 ${allRows.length - enabledCount}${hiddenPart}`;
}

function renderRows(options: { preserveFocusedDraft?: boolean } = {}) {
  const tbody = document.getElementById('nodesBody') as HTMLTableSectionElement | null;
  if (!tbody) return;
  const focused = captureRowFocus();
  const draft = focused?.field === 'priority' && options.preserveFocusedDraft !== false ? focused.value : null;
  const showHidden = (document.getElementById('showHiddenNodes') as HTMLInputElement | null)?.checked === true;
  const visible = visibleNodeRows(allRows, showHidden);
  const rows: HTMLTableRowElement[] = [];
  rowControls.clear();

  for (const row of visible) {
    const tr = document.createElement('tr');
    tr.className = 'nodes-row' + (row.enabled ? '' : ' nodes-row-disabled');
    const enabledBusy = rowBusy.has(row.id + ':enabled');
    const priorityBusy = rowBusy.has(row.id + ':priority');
    const priorityValue = draft ?? String(row.priority);
    const failure = nodeFailureText(row);
    const cooldown = nodeCooldownText(row);
    const tone = nodeTypeTone(row.type);
    tr.innerHTML = `
      <td><div class="nodes-id" title="${esc(row.id)}">${esc(row.id)}</div></td>
      <td><span class="nodes-type nodes-type-${esc(tone)}">${esc(nodeTypeLabel(row.type))}</span><code class="nodes-raw-type">${esc(row.type)}</code></td>
      <td>
        <span class="nodes-state ${row.enabled ? 'nodes-state-enabled' : 'nodes-state-disabled'}">${esc(nodeStateLabel(row.enabled))}</span>
        ${row.failureCount > 0 ? `<div class="nodes-sub nodes-sub-failure" title="${esc(failure)}">${esc(failure)}</div>` : ''}
        ${cooldown ? `<div class="nodes-sub nodes-sub-cooldown">${esc(cooldown)}</div>` : ''}
      </td>
      <td>
        <label class="nodes-toggle" title="修改启用状态">
          <input type="checkbox" ${row.enabled ? 'checked' : ''} ${enabledBusy ? 'disabled' : ''} data-id="${esc(row.id)}" data-field="enabled" aria-label="启用翻译节点 ${esc(row.id)}" aria-busy="${enabledBusy ? 'true' : 'false'}"/>
          <span>${row.enabled ? '已启用' : '已禁用'}</span>
        </label>
      </td>
      <td><input type="text" inputmode="numeric" value="${esc(priorityValue)}" ${priorityBusy ? 'disabled' : ''} data-id="${esc(row.id)}" data-field="priority" class="w60 nodes-priority" aria-label="翻译节点 ${esc(row.id)} 的优先级" aria-busy="${priorityBusy ? 'true' : 'false'}"/></td>
      <td class="nodes-max">${esc(nodeMaxCharsText(row))}</td>
      <td><div class="nodes-caps"><span class="nodes-cap ${row.batch ? 'is-on' : ''}">批量 ${esc(nodeCapabilityText(row.batch))}</span><span class="nodes-cap ${row.adult ? 'is-on' : ''}">NSFW ${esc(nodeCapabilityText(row.adult))}</span></div></td>`;
    const enabledInput = tr.querySelector<HTMLInputElement>('input[data-field="enabled"]');
    const priorityInput = tr.querySelector<HTMLInputElement>('input[data-field="priority"]');
    const controls: Partial<Record<RowField, HTMLInputElement>> = {};
    if (enabledInput) {
      controls.enabled = enabledInput;
      const saved = { value: row.enabled as boolean | number };
      enabledInput.addEventListener('change', () => { void saveNodeField(row.id, row, 'enabled', enabledInput, saved); });
    }
    if (priorityInput) {
      controls.priority = priorityInput;
      const saved = { value: row.priority as boolean | number };
      priorityInput.addEventListener('change', () => {
        priorityInput.value = priorityInput.value.trim();
        void saveNodeField(row.id, row, 'priority', priorityInput, saved);
      });
    }
    rowControls.set(row.id, controls);
    rows.push(tr);
  }

  tbody.innerHTML = '';
  if (rows.length === 0) {
    const empty = document.createElement('tr');
    empty.className = 'nodes-empty-row';
    const cell = document.createElement('td');
    cell.colSpan = 7;
    cell.textContent = nodesLoading && !hasLoaded
      ? '正在加载翻译节点…'
      : nodesLoadError && !hasLoaded
        ? '节点列表加载失败，请点击上方「重试」。'
        : allRows.length === 0
          ? '暂无翻译节点。'
          : '当前显示条件下没有翻译节点，可勾选上方「显示隐藏的翻译节点」查看禁用、付费或本地节点。';
    empty.appendChild(cell);
    tbody.appendChild(empty);
  } else {
    rows.forEach((tr) => tbody.appendChild(tr));
  }
  const pager = document.getElementById('nodesPager');
  if (pager) pager.textContent = countsText(visible.length);

  if (focused) {
    const input = rowControls.get(focused.id)?.[focused.field];
    if (input && !input.disabled) {
      input.focus();
      if (focused.field === 'priority' && focused.selectionStart !== null) {
        try { input.setSelectionRange(focused.selectionStart, focused.selectionEnd ?? focused.selectionStart); } catch (_) { /* 非文本输入框无需恢复选区 */ }
      }
    }
  }
}

export async function loadNodes(ctx: AppContext) {
  boundCtx = ctx;
  const seq = ++requestSeq;
  nodesLoading = true;
  setRetryDisabled(true);
  setNodesStatus('正在刷新翻译节点配置…', 'working');
  if (!hasLoaded) renderRows();

  const [nodesResult, ecResult] = await Promise.allSettled([
    api('/nodes'),
    api('/settings/entry-concurrency'),
  ]);
  if (seq !== requestSeq) return;

  let nodesError = '';
  let ecError = '';
  let rowsUpdated = false;
  if (nodesResult.status === 'fulfilled') {
    const normalized = normalizeNodeRows(nodesResult.value);
    if (normalized) {
      allRows = normalized;
      hasLoaded = true;
      rowsUpdated = true;
    } else {
      nodesError = '节点列表响应格式不正确';
    }
  } else {
    nodesError = errorText(nodesResult.reason);
  }

  if (ecResult.status === 'fulfilled') {
    const value = readEntryConcurrency(ecResult.value);
    if (value === null) {
      ecError = '全局并发数响应格式不正确';
    } else {
      ecSaved = value;
      const input = document.getElementById('entryConcurrency') as HTMLInputElement | null;
      if (input && !ecDraftDirty) {
        input.value = String(value);
        input.removeAttribute('aria-invalid');
      }
    }
  } else {
    ecError = errorText(ecResult.reason);
  }

  nodesLoading = false;
  nodesLoadError = nodesError;
  setRetryDisabled(false);
  if (rowsUpdated || nodesError) renderRows();
  if (nodesError || ecError) {
    const parts: string[] = [];
    if (nodesError) parts.push(`节点列表加载失败：${nodesError}`);
    if (ecError) parts.push(`全局并发数加载失败：${ecError}`);
    setNodesStatus(parts.join('；') + '。请点击「重试」重新加载。', 'error');
    return;
  }
  setNodesStatus('节点配置已刷新：' + countsText(visibleNodeRows(allRows, (document.getElementById('showHiddenNodes') as HTMLInputElement | null)?.checked === true).length), 'ok');
}

async function saveNodeField(
  id: string,
  row: NodeViewRow,
  field: RowField,
  input: HTMLInputElement,
  saved: { value: boolean | number },
) {
  const busyKey = id + ':' + field;
  if (rowBusy.has(busyKey) || input.disabled) return;
  const raw: boolean | number = field === 'enabled' ? input.checked : Number(input.value);
  if (field === 'priority') {
    const draft = input.value.trim();
    const validInteger = /^-?\d+$/.test(draft) && Number.isSafeInteger(Number(draft));
    if (!validInteger) {
      input.setAttribute('aria-invalid', 'true');
      const message = '优先级必须是安全范围内的整数';
      setNodesStatus(`节点「${id}」未保存：${message}。`, 'error');
      showToast(`翻译节点更新失败：${message}`, 'error');
      return;
    }
    input.value = draft;
  }

  rowBusy.add(busyKey);
  input.disabled = true;
  input.setAttribute('aria-busy', 'true');
  setNodesStatus(`正在保存节点「${id}」的${field === 'enabled' ? '启用状态' : '优先级'}…`, 'working');
  let succeeded = false;
  let failureMessage = '';
  try {
    const response = await api('/nodes/' + encodeURIComponent(id), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ [field]: raw }),
    });
    if (!response || typeof response !== 'object' || (response as { ok?: unknown }).ok !== true) {
      throw new Error('服务端未确认更新');
    }
    const updated = normalizeNodeRow((response as { node?: unknown }).node);
    if (!updated || updated.id !== id) throw new Error('服务端返回的节点数据格式不正确');
    const index = allRows.findIndex((item) => item.id === id);
    if (index < 0) throw new Error('更新后的节点不在当前列表中，请重试加载');
    allRows = allRows.map((item, idx) => idx === index ? updated : item);
    saved.value = field === 'enabled' ? updated.enabled : updated.priority;
    succeeded = true;
    input.removeAttribute('aria-invalid');
    const action = field === 'enabled' ? (updated.enabled ? '已启用' : '已禁用') : `优先级已更新为 ${updated.priority}`;
    setNodesStatus(`节点「${id}」${action}；后续调度使用新配置。`, 'ok');
    showToast('翻译节点已更新', 'ok');
  } catch (error) {
    const message = errorText(error);
    failureMessage = message;
    setNodesStatus(`节点「${id}」更新失败：${message}。已恢复为上次保存的值；可稍后重试。`, 'error');
    showToast('翻译节点更新失败：' + message, 'error');
  } finally {
    rowBusy.delete(busyKey);
    input.disabled = false;
    input.removeAttribute('aria-busy');
    // 失败时以本地最近一次保存值重建控件；成功时以服务端规范化值重排并恢复焦点。
    renderRows({ preserveFocusedDraft: false });
    // 保留失败提示，避免重绘把状态误改成成功；保存中的状态只在成功路径更新。
    const failed = !succeeded;
    if (failed) {
      setNodesStatus(`节点「${id}」更新失败：${failureMessage || '未知错误'}。已恢复为上次保存的值；可稍后重试。`, 'error');
      if (field === 'priority') {
        const inputAfter = rowControls.get(id)?.priority;
        if (inputAfter) inputAfter.setAttribute('aria-invalid', 'true');
      }
    }
  }
}

async function saveEntryConcurrency() {
  if (!boundCtx || ecSaving) return;
  const input = document.getElementById('entryConcurrency') as HTMLInputElement | null;
  if (!input) return;
  const validation = validateEntryConcurrencyDraft(String(input.value ?? ''));
  if (!validation.ok) {
    input.setAttribute('aria-invalid', 'true');
    setNodesStatus('无法保存全局并发数：' + validation.error + '。', 'error');
    showToast(validation.error, 'error');
    input.focus();
    return;
  }
  const value = validation.value;
  if (ecSaved === value) {
    input.value = String(value);
    ecDraftDirty = false;
    input.removeAttribute('aria-invalid');
    setNodesStatus(`全局并发数未变化，仍为 ${value}。`, 'ok');
    showToast(`全局并发数未变化：${value}`, 'ok');
    return;
  }

  ecSaving = true;
  const button = document.getElementById('entryConcurrencySaveBtn') as HTMLButtonElement | null;
  if (button) button.disabled = true;
  input.setAttribute('aria-busy', 'true');
  setNodesStatus(`正在保存全局并发数 ${value}…`, 'working');
  try {
    const response = await api('/settings/entry-concurrency', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ value }),
    });
    const savedValue = response && typeof response === 'object' && (response as { ok?: unknown }).ok === true
      ? readEntryConcurrency(response)
      : null;
    if (savedValue === null) throw new Error('服务端未确认保存');
    ecSaved = savedValue;
    ecDraftDirty = false;
    input.value = String(savedValue);
    input.removeAttribute('aria-invalid');
    setNodesStatus(`全局并发数已保存为 ${savedValue}，下次开始翻译时生效。`, 'ok');
    showToast(`全局并发数已保存：${savedValue}（下次开始翻译时生效）`, 'ok');
  } catch (error) {
    // 保存失败时保留用户输入，不清空草稿，也不回填为旧值。
    input.setAttribute('aria-invalid', 'true');
    const message = errorText(error);
    setNodesStatus(`保存全局并发数失败：${message}。输入已保留，可修改后重试。`, 'error');
    showToast('保存全局并发数失败：' + message, 'error');
  } finally {
    ecSaving = false;
    if (button) button.disabled = false;
    input.removeAttribute('aria-busy');
    input.focus();
  }
}

export function initNodesHandlers(ctx: AppContext) {
  boundCtx = ctx;
  if (handlersBound) return;
  handlersBound = true;

  document.getElementById('entryConcurrencySaveBtn')?.addEventListener('click', () => { void saveEntryConcurrency(); });
  const ecInput = document.getElementById('entryConcurrency') as HTMLInputElement | null;
  if (ecInput) {
    ecInput.addEventListener('input', () => {
      ecDraftDirty = true;
      ecInput.removeAttribute('aria-invalid');
      setNodesStatus('全局并发数有未保存的更改。', 'info');
    });
    ecInput.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault?.();
        void saveEntryConcurrency();
      }
    });
  }

  document.getElementById('nodesRetryBtn')?.addEventListener('click', () => {
    if (boundCtx && !nodesLoading) void loadNodes(boundCtx);
  });
  const showHidden = document.getElementById('showHiddenNodes') as HTMLInputElement | null;
  if (showHidden) {
    showHidden.addEventListener('change', () => {
      renderRows();
      if (!nodesLoadError) {
        const visibleCount = visibleNodeRows(allRows, showHidden.checked === true).length;
        setNodesStatus(countsText(visibleCount), 'info');
      }
    });
  }
}
