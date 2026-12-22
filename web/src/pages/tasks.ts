import { state } from '../state';
import { api, downloadWithAuth } from '../api';
import { assertApiSuccess } from '../api-error';
import { RequestEpoch } from '../async-lifecycle';
import { esc, statusBadge } from '../utils';
import { showToast, pager } from '../ui';
import { DEFAULT_TARGET_LANG, currentTargetLang, normalizeTargetLang, setTargetLangSelect, targetLangLabel, type TargetLangCode } from '../target-lang';
import {
  normalizeTaskRows,
  parseTaskSort,
  sortTaskRows,
  taskActionState,
  taskDeleteConfirmText,
  taskDisplayName,
  taskErrorMessage,
  taskIdOf,
  taskMatchesFilter,
  taskStatusLabel,
  type TaskRecord,
} from '../view/task-view';

type ViewStatus = 'idle' | 'loading' | 'ready' | 'error';

let pageActive = false;
let boundCtx: AppContext | null = null;
let handlersBound = false;
const loadRequests = new RequestEpoch();
let loading = false;
let loadedOnce = false;
let viewStatus: ViewStatus = 'idle';
let rawRows: TaskRecord[] = [];
let renderedSig = '';
const actionBusy = new Set<string>();
let codeFilterRequest = 0;
let targetLangSettingRequest = 0;
let savedDefaultTargetLang: TargetLangCode = DEFAULT_TARGET_LANG;

function byId<T extends HTMLElement = HTMLElement>(id: string): T | null {
  return document.getElementById(id) as T | null;
}

function statusEl(): HTMLElement | null { return byId('tasksStatus'); }
function retryEl(): HTMLButtonElement | null { return byId<HTMLButtonElement>('tasksRetryBtn'); }
function pauseAllEl(): HTMLButtonElement | null { return byId<HTMLButtonElement>('tasksPauseAllBtn'); }

function paintStatus(kind: 'working' | 'ok' | 'error', text: string, retry: boolean) {
  const el = statusEl();
  if (!el) return;
  el.className = 'tasks-status tasks-status-' + kind;
  el.textContent = text;
  const btn = retryEl();
  if (btn) {
    btn.hidden = !retry;
    btn.disabled = kind === 'working';
  }
}

function formatDuration(task: TaskRecord): string {
  const ms = Number(task.runDurationMs ?? 0) || 0;
  if (ms <= 0) return '-';
  const total = Math.floor(ms / 1000);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const base = h > 0 ? `${h}小时${m}分` : `${m}:${String(s).padStart(2, '0')}`;
  return base + (task.status === 'running' ? '（进行中）' : '');
}

function progressHtml(task: TaskRecord, importing: boolean): string {
  const sc = (task.stateCounts && typeof task.stateCounts === 'object') ? task.stateCounts : {};
  const num = (v: unknown) => Number(v ?? 0) || 0;
  const noTr = num(sc.no_translation);
  const rtPending = num(task.pendingSelection ?? sc.retranslated);
  const rtNeeds = num(task.needsRetranslate ?? sc.needs_retranslate);
  const rtDone = num(task.retranslateDone);
  const keptOriginal = num(sc.kept_original);
  const parts: string[] = [esc((task.progress && task.progress !== '-') ? '已结算 ' + String(task.progress) : (task.progress || '-'))];
  if (noTr > 0) parts.push(`<span class="status-badge status-no_translation" title="纯数字、纯代码或命令词等规则跳过的词条（已结算）">无需翻译 ${noTr}</span>`);
  if (keptOriginal > 0) parts.push(`<span class="status-badge status-kept_original" title="保留原文的词条（已结算）">保留原文 ${keptOriginal}</span>`);
  if (importing) parts.push('<span class="status-badge status-needs_retranslate">导入中</span>');
  if (rtNeeds > 0) parts.push(`<span class="status-badge status-needs_retranslate" title="译文被判失效、需重新翻译的词条（旧译文仅作参照）">需重译 ${rtNeeds}</span>`);
  if (rtPending > 0) parts.push(`<span class="status-badge status-retranslated" title="重译已产生新译文、待选择版本的词条">待选择 ${rtPending}</span>`);
  if (rtDone > 0) parts.push(`<span class="status-badge status-translated" title="有重译历史的词条中已采纳译文的词条数">历史已采纳 ${rtDone}</span>`);
  if (num(task.inFlight) > 0) {
    const nc = Object.entries(task.nodeCounts && typeof task.nodeCounts === 'object' ? task.nodeCounts : {})
      .filter(([, count]) => Number(count) > 0)
      .map(([nodeId, count]) => esc(nodeId) + '：' + esc(count));
    const active = nc.length ? nc.join('、') : (Array.isArray(task.activeNodes) ? task.activeNodes.map((n) => esc(n)).join('、') : '');
    parts.push(`<span class="status-badge" title="并行占用、总并发上限与各翻译节点在途条数">并行占用 ${esc(task.inFlight)}/${esc(task.cap ?? '?')}${active ? '（' + active + '）' : ''}</span>`);
  }
  return parts.join(' ');
}

