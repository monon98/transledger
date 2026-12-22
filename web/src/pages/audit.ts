import { api, downloadWithAuth } from '../api';
import { state } from '../state';
import { showToast, pager } from '../ui';
import {
  AUDIT_ACTION_OPTIONS, AUDIT_RESULT_OPTIONS,
  auditActionInfo, auditActorInfo, auditDayKey, auditDayLabel, auditResultInfo,
  buildAuditQuery, formatAuditRelative, formatAuditTimestamp, formatUtcOffset,
  parseAuditMeta, summarizeAuditMeta,
  type AuditMetaView,
} from '../format/audit-format';

// 审计页只在本页可见时加载/刷新；筛选与每页条数保存在浏览器本机。
const AUDIT_STORAGE_KEY = 'auditFilters';
const AUDIT_AUTO_INTERVAL_MS = 15000;
type AuditRecord = Record<string, unknown>;
interface AuditPage {
  items: AuditRecord[];
  total: number;
  limit: number;
  offset: number;
  retentionDays: number | null;
}

let auditReqSeq = 0;
let auditData: AuditPage | null = null;
let auditLastLoadedAt = 0;
let auditLoading = false;
let auditExporting = false;
let auditInitialized = false;
let auditCtx: AppContext | null = null;
let auditAutoTimer: ReturnType<typeof setInterval> | null = null;
const expandedAuditRows = new Set<string>();

function byId<T extends HTMLElement = HTMLElement>(id: string): T | null {
  return document.getElementById(id) as T | null;
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className?: string, text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function button(className: string, text: string): HTMLButtonElement {
  const node = el('button', className, text);
  node.type = 'button';
  return node;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function normalizeAuditPageSize(value: unknown): number {
  const n = Number(value);
  return n === 20 || n === 50 || n === 100 ? n : 20;
}

function countOr(value: unknown, fallback: number): number {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback;
}

function normalizeAuditResponse(raw: unknown, requested: { limit: number; offset: number }): AuditPage {
  if (Array.isArray(raw)) {
    return { items: raw.filter(isRecord), total: raw.length, limit: requested.limit, offset: requested.offset, retentionDays: null };
  }
  const obj = isRecord(raw) ? raw : {};
  const items = Array.isArray(obj.items) ? obj.items.filter(isRecord) : [];
  const limit = Math.max(1, countOr(obj.limit, requested.limit));
  const retention = Number(obj.retentionDays);
  return {
    items,
    total: countOr(obj.total, items.length),
    limit,
    offset: countOr(obj.offset, requested.offset),
    retentionDays: Number.isFinite(retention) && retention > 0 ? Math.floor(retention) : null,
  };
}

function auditTs(item: AuditRecord): number | null {
  const raw = item.ts;
  if (typeof raw !== 'number' && typeof raw !== 'string') return null;
  if (raw === '') return null;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}

function setFieldValue(id: string, value: string): void {
  const node = byId<HTMLInputElement | HTMLSelectElement>(id);
  if (!node) return;
  if (node instanceof HTMLSelectElement && !Array.from(node.options).some((opt) => opt.value === value)) return;
  node.value = value;
}

function readAuditFilters() {
  return {
    q: String(byId<HTMLInputElement>('auditSearch')?.value ?? ''),
    taskId: String(byId<HTMLInputElement>('auditTaskId')?.value ?? ''),
    actor: String(byId<HTMLSelectElement>('auditActor')?.value ?? ''),
    action: String(byId<HTMLSelectElement>('auditAction')?.value ?? ''),
    result: String(byId<HTMLSelectElement>('auditResult')?.value ?? ''),
    fromDate: String(byId<HTMLInputElement>('auditFrom')?.value ?? ''),
    toDate: String(byId<HTMLInputElement>('auditTo')?.value ?? ''),
  };
}

function persistAuditState(): void {
  try {
    localStorage.setItem(AUDIT_STORAGE_KEY, JSON.stringify({
      ...readAuditFilters(),
      pageSize: normalizeAuditPageSize(state.auditPageSize),
    }));
  } catch (_) { /* 浏览器禁用存储时只影响记忆筛选，不影响查询 */ }
}

function restoreAuditState(): void {
  try {
    const raw = localStorage.getItem(AUDIT_STORAGE_KEY);
    if (!raw) return;
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed)) return;
    for (const key of ['q', 'taskId', 'actor', 'action', 'result', 'fromDate', 'toDate'] as const) {
      const value = parsed[key];
      if (typeof value === 'string') setFieldValue(key === 'q' ? 'auditSearch' : key === 'taskId' ? 'auditTaskId' : key === 'actor' ? 'auditActor' : key === 'action' ? 'auditAction' : key === 'result' ? 'auditResult' : key === 'fromDate' ? 'auditFrom' : 'auditTo', value);
    }
    const pageSize = normalizeAuditPageSize(parsed.pageSize);
    state.auditPageSize = pageSize;
    setFieldValue('auditPageSize', String(pageSize));
  } catch (_) { /* 非法存储内容按默认筛选处理 */ }
}

