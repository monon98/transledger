import { api, downloadWithAuth } from '../api';
import { esc, formatBytes } from '../utils';
import { showToast } from '../ui';
import {
  ARTIFACT_PAGE_SIZES,
  ARTIFACT_PREFS_KEY,
  ARTIFACT_RETENTION_DEFAULT,
  DEFAULT_ARTIFACT_PREFS,
  type ArtifactListResult,
  type ArtifactPrefs,
  artifactExpiryHint,
  artifactStatus,
  artifactSummaryText,
  artifactTaskText,
  artifactTypeLabel,
  formatArtifactTime,
  parseArtifactListResponse,
  parseArtifactPrefs,
  parseArtifactRetentionResponse,
  serializeArtifactPrefs,
  validateArtifactRetentionInput,
} from '../view/artifact-view';

interface ArtifactFilters {
  q: string;
  format: string;
}

let prefs: ArtifactPrefs = { ...DEFAULT_ARTIFACT_PREFS };
let filters: ArtifactFilters = { q: '', format: 'all' };
let currentPage = 1;
let retentionDays = ARTIFACT_RETENTION_DEFAULT;
let requestSeq = 0;
let searchTimer: ReturnType<typeof setTimeout> | undefined;
let saveRetentionSeq = 0;
let activeCtx: AppContext | null = null;
let hasLoaded = false;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error ?? '未知错误');
}

function byId<T extends HTMLElement = HTMLElement>(id: string): T | null {
  return document.getElementById(id) as T | null;
}

function setGlobalError(message: string) {
  const box = byId('artifactsError');
  const text = byId('artifactsErrorText');
  if (!box || !text) return;
  text.textContent = message;
  box.hidden = !message;
}

function setRetentionFeedback(message: string, kind: 'ok' | 'error' | '' = '') {
  const el = byId('artifactRetentionFeedback');
  if (!el) return;
  el.textContent = message;
  el.classList.toggle('is-ok', kind === 'ok');
  el.classList.toggle('is-error', kind === 'error');
}

function setLoading(loading: boolean) {
  const busy = byId('artifactsBusy');
  if (busy) busy.hidden = !loading;
  const body = byId('artifactsBody');
  if (body) body.setAttribute('aria-busy', loading ? 'true' : 'false');
}

function persistPrefs() {
  try {
    localStorage.setItem(ARTIFACT_PREFS_KEY, serializeArtifactPrefs(prefs));
  } catch {
    // 浏览器禁用 localStorage 时仍使用当前会话内的偏好。
  }
}

function syncFilterControls() {
  const search = byId<HTMLInputElement>('artifactSearchInput');
  if (search && search.value !== filters.q) search.value = filters.q;
  const format = byId<HTMLSelectElement>('artifactFormatSelect');
  if (format) format.value = filters.format;
  const reset = byId<HTMLButtonElement>('artifactResetFiltersBtn');
  if (reset) reset.hidden = !filters.q && filters.format === 'all';
  const pageSize = byId<HTMLSelectElement>('artifactPageSizeSelect');
  if (pageSize) pageSize.value = String(prefs.pageSize);
}

function syncRetentionInput(force: boolean) {
  const input = byId<HTMLInputElement>('artifactRetentionDays');
  if (!input) return;
  if (force || document.activeElement !== input) input.value = String(retentionDays);
}

function makeButton(text: string, className: string, action: string, attrs: Record<string, string> = {}): HTMLButtonElement {
  const button = document.createElement('button');
  button.type = 'button';
  button.textContent = text;
  if (className) button.className = className;
  button.dataset.action = action;
  for (const [key, value] of Object.entries(attrs)) button.setAttribute(key, value);
  return button;
}