function actionButton(label: string, action: string, id: string, enabled: boolean, hint: string, primary = false): string {
  return `<button type="button" data-action="${esc(action)}" data-id="${esc(id)}"${primary ? ' class="btn-primary"' : ''}${enabled ? '' : ' disabled'}${hint ? ` title="${esc(hint)}"` : ''}>${esc(label)}</button>`;
}

function renderTaskRow(task: TaskRecord): string {
  const id = taskIdOf(task);
  const status = String(task.status ?? '');
  const importing = status === 'importing';
  const a = taskActionState(task);
  const displayName = taskDisplayName(task);
  const createdRaw = task.created_at;
  const created = new Date((typeof createdRaw === 'number' || typeof createdRaw === 'string') ? createdRaw : '');
  const createdText = Number.isNaN(created.getTime()) ? '—' : created.toLocaleString();
  const navHint = a.canInspect ? '' : '任务已加入删除队列或已删除，不能进入管理页';
  const runningLock = importing ? '导入完成后可开始翻译' : a.runHint;
  const targetLanguage = targetLangLabel(task.targetLang ?? 'zh-CN');
  return `<tr data-task-id="${esc(id)}">
    <td><div class="task-id">${esc(id)}</div>${displayName && displayName !== id ? `<div class="task-name">${esc(displayName)}</div>` : ''}<div class="task-target-lang">目标语言：${esc(targetLanguage)}</div></td>
    <td>${statusBadge(status, taskStatusLabel(status))}</td>
    <td>${progressHtml(task, importing)}</td>
    <td>${esc(createdText)}</td>
    <td>${esc(formatDuration(task))}</td>
    <td class="col-actions">
      <div class="task-actions-row"><span class="actions-label">跳转到：</span>
        ${actionButton('术语管理', 'terms', id, a.canInspect, navHint)}
        ${actionButton('翻译审校', 'review', id, a.canInspect, navHint)}
        ${actionButton('重译管理', 'retranslate-mgmt', id, a.canInspect, navHint)}
      </div>
      <div class="task-actions-row"><span class="actions-label">任务操作：</span>
        ${actionButton(a.runLabel, 'run', id, a.canRun, runningLock, true)}
        ${actionButton('暂停任务', 'pause', id, a.canPause, a.canPause ? '等待当前批次完成后暂停，已提交批次不会中断' : '只有正在翻译的任务可以暂停')}
        ${actionButton('下载产物', 'export-download', id, a.canDownload, a.canDownload ? '按导入格式生成并下载产物' : '当前状态不能下载产物')}
        ${actionButton(status === 'pending_delete' ? '待删除' : '删除任务', 'delete', id, a.canDelete, a.deleteHint)}
      </div>
    </td>
  </tr>`;
}