function fillSelect(id: string, options: ReadonlyArray<{ value: string; label: string }>): void {
  const sel = byId<HTMLSelectElement>(id);
  if (!sel) return;
  for (const item of options) {
    const opt = el('option', undefined, item.label);
    opt.value = item.value;
    sel.appendChild(opt);
  }
}

function setAuditStatus(text: string, isError = false): void {
  const node = byId('auditStatus');
  if (!node) return;
  node.textContent = text;
  node.classList.toggle('audit-status-error', isError);
}

function setAuditError(message: string): void {
  const box = byId('auditError');
  const text = byId('auditErrorText');
  if (text) text.textContent = message;
  if (box) box.hidden = !message;
}

function updateRetentionNote(days: number | null): void {
  const node = byId('auditRetentionText');
  if (!node) return;
  if (days !== null) node.textContent = `审计记录跟随运行日志保留期：当前保留最近 ${days} 天，超期自动清理；可在`;
  else node.textContent = '审计记录跟随运行日志保留期自动清理；可在';
}

function updateTimezoneNote(): void {
  const node = byId('auditTzNote');
  if (!node) return;
  node.textContent = `时间按浏览器本地时区显示（当前 ${formatUtcOffset(new Date())}），按天分组与日期筛选均以本地自然日为准。`;
}

function updateAuditButtons(): void {
  const busy = auditLoading || auditExporting;
  const refresh = byId<HTMLButtonElement>('auditRefreshBtn');
  if (refresh) { refresh.disabled = busy; refresh.textContent = auditLoading ? '刷新中…' : '刷新'; }
  const exportBtn = byId<HTMLButtonElement>('auditExportBtn');
  if (exportBtn) { exportBtn.disabled = busy; exportBtn.textContent = auditExporting ? '导出中…' : '导出 CSV'; }
  const retry = byId<HTMLButtonElement>('auditRetryBtn');
  if (retry) retry.disabled = busy;
  const reset = byId<HTMLButtonElement>('auditResetBtn');
  if (reset) reset.disabled = busy;
  const pagerEl = byId('auditPager');
  if (pagerEl) {
    pagerEl.inert = busy;
    pagerEl.classList.toggle('audit-pager-busy', busy);
  }
  const tableWrap = byId('auditTableWrap');
  if (tableWrap) tableWrap.setAttribute('aria-busy', auditLoading ? 'true' : 'false');
}

function hideAuditResults(): void {
  const tableWrap = byId('auditTableWrap');
  if (tableWrap) tableWrap.hidden = true;
  const empty = byId('auditEmpty');
  if (empty) empty.hidden = true;
  const pagerEl = byId('auditPager');
  if (pagerEl) pagerEl.hidden = true;
}

function detailId(index: number): string {
  return 'auditDetail-' + index;
}

function rowKey(item: AuditRecord, index: number): string {
  return String(item.id ?? '') + '|' + index;
}

function buildDetailRow(view: AuditMetaView, index: number, expanded: boolean): HTMLTableRowElement {
  const tr = el('tr', 'audit-detail-row');
  tr.id = detailId(index);
  tr.hidden = !expanded;
  const td = el('td');
  td.colSpan = 6;
  const wrap = el('div', 'audit-detail');
  const head = el('div', 'audit-detail-head');
  head.append(el('span', 'audit-detail-title', '操作详情与备注'));
  const copyBtn = button('small-btn audit-copy-btn', '复制原值');
  copyBtn.dataset.auditCopy = String(index);
  copyBtn.title = '复制该条审计记录的原始备注文本';
  head.append(copyBtn);
  wrap.append(head);
  if (view.warning) wrap.append(el('p', 'audit-detail-warning', view.warning));
  if (view.state === 'ok') {
    const dl = el('dl', 'audit-detail-grid');
    for (const entry of view.entries) {
      const dt = el('dt');
      dt.append(el('span', 'audit-detail-label', entry.label), el('code', 'audit-key-code', entry.key));
      const dd = el('dd', 'audit-detail-value', entry.value);
      dl.append(dt, dd);
    }
    wrap.append(dl);
  } else {
    wrap.append(el('pre', 'audit-raw', view.rawText));
  }
  td.append(wrap);
  tr.append(td);
  return tr;
}