function renderPager(ctx: AppContext, result: ArtifactListResult) {
  const pager = byId('artifactsPager');
  if (!pager) return;
  pager.innerHTML = '';
  const totalPages = Math.max(1, Math.ceil(result.total / result.pageSize));
  if (result.total === 0) return;
  const nav = document.createElement('div');
  nav.className = 'artifacts-pager-bar';
  nav.setAttribute('aria-label', '产物列表分页');

  const addPageButton = (label: string, page: number, options: { current?: boolean; disabled?: boolean; title?: string } = {}) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = label;
    button.className = 'btn-light artifacts-page-btn' + (options.current ? ' is-current' : '');
    if (options.title) button.title = options.title;
    button.disabled = !!options.disabled;
    if (options.current) button.setAttribute('aria-current', 'page');
    if (!options.disabled && !options.current) {
      button.dataset.action = 'artifact-page';
      button.dataset.page = String(page);
      button.addEventListener('click', () => {
        currentPage = page;
        ctx.loadArtifacts();
      });
    }
    nav.appendChild(button);
  };

  addPageButton('首页', 1, { disabled: currentPage <= 1, title: '第一页' });
  addPageButton('上一页', currentPage - 1, { disabled: currentPage <= 1 });
  const candidates = Array.from(new Set([1, totalPages, currentPage - 1, currentPage, currentPage + 1]))
    .filter((page) => page >= 1 && page <= totalPages)
    .sort((a, b) => a - b);
  let previous = 0;
  for (const page of candidates) {
    if (previous && page - previous > 1) {
      const ellipsis = document.createElement('span');
      ellipsis.className = 'artifacts-page-gap';
      ellipsis.textContent = '…';
      nav.appendChild(ellipsis);
    }
    addPageButton(String(page), page, { current: page === currentPage, title: `第 ${page} 页` });
    previous = page;
  }
  addPageButton('下一页', currentPage + 1, { disabled: currentPage >= totalPages });
  addPageButton('末页', totalPages, { disabled: currentPage >= totalPages, title: '最后一页' });

  const info = document.createElement('span');
  info.className = 'artifacts-page-info';
  info.textContent = `第 ${Math.min(currentPage, totalPages)} / ${totalPages} 页 · 每页 ${result.pageSize} 条`;
  nav.appendChild(info);
  pager.appendChild(nav);
}

function renderRows(result: ArtifactListResult) {
  const tbody = byId('artifactsBody');
  if (!tbody) return;
  tbody.innerHTML = '';
  if (result.items.length === 0) {
    const tr = document.createElement('tr');
    const td = document.createElement('td');
    td.colSpan = 7;
    td.className = 'artifacts-empty';
    const filtered = !!filters.q || filters.format !== 'all';
    td.textContent = filtered ? '没有符合当前筛选条件的产物，可清空筛选后重试。' : '暂无保留中的产物；任务删除后生成的最终产物会出现在这里。';
    tr.appendChild(td);
    tbody.appendChild(tr);
    return;
  }
  for (const item of result.items) {
    const tr = document.createElement('tr');
    tr.dataset.artifactId = item.id;
    const status = artifactStatus(item);
    const task = artifactTaskText(item);
    const canDownload = item.available && status.key === 'available';
    const sourceLine = item.sourceFileName && item.sourceFileName !== item.fileName
      ? `<div class="artifact-sub" title="源文件：${esc(item.sourceFileName)}">来自 ${esc(item.sourceFileName)}</div>`
      : '';
    tr.innerHTML = `
      <td class="artifact-name-cell">
        <div class="artifact-primary" title="${esc(item.fileName)}">${esc(item.fileName)}</div>
        ${sourceLine}
        <div class="artifact-sub artifact-id" title="产物 ID：${esc(item.id)}">ID ${esc(item.id)}</div>
      </td>
      <td class="artifact-task-cell">
        ${task.name ? `<div class="artifact-primary" title="${esc(task.name)}">${esc(task.name)}</div>` : '<div class="artifact-sub">—</div>'}
        ${task.id ? `<div class="artifact-sub" title="任务 ID：${esc(task.id)}">${esc(task.id)}</div>` : ''}
      </td>
      <td>
        <span class="artifact-format-badge">${esc(artifactTypeLabel(item.fileName))}</span>
        ${item.targetLang ? `<span class="badge artifact-lang-badge" title="目标语言">${esc(item.targetLang)}</span>` : ''}
        <div class="artifact-sub">${item.kind === 'final' ? '最终产物' : esc(item.kind || '产物')}</div>
      </td>
      <td class="artifact-size" title="${esc(String(item.sizeBytes))} 字节">${esc(formatBytes(item.sizeBytes))}</td>
      <td class="artifact-time" title="${esc(formatArtifactTime(item.createdAt))}">${esc(formatArtifactTime(item.createdAt))}</td>
      <td class="artifact-time">
        <div>${esc(formatArtifactTime(item.expiresAt))}</div>
        <div class="artifact-sub" title="${esc(status.hint)}">${esc(artifactExpiryHint(item))} · <span class="artifact-status is-${status.key}" title="${esc(status.hint)}">${esc(status.label)}</span></div>
      </td>
      <td class="artifact-actions">
        <button type="button" class="btn-light" data-action="download-artifact" data-url="${esc(item.downloadUrl)}" data-file="${esc(item.fileName)}" ${canDownload ? '' : 'disabled'} title="${esc(canDownload ? '下载产物文件' : status.hint)}">下载</button>
        <button type="button" class="btn-danger" data-action="delete-artifact" data-id="${esc(item.id)}" data-file="${esc(item.fileName)}">删除</button>
      </td>`;
    tbody.appendChild(tr);
  }
}