function renderTasks(ctx: AppContext, force = false) {
  const kwEl = byId<HTMLInputElement>('tasksKeyword');
  const stEl = byId<HTMLSelectElement>('tasksStatusFilter');
  const sortEl = byId<HTMLSelectElement>('tasksSort');
  const kw = (kwEl?.value || '').trim();
  const status = stEl?.value || '';
  const sortValue = parseTaskSort(sortEl?.value);
  const filtered = sortTaskRows(rawRows.filter((t) => taskMatchesFilter(t, kw, status)), sortValue);
  const pageSize = Math.max(1, Number(state.PAGE_SIZE) || 10);
  const pages = Math.max(1, Math.ceil(filtered.length / pageSize));
  let page = Math.max(1, Number(state.pageState.tasks) || 1);
  if (page > pages) page = pages;
  state.pageState.tasks = page;
  const start = (page - 1) * pageSize;
  const pageRows = filtered.slice(start, start + pageSize);

  const baseSel = byId<HTMLSelectElement>('newTaskBase');
  if (baseSel) {
    const cur = baseSel.value;
    baseSel.innerHTML = '<option value="">无</option>' + rawRows.map((t) => {
      const id = taskIdOf(t);
      const name = taskDisplayName(t);
      return `<option value="${esc(id)}">${esc(name && name !== id ? name + '（' + id + '）' : id)}</option>`;
    }).join('');
    baseSel.value = cur;
    if (baseSel.value !== cur) baseSel.value = '';
  }
  const resetBtn = byId<HTMLButtonElement>('tasksResetFiltersBtn');
  if (resetBtn) resetBtn.hidden = !(kw || status || sortValue !== 'created-desc');
  const pauseAll = pauseAllEl();
  if (pauseAll) pauseAll.disabled = !rawRows.some((t) => t.status === 'running');

  const tbody = byId('tasksBody');
  const pagerEl = byId('tasksPager');
  if (!tbody) return;
  const sig = JSON.stringify({ d: rawRows, p: page, kw, status, sort: sortValue, busy: [...actionBusy].sort() });
  if (!force && sig === renderedSig) {
    paintStatus('ok', `共 ${rawRows.length} 个任务${filtered.length !== rawRows.length ? `，筛选后 ${filtered.length} 个` : ''}。`, false);
    return;
  }
  renderedSig = sig;
  tbody.innerHTML = pageRows.length
    ? pageRows.map(renderTaskRow).join('')
    : `<tr class="task-empty-row"><td colspan="6" class="tasks-empty-cell">${rawRows.length
      ? '没有符合筛选条件的任务，请调整关键词、状态或排序条件。'
      : '暂无任务，可点击「创建示例任务」或「导入并创建任务」开始。'}</td></tr>`;
  const summary = `共 ${rawRows.length} 个任务${filtered.length !== rawRows.length ? `，筛选后 ${filtered.length} 个` : ''}。`;
  if (pagerEl) {
    if (filtered.length === 0) pagerEl.innerHTML = '';
    else {
      pager('tasksPager', filtered.length, page, (p: number) => {
        state.pageState.tasks = p;
        renderTasks(ctx, true);
      });
    }
  }
  paintStatus('ok', summary, false);
}

/**
 * 加载任务列表。只有当前活动页的请求能更新界面；并发请求以最新序号为准。
 * 首次加载显示加载态，后台轮询静默刷新，失败时保留上次成功数据并提供重试。
 */
export async function loadTasks(ctx: AppContext, force: unknown = false) {
  if (!pageActive) return;
  const forced = !!force;
  if (loading && !forced) return;
  const token = loadRequests.next();
  loading = true;
  const initial = !loadedOnce;
  const foreground = initial || forced || viewStatus !== 'ready';
  if (foreground) {
    if (initial) {
      viewStatus = 'loading';
      rawRows = [];
      renderedSig = '';
      const tbody = byId('tasksBody');
      const pagerEl = byId('tasksPager');
      if (tbody) tbody.innerHTML = '<tr class="task-empty-row"><td colspan="6" class="tasks-empty-cell">正在加载任务列表…</td></tr>';
      if (pagerEl) pagerEl.innerHTML = '';
    }
    paintStatus('working', initial ? '正在加载任务列表…' : '正在刷新任务列表…', false);
  }
  try {
    const raw = await api('/tasks');
    if (!pageActive || !loadRequests.isCurrent(token)) return;
    if (!Array.isArray(raw)) throw new Error('任务列表响应格式异常：应为数组');
    rawRows = normalizeTaskRows(raw);
    state.hasActiveTasks = rawRows.some((t) => t.status === 'running' || t.status === 'importing');
    loadedOnce = true;
    viewStatus = 'ready';
    loading = false;
    renderTasks(ctx, foreground);
  } catch (e) {
    if (!pageActive || !loadRequests.isCurrent(token)) return;
    loading = false;
    const msg = taskErrorMessage(e);
    if (loadedOnce && viewStatus === 'ready') {
      // 有旧数据时只提示刷新失败，不用空表覆盖，也不把筛选无结果伪装成空数据。
      paintStatus('error', `刷新失败：${msg}。当前显示上次加载的数据。`, true);
      return;
    }
    viewStatus = 'error';
    rawRows = [];
    renderedSig = '';
    const tbody = byId('tasksBody');
    const pagerEl = byId('tasksPager');
    if (tbody) tbody.innerHTML = `<tr class="task-empty-row"><td colspan="6" class="tasks-empty-cell tasks-empty-error">任务列表加载失败：${esc(msg)}</td></tr>`;
    if (pagerEl) pagerEl.innerHTML = '';
    paintStatus('error', `加载失败：${msg}`, true);
  }
}

function setButtonBusy(btn: HTMLButtonElement | null, locked: boolean) {
  if (btn) btn.disabled = locked;
}