function renderAuditTable(data: AuditPage, now: number): void {
  const tbody = byId('auditBody');
  if (!tbody) return;
  const frag = document.createDocumentFragment();
  let lastDay = '';
  data.items.forEach((item, index) => {
    const ts = auditTs(item);
    if (ts !== null) {
      const day = auditDayKey(ts);
      if (day && day !== lastDay) {
        const dayRow = el('tr', 'audit-day-row');
        const th = el('th');
        th.colSpan = 6;
        th.scope = 'colgroup';
        th.textContent = auditDayLabel(ts);
        dayRow.append(th);
        frag.append(dayRow);
        lastDay = day;
      }
    }

    const tr = el('tr', 'audit-row');

    const tdTime = el('td', 'audit-col-time');
    tdTime.dataset.label = '时间';
    const timeText = ts !== null ? formatAuditTimestamp(ts) : (item.ts == null || item.ts === '' ? '（未记录时间）' : String(item.ts));
    const timeBox = el('div', 'audit-time', timeText);
    if (ts !== null) timeBox.title = `${timeText} ${formatUtcOffset(new Date(ts))}`;
    tdTime.append(timeBox);
    if (ts !== null) tdTime.append(el('div', 'audit-relative', formatAuditRelative(ts, now) || '刚刚'));
    tr.append(tdTime);

    const actor = auditActorInfo(item.actor);
    const tdActor = el('td', 'audit-col-actor');
    tdActor.dataset.label = '操作者';
    const actorBadge = el('span', `audit-badge audit-actor-${actor.kind}`, actor.label);
    actorBadge.title = actor.mapped ? `原始值：${actor.raw || '（空）'}` : `未识别的操作者原始值：${actor.raw}`;
    tdActor.append(actorBadge);
    tr.append(tdActor);

    const act = auditActionInfo(item.action);
    const tdAction = el('td', 'audit-col-action');
    tdAction.dataset.label = '动作';
    const actText = el('span', act.mapped ? 'audit-action-label' : 'audit-action-label audit-action-unknown', act.label);
    if (!act.mapped) actText.title = '未登记的动作代码，按原始值显示';
    tdAction.append(actText);
    if (act.mapped) tdAction.append(el('code', 'audit-action-code', act.raw));
    tr.append(tdAction);

    const tdTarget = el('td', 'audit-col-target');
    tdTarget.dataset.label = '目标';
    const rawTarget = item.target == null ? '' : String(item.target);
    if (rawTarget.length > 0 && rawTarget.length <= 200) {
      const link = button('audit-link', rawTarget);
      link.dataset.auditKeyword = rawTarget;
      link.title = '按此目标关键词筛选审计记录';
      tdTarget.append(link);
    } else {
      const targetText = el('span', 'audit-target-text', rawTarget || '—');
      if (rawTarget.length > 200) targetText.title = '目标过长，已按原文显示；可复制后在搜索框查询';
      tdTarget.append(targetText);
    }
    const taskId = item.task_id == null ? '' : String(item.task_id);
    if (taskId) {
      const taskLine = el('div', 'audit-task-ref');
      taskLine.append(el('span', 'audit-task-label', '任务 '));
      const taskBtn = button('audit-link audit-task-link', taskId);
      taskBtn.dataset.auditTask = taskId;
      taskBtn.title = '按此任务筛选审计记录';
      taskLine.append(taskBtn);
      tdTarget.append(taskLine);
    }
    tr.append(tdTarget);

    const res = auditResultInfo(item.result);
    const tdResult = el('td', 'audit-col-result');
    tdResult.dataset.label = '结果';
    const resultBadge = el('span', `audit-badge audit-result-${res.tone}`, res.label);
    resultBadge.title = res.mapped ? `原始值：${res.raw}` : '未识别的结果原始值';
    tdResult.append(resultBadge);
    tr.append(tdResult);

    const view = parseAuditMeta(item.meta);
    const tdMeta = el('td', 'audit-col-meta');
    tdMeta.dataset.label = '备注';
    let detailRow: HTMLTableRowElement | null = null;
    if (view.state === 'empty') {
      tdMeta.append(el('span', 'muted', '—'));
    } else {
      const key = rowKey(item, index);
      const isExpanded = expandedAuditRows.has(key);
      const id = detailId(index);
      const summary = summarizeAuditMeta(item.meta) || (view.state === 'ok' ? '展开查看详情' : '展开查看原始备注');
      tdMeta.append(el('div', 'audit-meta-summary', summary));
      const toggle = button('small-btn audit-detail-toggle', isExpanded ? '收起' : '详情');
      toggle.dataset.auditToggle = String(index);
      toggle.setAttribute('aria-expanded', isExpanded ? 'true' : 'false');
      toggle.setAttribute('aria-controls', id);
      toggle.setAttribute('aria-label', `${isExpanded ? '收起' : '查看'}第 ${index + 1} 条审计记录详情`);
      tdMeta.append(toggle);
      detailRow = buildDetailRow(view, index, isExpanded);
    }
    tr.append(tdMeta);
    frag.append(tr);
    if (detailRow) frag.append(detailRow);
  });
  tbody.replaceChildren(frag);
}

