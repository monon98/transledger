import { api } from '../api';
import { statusZh } from '../utils';

const JSON_HEADERS = { 'Content-Type': 'application/json' };
const INACTIVE_TASK_STATUSES = ['pending_delete', 'deleted', 'cancelled'];

const RETRANSLATE_REASON_ZH: Record<string, string> = {
  manual: '人工设为需重译',
  qa: '校验未过',
  term: '术语不符',
  'term+qa': '术语+校验',
  glossary: '术语变更',
  revalidate: '审校释放',
  gate: '门禁未过',
  structure: '结构校验未过',
};

function retranslateReasonZh(reason: unknown): string {
  return RETRANSLATE_REASON_ZH[String(reason || '')] || '';
}

function errorMessage(e: unknown): string {
  if (e && typeof e === 'object' && 'message' in e) {
    const msg = (e as { message?: unknown }).message;
    if (msg) return String(msg);
  }
  return String(e);
}

function postJson(path: string, body: unknown) {
  return api(path, { method: 'POST', headers: { ...JSON_HEADERS }, body: JSON.stringify(body) });
}

function runTask(taskId: unknown) {
  return postJson('/tasks/' + encodeURIComponent(String(taskId)) + '/run', { targetLang: 'zh-CN' });
}

function ledgerEntryPath(taskId: unknown, idx: unknown, action: string): string {
  return '/ledger/' + encodeURIComponent(String(taskId)) + '/' + String(idx) + '/' + action;
}

async function loadTaskSelect(select: HTMLSelectElement, requestedTaskId: unknown, opts: { keepOptions?: boolean } = {}): Promise<{ tasks: Record<string, unknown>[]; tid: string; loadError: string | null }> {
  let raw: unknown;
  try {
    raw = await api('/tasks');
  } catch (e) {
    // 保留当前已选项与错误原因，由调用方展示失败态，不能把加载失败伪装成「暂无可用任务」。
    return { tasks: [], tid: select.value || '', loadError: errorMessage(e) };
  }
  const tasks = (Array.isArray(raw) ? raw : []) as Record<string, unknown>[];
  const current = requestedTaskId || select.value;
  const activeTasks = tasks.filter((t) => !INACTIVE_TASK_STATUSES.includes(t.status as string));
  const existingOptions = Array.from(select.options).filter((o) => !o.disabled && o.value);
  if (opts.keepOptions
    && existingOptions.length === activeTasks.length
    && existingOptions.every((o, i) => o.value === String(activeTasks[i]?.id))) {
    // 后台刷新只更新选项文案，不重建用户正在操作的下拉框，也不改变已选任务。
    activeTasks.forEach((t, i) => {
      existingOptions[i].textContent = '任务 ' + String(t.id) + '（' + statusZh(t.status) + '）';
    });
    return { tasks, tid: select.value || '', loadError: null };
  }
  select.innerHTML = '';
  let activeCount = 0;
  for (const t of tasks) {
    if (INACTIVE_TASK_STATUSES.includes(t.status as string)) continue;
    const opt = document.createElement('option');
    opt.value = String(t.id);
    opt.textContent = '任务 ' + String(t.id) + '（' + statusZh(t.status) + '）';
    select.appendChild(opt);
    activeCount++;
  }
  if (activeCount === 0) {
    const opt = document.createElement('option');
    opt.value = '';
    opt.textContent = '暂无可用任务';
    opt.disabled = true;
    select.appendChild(opt);
  }
  if (current) {
    select.value = String(current);
    if (!select.value && activeCount > 0) select.selectedIndex = 0;
  }
  return { tasks, tid: select.value || '', loadError: null };
}

export { retranslateReasonZh, errorMessage, postJson, runTask, ledgerEntryPath, loadTaskSelect };