async function runTaskAction(ctx: AppContext, action: string, id: string, btn: HTMLButtonElement | null) {
  const task = rawRows.find((t) => taskIdOf(t) === id);
  if (!task || !action) {
    showToast('任务列表已更新，请刷新后重试', 'error');
    void loadTasks(ctx, true);
    return;
  }
  if (action === 'terms') {
    state.termScopeFilter = id;
    state.pageState.terms = 1;
    location.hash = '#/terms';
    ctx.loadGlossary();
    return;
  }
  if (action === 'review') {
    location.hash = '#/review';
    ctx.loadReview(id);
    return;
  }
  if (action === 'retranslate-mgmt') {
    location.hash = '#/retranslate';
    ctx.loadRetranslate(id);
    return;
  }
  const lock = `${action}:${id}`;
  if (actionBusy.has(lock)) return;
  let prefix = '操作失败';
  if (action === 'run') prefix = '启动翻译失败';
  else if (action === 'pause') prefix = '暂停失败';
  else if (action === 'delete') prefix = '删除失败';
  else if (action === 'export-download') prefix = '下载失败';
  actionBusy.add(lock);
  setButtonBusy(btn, true);
  try {
    if (action === 'run') {
      const r = assertApiSuccess(await api(`/tasks/${encodeURIComponent(id)}/run`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({}),
      }));
      showToast(task.status === 'paused' || task.status === 'failed' ? '已继续翻译任务' : '已启动翻译任务', 'ok');
    } else if (action === 'pause') {
      assertApiSuccess(await api(`/tasks/${encodeURIComponent(id)}/pause`, { method: 'POST' }));
      showToast('已提交暂停请求，将在当前批次完成后暂停任务', 'ok');
    } else if (action === 'delete') {
      if (!confirm(taskDeleteConfirmText(task))) return;
      const r = assertApiSuccess(await api(`/tasks/${encodeURIComponent(id)}`, { method: 'DELETE' }));
      const res = r as { pendingDelete?: unknown; immediate?: unknown; cancelledImport?: unknown };
      if (res?.pendingDelete) showToast('已加入删除队列，约 5 分钟后清理任务数据；最终产物已登记到「产物管理」', 'ok');
      else if (res?.cancelledImport) showToast('已取消导入并删除任务', 'ok');
      else showToast('已删除任务', 'ok');
    } else if (action === 'export-download') {
      await downloadWithAuth(`/tasks/${encodeURIComponent(id)}/export`, String(id) + '.json');
      showToast('已生成并下载任务产物', 'ok');
      ctx.scheduleLoadAll();
    } else {
      showToast('不支持的任务操作', 'error');
    }
  } catch (e) {
    showToast(`${prefix}：${taskErrorMessage(e)}`, 'error');
  } finally {
    actionBusy.delete(lock);
    if (pageActive) await loadTasks(ctx, true);
  }
}

export function enterTasks(ctx: AppContext) {
  boundCtx = ctx;
  pageActive = true;
  void loadTasks(ctx, true);
  void loadCodeFilterSetting();
  void loadTargetLangSetting();
}

/** 读取服务端保存的全局导入默认语言并同步到工具栏；任务自身语言不受影响。 */
async function loadTargetLangSetting() {
  const seq = ++targetLangSettingRequest;
  try {
    const r = assertApiSuccess(await api('/settings/target-lang')) as { targetLang?: unknown } | null;
    if (seq !== targetLangSettingRequest || !pageActive) return;
    savedDefaultTargetLang = setTargetLangSelect(r?.targetLang);
  } catch (e) {
    if (seq !== targetLangSettingRequest || !pageActive) return;
    showToast(`默认目标语言加载失败：${taskErrorMessage(e)}`, 'error');
  }
}

/** 读取全局“过滤代码片段”开关并同步到导入工具栏勾选框（默认开启；失败时保持勾选）。 */
async function loadCodeFilterSetting() {
  const seq = ++codeFilterRequest;
  try {
    const r = assertApiSuccess(await api('/settings/code-filter')) as { enabled?: unknown } | null;
    if (seq !== codeFilterRequest || !pageActive) return;
    const el = byId<HTMLInputElement>('codeSnippetFilter');
    if (el && typeof r?.enabled === 'boolean') el.checked = r.enabled;
  } catch (e) {
    if (seq !== codeFilterRequest || !pageActive) return;
    showToast(`代码片段过滤设置加载失败：${taskErrorMessage(e)}`, 'error');
  }
}

export function leaveTasks() {
  pageActive = false;
  codeFilterRequest++;
  targetLangSettingRequest++;
  loadRequests.invalidate();
  loading = false;
  actionBusy.clear();
}