function currentAuditPage(data: AuditPage): number {
  const limit = Math.max(1, data.limit);
  const pages = Math.max(1, Math.ceil(data.total / limit));
  return Math.min(pages, Math.max(1, Math.floor(data.offset / limit) + 1));
}

function renderAudit(data: AuditPage, now: number, ctx: AppContext): void {
  const hasItems = data.items.length > 0;
  const tableWrap = byId('auditTableWrap');
  if (tableWrap) tableWrap.hidden = !hasItems;
  const empty = byId('auditEmpty');
  if (empty) empty.hidden = hasItems;
  const pagerEl = byId('auditPager');
  if (pagerEl) pagerEl.hidden = !hasItems;
  if (!hasItems) return;
  renderAuditTable(data, now);
  const page = currentAuditPage(data);
  pager('auditPager', data.total, page, (p) => {
    if (auditLoading || auditExporting) return;
    state.pageState.audit = p;
    void loadAudit(ctx);
  }, data.limit);
}

function isAuditActive(): boolean {
  const view = document.getElementById('view-audit');
  return !!view && view.classList.contains('active');
}

function auditAutoEnabled(): boolean {
  return !!byId<HTMLInputElement>('auditAuto')?.checked;
}

export function stopAuditRealtime(): void {
  if (auditAutoTimer !== null) {
    clearInterval(auditAutoTimer);
    auditAutoTimer = null;
  }
}

function ensureAuditAuto(ctx: AppContext | null): void {
  if (!ctx) return;
  auditCtx = ctx;
  if (auditAutoTimer !== null) return;
  if (!auditAutoEnabled() || !isAuditActive() || document.hidden) return;
  auditAutoTimer = setInterval(() => {
    if (!auditAutoEnabled() || !isAuditActive() || document.hidden) { stopAuditRealtime(); return; }
    if (!auditLoading && !auditExporting) void loadAudit(ctx);
  }, AUDIT_AUTO_INTERVAL_MS);
}