function renderArtifacts(ctx: AppContext, result: ArtifactListResult) {
  const summary = byId('artifactsSummary');
  if (summary) {
    summary.textContent = artifactSummaryText(result, !!filters.q || filters.format !== 'all');
  }
  retentionDays = result.retentionDays;
  syncRetentionInput(false);
  renderRows(result);
  renderPager(ctx, result);
}

export async function loadArtifacts(ctx: AppContext, opts: { background?: boolean } = {}) {
  activeCtx = ctx;
  const background = !!opts.background;
  if (background && document.hidden) return;
  const seq = ++requestSeq;
  if (!background) setLoading(true);
  const query = new URLSearchParams();
  query.set('limit', String(prefs.pageSize));
  query.set('offset', String((currentPage - 1) * prefs.pageSize));
  if (filters.q.trim()) query.set('q', filters.q.trim());
  if (filters.format !== 'all') query.set('format', filters.format);

  const [settingsResult, listResult] = await Promise.allSettled([
    api('/settings/artifacts', { timeoutMs: 15000 }),
    api('/artifacts?' + query.toString(), { timeoutMs: 20000 }),
  ]);
  if (seq !== requestSeq) return;
  const errors: string[] = [];
  if (settingsResult.status === 'fulfilled') {
    const parsed = parseArtifactRetentionResponse(settingsResult.value);
    if (parsed.saved) {
      retentionDays = parsed.retentionDays;
      syncRetentionInput(false);
    } else {
      errors.push('保留期设置返回了无法识别的数据');
    }
  } else {
    errors.push('读取保留期失败：' + errorMessage(settingsResult.reason));
  }

  try {
    if (listResult.status === 'rejected') throw listResult.reason;
    const result = parseArtifactListResponse(listResult.value);
    const totalPages = Math.max(1, Math.ceil(result.total / result.pageSize));
    if (result.total > 0 && result.items.length === 0 && currentPage > totalPages) {
      currentPage = totalPages;
      setLoading(false);
      return loadArtifacts(ctx, opts);
    }
    hasLoaded = true;
    renderArtifacts(ctx, result);
  } catch (error) {
    const message = '加载产物失败：' + errorMessage(error);
    errors.push(message);
    if (!hasLoaded) {
      const tbody = byId('artifactsBody');
      if (tbody) tbody.innerHTML = '<tr><td colspan="7" class="artifacts-empty">产物列表加载失败，请点击“重试”重新加载。</td></tr>';
      const summary = byId('artifactsSummary');
      if (summary) summary.textContent = '暂时无法获取产物数据';
      const pager = byId('artifactsPager');
      if (pager) pager.innerHTML = '';
    }
  }
  setGlobalError(errors.join('；'));
  if (seq === requestSeq) setLoading(false);
}

export function enterArtifacts(ctx: AppContext) {
  activeCtx = ctx;
  prefs = parseArtifactPrefs((() => {
    try { return localStorage.getItem(ARTIFACT_PREFS_KEY); } catch { return null; }
  })());
  filters = { q: filters.q, format: prefs.format };
  currentPage = 1;
  syncFilterControls();
  syncRetentionInput(true);
  setRetentionFeedback('');
  return loadArtifacts(ctx);
}

export function leaveArtifacts() {
  if (searchTimer) {
    clearTimeout(searchTimer);
    searchTimer = undefined;
  }
  requestSeq++;
  setLoading(false);
  setGlobalError('');
}