/** 绑定筛选/重试/暂停全部/按钮委托，仅首次调用生效。 */
export function initTasksHandlers(ctx: AppContext) {
  boundCtx = ctx;
  if (handlersBound) return;
  handlersBound = true;
  const kwEl = byId<HTMLInputElement>('tasksKeyword');
  const stEl = byId<HTMLSelectElement>('tasksStatusFilter');
  const sortEl = byId<HTMLSelectElement>('tasksSort');
  kwEl?.addEventListener('input', () => {
    state.pageState.tasks = 1;
    if (pageActive && viewStatus === 'ready') renderTasks(ctx, true);
  });
  stEl?.addEventListener('change', () => {
    state.pageState.tasks = 1;
    if (pageActive && viewStatus === 'ready') renderTasks(ctx, true);
  });
  sortEl?.addEventListener('change', () => {
    state.pageState.tasks = 1;
    if (pageActive && viewStatus === 'ready') renderTasks(ctx, true);
  });
  byId<HTMLButtonElement>('tasksResetFiltersBtn')?.addEventListener('click', () => {
    if (kwEl) kwEl.value = '';
    if (stEl) stEl.value = '';
    if (sortEl) sortEl.value = 'created-desc';
    state.pageState.tasks = 1;
    if (pageActive && viewStatus === 'ready') renderTasks(ctx, true);
  });
  retryEl()?.addEventListener('click', () => { void loadTasks(ctx, true); });
  // 全局默认目标语言：只影响之后新建/导入的任务；保存失败回滚为服务端最后一次确认的值。
  byId<HTMLSelectElement>('targetLangSelect')?.addEventListener('change', async (event) => {
    const el = event.currentTarget as HTMLSelectElement;
    const wanted = normalizeTargetLang(el.value) ?? currentTargetLang();
    el.disabled = true;
    try {
      const r = assertApiSuccess(await api('/settings/target-lang', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ targetLang: wanted }),
      })) as { targetLang?: unknown } | null;
      savedDefaultTargetLang = setTargetLangSelect(r?.targetLang ?? wanted);
      showToast(`已保存全局默认目标语言：${targetLangLabel(savedDefaultTargetLang)}（仅影响之后新建或导入的任务）`, 'ok');
    } catch (e) {
      el.value = savedDefaultTargetLang;
      showToast(`保存默认目标语言失败：${taskErrorMessage(e)}`, 'error');
    } finally {
      el.disabled = false;
    }
  });
  // 代码片段过滤开关：即时保存到全局设置（POST /settings/code-filter），保存失败回滚勾选状态。
  byId<HTMLInputElement>('codeSnippetFilter')?.addEventListener('change', async (event) => {
    const el = event.currentTarget as HTMLInputElement;
    const wanted = el.checked;
    el.disabled = true;
    try {
      const r = assertApiSuccess(await api('/settings/code-filter', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: wanted }),
      })) as { enabled?: unknown } | null;
      const saved = typeof r?.enabled === 'boolean' ? r.enabled : wanted;
      el.checked = saved;
      showToast(saved
        ? '已开启代码片段过滤：纯代码、符号、变量引用等规则命中的词条不送翻译'
        : '已关闭代码片段过滤：纯代码、符号、变量引用等词条也会翻译（数字、ID/路径、命令仍跳过）', 'ok');
    } catch (e) {
      el.checked = !wanted;
      showToast(`保存代码片段过滤设置失败：${taskErrorMessage(e)}`, 'error');
    } finally {
      el.disabled = false;
    }
  });
  byId('tasksBody')?.addEventListener('click', (event) => {
    const target = event.target instanceof Element ? event.target.closest('button[data-action]') as HTMLButtonElement | null : null;
    if (!target || target.disabled) return;
    const action = String(target.dataset.action || '');
    const id = String(target.dataset.id || '');
    void runTaskAction(ctx, action, id, target);
  });
  pauseAllEl()?.addEventListener('click', async () => {
    if (!confirm('确定暂停全部正在运行的任务？将等待各任务当前批次完成后生效，已领取的批次不会中断。')) return;
    const btn = pauseAllEl();
    setButtonBusy(btn, true);
    try {
      const r = assertApiSuccess(await api('/tasks/pause-all', { method: 'POST' }));
      const affected = Number((r as { affected?: unknown } | null)?.affected ?? 0) || 0;
      if (affected > 0) showToast(`已提交暂停请求，${affected} 个任务将在当前批次完成后暂停`, 'ok');
      else showToast('当前没有正在运行的任务', 'ok');
    } catch (e) {
      showToast(`暂停失败：${taskErrorMessage(e)}`, 'error');
    } finally {
      if (pageActive && boundCtx) await loadTasks(boundCtx, true);
    }
  });
}