export async function loadAudit(ctx: AppContext): Promise<void> {
  auditCtx = ctx;
  const seq = ++auditReqSeq;
  const page = Math.max(1, Math.floor(Number(state.pageState.audit) || 1));
  const pageSize = normalizeAuditPageSize(state.auditPageSize);
  const offset = (page - 1) * pageSize;
  const built = buildAuditQuery(readAuditFilters(), { limit: pageSize, offset });
  if (!built.ok) {
    auditLoading = false;
    updateAuditButtons();
    setAuditError(built.error);
    setAuditStatus(`筛选条件有误：${built.error}`, true);
    return;
  }
  auditLoading = true;
  setAuditError('');
  updateAuditButtons();
  setAuditStatus(auditData
    ? `正在刷新审计日志…（最近刷新 ${formatAuditTimestamp(auditLastLoadedAt)}）`
    : '正在加载审计日志…');
  ensureAuditAuto(ctx);
  try {
    const raw = await api('/audit' + (built.query ? '?' + built.query : ''));
    if (seq !== auditReqSeq) return;
    const now = Date.now();
    const data = normalizeAuditResponse(raw, { limit: pageSize, offset });
    if (data.items.length === 0 && data.total > 0 && offset > 0) {
      const lastPage = Math.max(1, Math.ceil(data.total / Math.max(1, data.limit)));
      if (lastPage !== page || data.limit !== pageSize) {
        state.pageState.audit = lastPage;
        auditLoading = false;
        updateAuditButtons();
        void loadAudit(ctx);
        return;
      }
    }
    if (data.total === 0) state.pageState.audit = 1;
    auditData = data;
    auditLastLoadedAt = now;
    renderAudit(data, now, ctx);
    updateRetentionNote(data.retentionDays);
    if (data.items.length === 0 && data.total > 0) {
      setAuditStatus(`共 ${data.total} 条记录，但本页未返回数据，请刷新重试`, true);
    } else {
      const pages = Math.max(1, Math.ceil(data.total / Math.max(1, data.limit)));
      const current = currentAuditPage(data);
      const range = data.items.length > 0 ? ` · 当前第 ${data.offset + 1}–${data.offset + data.items.length} 条` : '';
      setAuditStatus(`共 ${data.total} 条记录${range} · 第 ${current} / ${pages} 页 · 最近刷新 ${formatAuditTimestamp(now)}`);
    }
  } catch (err) {
    if (seq !== auditReqSeq) return;
    const msg = errorText(err);
    const previous = auditData && auditLastLoadedAt
      ? `上次成功刷新：${formatAuditTimestamp(auditLastLoadedAt)}。以下仍显示上次成功加载的数据。`
      : '当前没有可显示的数据。';
    setAuditError(`加载审计日志失败：${msg}。${previous}`);
    if (auditData) setAuditStatus(`刷新失败，仍显示上次成功加载的数据（最近刷新 ${formatAuditTimestamp(auditLastLoadedAt)}）`, true);
    else { hideAuditResults(); setAuditStatus('审计日志加载失败', true); }
  } finally {
    if (seq === auditReqSeq) {
      auditLoading = false;
      updateAuditButtons();
    }
  }
}

async function copyText(text: string): Promise<void> {
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(text);
      return;
    }
  } catch (_) { /* 权限或非安全上下文时尝试选区复制 */ }
  const ta = el('textarea');
  ta.value = text;
  ta.setAttribute('readonly', '');
  ta.style.position = 'fixed';
  ta.style.left = '-9999px';
  ta.style.top = '0';
  document.body.append(ta);
  ta.focus();
  ta.select();
  let ok = false;
  try { ok = document.execCommand('copy'); } finally { ta.remove(); }
  if (!ok) throw new Error('复制失败');
}

async function copyAuditRaw(index: number, btn: HTMLButtonElement): Promise<void> {
  const item = auditData?.items[index];
  if (!item) return;
  const view = parseAuditMeta(item.meta);
  if (!view.rawText) {
    showToast('该条记录没有可复制的原始备注', 'error');
    return;
  }
  try {
    await copyText(view.rawText);
    btn.textContent = '已复制';
    showToast('已复制原始备注', 'ok');
    setTimeout(() => { if (btn.isConnected) btn.textContent = '复制原值'; }, 1600);
  } catch (_) {
    showToast('复制失败，请展开后手动选择原始内容', 'error');
  }
}

function applyAuditKeyword(keyword: string): void {
  const input = byId<HTMLInputElement>('auditSearch');
  if (!input) return;
  input.value = keyword.slice(0, 200);
  state.pageState.audit = 1;
  persistAuditState();
  const ctx = auditCtx;
  if (ctx) void loadAudit(ctx);
}

function applyAuditTask(taskId: string): void {
  const input = byId<HTMLInputElement>('auditTaskId');
  if (!input) return;
  input.value = taskId.slice(0, 128);
  state.pageState.audit = 1;
  persistAuditState();
  const ctx = auditCtx;
  if (ctx) void loadAudit(ctx);
}

function toggleAuditDetail(index: number, btn: HTMLButtonElement): void {
  const item = auditData?.items[index];
  if (!item) return;
  const key = rowKey(item, index);
  const expand = !expandedAuditRows.has(key);
  if (expand) expandedAuditRows.add(key);
  else expandedAuditRows.delete(key);
  const detail = document.getElementById(detailId(index));
  if (detail) detail.hidden = !expand;
  btn.setAttribute('aria-expanded', expand ? 'true' : 'false');
  btn.textContent = expand ? '收起' : '详情';
  btn.setAttribute('aria-label', `${expand ? '收起' : '查看'}第 ${index + 1} 条审计记录详情`);
}