export function initArtifactsHandlers(ctx: AppContext) {
  activeCtx = ctx;
  prefs = parseArtifactPrefs((() => {
    try { return localStorage.getItem(ARTIFACT_PREFS_KEY); } catch { return null; }
  })());
  filters = { q: filters.q, format: prefs.format };
  syncFilterControls();
  syncRetentionInput(true);

  byId('artifactRefreshBtn')?.addEventListener('click', () => {
    if (searchTimer) clearTimeout(searchTimer);
    loadArtifacts(ctx);
  });
  byId('artifactSearchInput')?.addEventListener('input', (event) => {
    filters.q = (event.target as HTMLInputElement).value.trim();
    currentPage = 1;
    syncFilterControls();
    if (searchTimer) clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
      searchTimer = undefined;
      const view = byId('view-artifacts');
      if (!view || !view.classList.contains('active') || document.hidden) return;
      loadArtifacts(ctx);
    }, 300);
  });
  byId('artifactSearchInput')?.addEventListener('keydown', (event) => {
    if ((event as KeyboardEvent).key !== 'Enter') return;
    if (searchTimer) clearTimeout(searchTimer);
    searchTimer = undefined;
    loadArtifacts(ctx);
  });
  byId('artifactFormatSelect')?.addEventListener('change', (event) => {
    filters.format = (event.target as HTMLSelectElement).value;
    prefs = { ...prefs, format: filters.format };
    currentPage = 1;
    persistPrefs();
    syncFilterControls();
    loadArtifacts(ctx);
  });
  byId('artifactResetFiltersBtn')?.addEventListener('click', () => {
    filters = { q: '', format: 'all' };
    prefs = { ...prefs, format: 'all' };
    currentPage = 1;
    persistPrefs();
    syncFilterControls();
    loadArtifacts(ctx);
  });
  byId('artifactPageSizeSelect')?.addEventListener('change', (event) => {
    const next = Number((event.target as HTMLSelectElement).value);
    if (!(ARTIFACT_PAGE_SIZES as readonly number[]).includes(next)) return;
    prefs = { ...prefs, pageSize: next };
    currentPage = 1;
    persistPrefs();
    loadArtifacts(ctx);
  });
  byId('artifactsRetryBtn')?.addEventListener('click', () => loadArtifacts(ctx));

  const saveRetention = async () => {
    const input = byId<HTMLInputElement>('artifactRetentionDays');
    const button = byId<HTMLButtonElement>('artifactRetentionSaveBtn');
    if (!input || !button) return;
    const validation = validateArtifactRetentionInput(input.value);
    if (!validation.ok) {
      setRetentionFeedback(validation.error, 'error');
      input.focus();
      return;
    }
    const seq = ++saveRetentionSeq;
    button.disabled = true;
    input.disabled = true;
    setRetentionFeedback('正在保存保留期…');
    try {
      const raw = await api('/settings/artifacts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ retentionDays: validation.value }),
        timeoutMs: 15000,
      });
      const parsed = parseArtifactRetentionResponse(raw);
      if (seq !== saveRetentionSeq) return;
      if (!parsed.saved) throw new Error('服务返回的保留期无效');
      retentionDays = parsed.retentionDays;
      input.value = String(retentionDays);
      setRetentionFeedback(`保留期已更新为 ${retentionDays} 天，过期产物会从列表中移除。`, 'ok');
      showToast(`产物保留期已设为 ${retentionDays} 天`, 'ok');
      await loadArtifacts(ctx, { background: true });
    } catch (error) {
      if (seq !== saveRetentionSeq) return;
      setRetentionFeedback('保存保留期失败：' + errorMessage(error), 'error');
      showToast('保存保留期失败：' + errorMessage(error), 'error');
    } finally {
      if (seq === saveRetentionSeq) {
        button.disabled = false;
        input.disabled = false;
      }
    }
  };
  byId('artifactRetentionSaveBtn')?.addEventListener('click', () => { void saveRetention(); });
  byId('artifactRetentionDays')?.addEventListener('keydown', (event) => {
    if ((event as KeyboardEvent).key === 'Enter') {
      event.preventDefault();
      void saveRetention();
    }
  });
  byId('artifactRetentionDays')?.addEventListener('input', () => setRetentionFeedback(''));

  const tbody = byId('artifactsBody');
  tbody?.addEventListener('click', async (event) => {
    const target = event.target as HTMLElement | null;
    const button = target?.closest<HTMLButtonElement>('button[data-action]');
    if (!button || !tbody.contains(button) || button.disabled) return;
    const action = button.dataset.action;
    if (action === 'download-artifact') {
      const url = button.dataset.url || '';
      const fileName = button.dataset.file || 'artifact';
      if (!url) {
        showToast('下载失败：缺少下载地址', 'error');
        return;
      }
      const previous = button.textContent || '下载';
      button.disabled = true;
      button.textContent = '下载中…';
      try {
        await downloadWithAuth(url, fileName);
        showToast(`已开始下载：${fileName}`, 'ok');
      } catch (error) {
        showToast('下载失败：' + errorMessage(error), 'error');
      } finally {
        button.disabled = false;
        button.textContent = previous;
      }
      return;
    }
    if (action === 'delete-artifact') {
      const id = button.dataset.id || '';
      const fileName = button.dataset.file || id;
      if (!id) return;
      const confirmed = confirm(`确认删除产物「${fileName}」？\n删除记录后无法恢复；若文件仍被其他产物引用，则只删除该记录并保留文件。`);
      if (!confirmed) return;
      const previous = button.textContent || '删除';
      button.disabled = true;
      button.textContent = '删除中…';
      try {
        await api('/artifacts/' + encodeURIComponent(id), { method: 'DELETE', timeoutMs: 15000 });
        showToast(`产物已删除：${fileName}`, 'ok');
        await loadArtifacts(ctx, { background: true });
      } catch (error) {
        button.disabled = false;
        button.textContent = previous;
        showToast('删除产物失败：' + errorMessage(error), 'error');
      }
    }
  });
}

export function refreshArtifacts() {
  if (!activeCtx) return Promise.resolve();
  return loadArtifacts(activeCtx, { background: true });
}