function onAuditBodyClick(ev: Event): void {
  const target = ev.target instanceof Element ? ev.target : null;
  const btn = target?.closest('button') as HTMLButtonElement | null;
  if (!btn) return;
  if (btn.dataset.auditToggle !== undefined) {
    const index = Number(btn.dataset.auditToggle);
    if (Number.isInteger(index) && index >= 0) toggleAuditDetail(index, btn);
    return;
  }
  if (btn.dataset.auditKeyword !== undefined) {
    applyAuditKeyword(btn.dataset.auditKeyword);
    return;
  }
  if (btn.dataset.auditTask !== undefined) {
    applyAuditTask(btn.dataset.auditTask);
    return;
  }
  if (btn.dataset.auditCopy !== undefined) {
    const index = Number(btn.dataset.auditCopy);
    if (Number.isInteger(index) && index >= 0) void copyAuditRaw(index, btn);
  }
}

async function exportAudit(): Promise<void> {
  if (auditExporting || auditLoading) return;
  const built = buildAuditQuery(readAuditFilters(), { includePaging: false });
  if (!built.ok) {
    setAuditStatus(`筛选条件有误：${built.error}`, true);
    setAuditError(built.error);
    return;
  }
  auditExporting = true;
  updateAuditButtons();
  try {
    await downloadWithAuth('/audit/export' + (built.query ? '?' + built.query : ''), 'audit.csv');
    showToast('已按当前筛选条件导出审计记录', 'ok');
  } catch (err) {
    showToast(`导出审计记录失败：${errorText(err)}`, 'error');
  } finally {
    auditExporting = false;
    updateAuditButtons();
  }
}

function resetAuditFilters(): void {
  if (auditLoading || auditExporting) return;
  for (const id of ['auditSearch', 'auditTaskId', 'auditActor', 'auditAction', 'auditResult', 'auditFrom', 'auditTo']) {
    setFieldValue(id, '');
  }
  state.pageState.audit = 1;
  persistAuditState();
  const ctx = auditCtx;
  if (ctx) void loadAudit(ctx);
}

export function initAuditHandlers(ctx: AppContext): void {
  auditCtx = ctx;
  if (auditInitialized) return;
  auditInitialized = true;
  fillSelect('auditAction', AUDIT_ACTION_OPTIONS);
  fillSelect('auditResult', AUDIT_RESULT_OPTIONS);
  restoreAuditState();
  updateTimezoneNote();

  const onFilterChange = () => {
    state.pageState.audit = 1;
    persistAuditState();
    const current = auditCtx;
    if (current) void loadAudit(current);
  };
  for (const id of ['auditActor', 'auditAction', 'auditResult', 'auditFrom', 'auditTo']) {
    byId<HTMLSelectElement>(id)?.addEventListener('change', onFilterChange);
  }
  for (const id of ['auditSearch', 'auditTaskId']) {
    const input = byId<HTMLInputElement>(id);
    input?.addEventListener('change', onFilterChange);
    input?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); onFilterChange(); }
    });
  }

  const pageSizeEl = byId<HTMLSelectElement>('auditPageSize');
  pageSizeEl?.addEventListener('change', () => {
    const pageSize = normalizeAuditPageSize(pageSizeEl.value);
    state.auditPageSize = pageSize;
    pageSizeEl.value = String(pageSize);
    state.pageState.audit = 1;
    persistAuditState();
    const current = auditCtx;
    if (current) void loadAudit(current);
  });

  byId<HTMLButtonElement>('auditRefreshBtn')?.addEventListener('click', () => {
    if (auditLoading || auditExporting) return;
    const current = auditCtx;
    if (current) void loadAudit(current);
  });
  byId<HTMLButtonElement>('auditExportBtn')?.addEventListener('click', () => { void exportAudit(); });
  byId<HTMLButtonElement>('auditResetBtn')?.addEventListener('click', resetAuditFilters);
  byId<HTMLButtonElement>('auditRetryBtn')?.addEventListener('click', () => {
    if (auditLoading || auditExporting) return;
    const current = auditCtx;
    if (current) void loadAudit(current);
  });

  const autoEl = byId<HTMLInputElement>('auditAuto');
  autoEl?.addEventListener('change', () => {
    const current = auditCtx;
    if (!current) return;
    if (autoEl.checked) { ensureAuditAuto(current); void loadAudit(current); }
    else stopAuditRealtime();
  });

  byId('auditBody')?.addEventListener('click', onAuditBodyClick);
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) { stopAuditRealtime(); return; }
    const current = auditCtx;
    if (current && isAuditActive() && auditAutoEnabled()) {
      ensureAuditAuto(current);
      if (!auditLoading && !auditExporting) void loadAudit(current);
    }
  });
  window.addEventListener('pagehide', stopAuditRealtime);
}
