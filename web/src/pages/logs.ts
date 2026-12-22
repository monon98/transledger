import { state } from '../state';
import { api } from '../api';
import { todayStr } from '../utils';
import { showToast, pager } from '../ui';
import {
  DEFAULT_LOG_PREFS,
  LOG_FILTER_LEVELS,
  LOG_PAGE_SIZES,
  countLogLevels,
  parseLogLines,
  parseLogPrefs,
  parseLogRetentionResponse,
  parseLogRetentionSave,
  type LogEntry,
  type LogLevelKey,
  type LogPrefs,
} from '../format/log-format';

const PREFS_KEY = 'translate.logsPrefs.v1';
const REALTIME_MS = 3000;
const WRITE_LEVEL_LABELS: Record<string, string> = {
  error: '错误（仅错误）',
  warn: '警告（含错误）',
  info: '信息（重要日志，生产默认）',
  debug: '调试（每个操作，开发模式）',
  trace: '跟踪（最详细）',
  silent: '静默（关闭）',
};
const COUNT_LEVELS: Array<{ key: Exclude<LogLevelKey, 'unknown' | 'raw'>; label: string }> = [
  { key: 'trace', label: '跟踪' },
  { key: 'debug', label: '调试' },
  { key: 'info', label: '信息' },
  { key: 'warn', label: '警告' },
  { key: 'error', label: '错误' },
  { key: 'fatal', label: '严重' },
];

interface LogsViewData {
  entries: LogEntry[];
  total: number;
  page: number;
  pageSize: number;
  realtime: boolean;
}

let logsCtx: AppContext | null = null;
let logsRouteActive = false;
let logsRealtimeTimer: ReturnType<typeof setTimeout> | null = null;
let logsReqSeq = 0;
let logsLoading = false;
let logsLoadingQuiet = false;
let logsData: LogsViewData | null = null;
let logsLastUpdated = '';
let logsPrefs: LogPrefs = { ...DEFAULT_LOG_PREFS };

let currentRetentionDays: number | null = null;
let currentWriteLevel: string | null = null;
let logsRetentionSaving = false;
let logsLevelSaving = false;
let logsSettingsSeq = 0;

function byId<T extends HTMLElement>(id: string): T | null {
  return document.getElementById(id) as T | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function logsRealtimeOn(): boolean {
  const el = byId<HTMLInputElement>('logRealtime');
  return !!el && el.checked === true;
}

export function stopLogsRealtime(): void {
  if (logsRealtimeTimer) {
    clearTimeout(logsRealtimeTimer);
    logsRealtimeTimer = null;
  }
}

/** 仅在“实时日志”开启、仍在日志页且标签页可见时安排下一次拉取；请求完成后才排下一次，避免重叠。 */
function armLogsRealtime(ctx: AppContext, delay = REALTIME_MS): void {
  if (logsRealtimeTimer || logsLoading || !logsRouteActive || !logsRealtimeOn() || document.hidden) return;
  logsRealtimeTimer = setTimeout(() => {
    logsRealtimeTimer = null;
    if (!logsRouteActive || !logsRealtimeOn() || document.hidden || !logsCtx) return;
    void loadLogs(ctx, true);
  }, delay);
}

function persistLogPrefs(): void {
  try { localStorage.setItem(PREFS_KEY, JSON.stringify(logsPrefs)); } catch (_) { /* 存储不可用时仅本次生效 */ }
}

function readLegacyPrefs(): { search?: unknown; level?: unknown } {
  try {
    return { search: localStorage.getItem('logSearch'), level: localStorage.getItem('logLevel') };
  } catch (_) {
    return {};
  }
}

function ensureLogsDate(): string {
  const dateInput = byId<HTMLInputElement>('logDate');
  if (!dateInput) return '';
  if (!logsPrefs.allDates && !dateInput.value) dateInput.value = todayStr();
  return dateInput.value;
}

function currentSearch(): string {
  const searchEl = byId<HTMLInputElement>('logSearch');
  return (searchEl?.value ?? logsPrefs.search).trim().slice(0, 200);
}

function nowClock(): string {
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function updateLogControls(): void {
  const realtime = logsRealtimeOn();
  const dateInput = byId<HTMLInputElement>('logDate');
  const allDatesEl = byId<HTMLInputElement>('logAllDates');
  const refreshBtn = byId<HTMLButtonElement>('logRefreshBtn');
  const retryBtn = byId<HTMLButtonElement>('logsRetryBtn');
  const errorsOnlyBtn = byId<HTMLButtonElement>('logErrorsOnlyBtn');
  const pageSizeSel = byId<HTMLSelectElement>('logPageSize');
  const pageSizeLabel = pageSizeSel?.parentElement as HTMLElement | null;
  const pagerEl = byId<HTMLElement>('logsPager');
  const listEl = byId<HTMLElement>('logsList');
  if (dateInput) dateInput.disabled = realtime || logsPrefs.allDates;
  if (allDatesEl) {
    allDatesEl.checked = logsPrefs.allDates;
    allDatesEl.disabled = realtime;
  }
  if (pageSizeSel) pageSizeSel.value = String(logsPrefs.pageSize);
  if (pageSizeLabel) pageSizeLabel.style.display = realtime ? 'none' : '';
  if (pagerEl) pagerEl.style.display = realtime ? 'none' : '';
  if (refreshBtn) {
    refreshBtn.disabled = logsLoading && !logsLoadingQuiet;
    refreshBtn.textContent = logsLoading && !logsLoadingQuiet ? '刷新中…' : '刷新日志';
  }
  if (retryBtn) retryBtn.disabled = logsLoading;
  if (errorsOnlyBtn) {
    const active = logsPrefs.level === 'error';
    errorsOnlyBtn.classList.toggle('logs-filter-active', active);
    errorsOnlyBtn.title = active ? '当前只显示错误及以上级别，点击取消' : '只显示错误及以上级别';
  }
  if (listEl) listEl.classList.toggle('logs-busy', logsLoading);
  updateSettingsControls();
}

function updateSettingsControls(): void {
  const retentionBtn = byId<HTMLButtonElement>('logRetentionSaveBtn');
  const retentionInput = byId<HTMLInputElement>('logRetentionDays');
  const levelSel = byId<HTMLSelectElement>('logLevelSelect');
  if (retentionBtn) {
    retentionBtn.disabled = logsRetentionSaving;
    retentionBtn.textContent = logsRetentionSaving ? '保存中…' : '保存日志保留期';
  }
  if (retentionInput) retentionInput.disabled = logsRetentionSaving;
  if (levelSel) levelSel.disabled = logsLevelSaving;
}

function setLogsStatus(text: string, isError = false): void {
  const el = byId<HTMLElement>('logsStatus');
  if (!el) return;
  el.textContent = text;
  el.classList.toggle('logs-status-error', isError);
}

function showLogsError(message: string): void {
  const box = byId<HTMLElement>('logsError');
  const text = byId<HTMLElement>('logsErrorText');
  if (box) box.hidden = !message;
  if (text) text.textContent = message;
}

function appendHighlighted(target: HTMLElement, text: string, query: string): void {
  if (!query) {
    target.textContent = text;
    return;
  }
  const escaped = query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(escaped, 'gi');
  let last = 0;
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) {
    if (match.index > last) target.appendChild(document.createTextNode(text.slice(last, match.index)));
    const mark = document.createElement('mark');
    mark.className = 'logs-hit';
    mark.textContent = match[0];
    target.appendChild(mark);
    last = match.index + match[0].length;
    if (match[0].length === 0) re.lastIndex++;
  }
  if (last < text.length) target.appendChild(document.createTextNode(text.slice(last)));
}

function createLogItem(entry: LogEntry, index: number, query: string): HTMLElement {
  const article = document.createElement('article');
  article.className = `log-entry log-entry-${entry.level}`;
  article.setAttribute('role', 'listitem');
  article.dataset.logIndex = String(index);

  const head = document.createElement('header');
  head.className = 'log-entry-head';
  if (entry.timeText) {
    const time = document.createElement('time');
    time.className = 'log-time';
    time.textContent = entry.timeText;
    if (entry.time !== null) {
      try { time.dateTime = new Date(entry.time).toISOString(); } catch (_) { /* 非法时间仅显示文本 */ }
    }
    head.appendChild(time);
  }
  const badge = document.createElement('span');
  badge.className = `log-level-badge log-level-badge-${entry.level}`;
  badge.textContent = entry.levelText;
  head.appendChild(badge);
  if (entry.scope) {
    const scope = document.createElement('span');
    scope.className = 'log-scope';
    scope.title = '日志 scope';
    appendHighlighted(scope, entry.scope, query);
    head.appendChild(scope);
  }
  const copyBtn = document.createElement('button');
  copyBtn.type = 'button';
  copyBtn.className = 'small-btn log-copy-btn';
  copyBtn.dataset.logCopy = String(index);
  copyBtn.textContent = '复制原文';
  copyBtn.title = '复制该条未改写的原始日志行';
  copyBtn.setAttribute('aria-label', `复制第 ${index + 1} 条日志原文`);
  head.appendChild(copyBtn);
  article.appendChild(head);

  const message = document.createElement('div');
  message.className = 'log-message' + (entry.level === 'raw' ? ' log-message-raw' : '') + (entry.message ? '' : ' log-message-empty');
  if (entry.level === 'raw') appendHighlighted(message, entry.raw, query);
  else if (entry.message) appendHighlighted(message, entry.message, query);
  else message.textContent = '（此条日志没有 msg 字段，可展开附加字段查看）';
  article.appendChild(message);

  if (entry.fields.length > 0) {
    const details = document.createElement('details');
    details.className = 'log-fields';
    const qLower = query.toLowerCase();
    const summaryHit = !qLower || entry.message.toLowerCase().includes(qLower) || entry.scope.toLowerCase().includes(qLower);
    details.open = !!qLower && !summaryHit;
    const summary = document.createElement('summary');
    summary.textContent = `附加字段（${entry.fields.length}）`;
    details.appendChild(summary);
    const dl = document.createElement('dl');
    dl.className = 'log-field-grid';
    for (const field of entry.fields) {
      const dt = document.createElement('dt');
      const code = document.createElement('code');
      code.textContent = field.key;
      dt.appendChild(code);
      const dd = document.createElement('dd');
      appendHighlighted(dd, field.value, query);
      dl.appendChild(dt);
      dl.appendChild(dd);
    }
    details.appendChild(dl);
    article.appendChild(details);
  }
  return article;
}

function renderLogCounts(entries: LogEntry[]): void {
  const host = byId<HTMLElement>('logsCounts');
  if (!host) return;
  host.replaceChildren();
  const counts = countLogLevels(entries);
  const total = document.createElement('span');
  total.className = 'logs-counts-total';
  total.textContent = `本页 ${entries.length} 条`;
  host.appendChild(total);
  for (const item of COUNT_LEVELS) {
    const pill = document.createElement('span');
    pill.className = `logs-count-pill logs-count-${item.key}`;
    pill.textContent = `${item.label} ${counts[item.key]}`;
    pill.title = `本页${item.label}级别 ${counts[item.key]} 条`;
    host.appendChild(pill);
  }
  host.setAttribute('aria-label', `本页级别计数：${COUNT_LEVELS.map((item) => `${item.label}${counts[item.key]}`).join('，')}`);
}

function renderLogEntries(entries: LogEntry[], query: string): void {
  const listEl = byId<HTMLElement>('logsList');
  if (!listEl) return;
  listEl.replaceChildren();
  const frag = document.createDocumentFragment();
  entries.forEach((entry, index) => frag.appendChild(createLogItem(entry, index, query)));
  listEl.appendChild(frag);
  listEl.hidden = entries.length === 0;
}

function emptyMessage(query: string, level: string, allDates: boolean, realtime: boolean): string {
  const filtered = !!query || level !== 'all' || (!allDates && !realtime);
  if (realtime) return filtered ? '当前活动日志文件中没有匹配筛选条件的记录；实时刷新会在新日志写入后自动显示。' : '当前活动日志文件中暂无记录；实时刷新会在新日志写入后自动显示。';
  return filtered ? '没有符合当前筛选条件的日志。可尝试放宽关键词、显示级别或日期范围。' : '所选保留期内暂无运行日志。';
}

function renderLogsSuccess(): void {
  const data = logsData;
  if (!data) return;
  const query = currentSearch();
  showLogsError('');
  renderLogCounts(data.entries);
  renderLogEntries(data.entries, query);
  const emptyEl = byId<HTMLElement>('logsEmpty');
  if (emptyEl) {
    emptyEl.hidden = data.entries.length > 0;
    emptyEl.textContent = emptyMessage(query, logsPrefs.level, logsPrefs.allDates, data.realtime);
  }
  const pagerEl = byId<HTMLElement>('logsPager');
  if (pagerEl) {
    pagerEl.replaceChildren();
    if (!data.realtime && data.total > 0) {
      pagerEl.style.display = '';
      pager('logsPager', data.total, data.page, (p: number) => {
        state.pageState.logs = p;
        if (logsCtx) void loadLogs(logsCtx);
      }, data.pageSize);
    }
  }
  if (data.realtime) {
    setLogsStatus(`实时刷新：每 ${REALTIME_MS / 1000} 秒 · 当前显示 ${data.entries.length} 条匹配日志 · 最近刷新 ${logsLastUpdated}`);
  } else if (data.total === 0) {
    setLogsStatus(`共 0 条匹配日志 · 最近刷新 ${logsLastUpdated}`);
  } else {
    const pages = Math.max(1, Math.ceil(data.total / data.pageSize));
    const start = (data.page - 1) * data.pageSize + 1;
    const end = start + data.entries.length - 1;
    setLogsStatus(`共 ${data.total} 条 · 第 ${start}–${end} 条 · 第 ${data.page} / ${pages} 页 · 最近刷新 ${logsLastUpdated}`);
  }
  updateLogControls();
}

function renderLogsFailure(message: string): void {
  showLogsError(`运行日志加载失败：${message}`);
  if (logsData) {
    renderLogCounts(logsData.entries);
    renderLogEntries(logsData.entries, currentSearch());
    const emptyEl = byId<HTMLElement>('logsEmpty');
    if (emptyEl) emptyEl.hidden = true;
    setLogsStatus(`加载失败，保留上次成功结果 · 上次刷新 ${logsLastUpdated}`, true);
  } else {
    renderLogCounts([]);
    renderLogEntries([], '');
    const emptyEl = byId<HTMLElement>('logsEmpty');
    if (emptyEl) emptyEl.hidden = true;
    setLogsStatus('运行日志加载失败，尚无成功结果；可点击「重试」。', true);
  }
  updateLogControls();
}

/**
 * 拉取当前页面参数对应的日志。
 * background=true 表示由实时定时器触发：不切换主刷新按钮文案，失败后仍按间隔重试。
 */
export async function loadLogs(ctx: AppContext, background = false): Promise<void> {
  const seq = ++logsReqSeq;
  logsLoading = true;
  logsLoadingQuiet = background;
  updateLogControls();
  const realtime = logsRealtimeOn();
  if (!realtime) ensureLogsDate();
  if (!background) {
    setLogsStatus(realtime ? '正在建立实时日志刷新…' : '正在加载运行日志…');
    showLogsError('');
  }

  const dateInput = byId<HTMLInputElement>('logDate');
  const date = realtime || logsPrefs.allDates ? '' : (dateInput?.value || '');
  const q = currentSearch();
  const pageSize = logsPrefs.pageSize;
  const currentPage = realtime ? 1 : Math.max(1, Math.floor(Number(state.pageState.logs) || 1));
  const offset = realtime ? 0 : currentPage * 0 + (currentPage - 1) * pageSize;
  let url = `/logs?limit=${pageSize}&offset=${offset}`;
  if (date) url += '&date=' + encodeURIComponent(date);
  if (q) url += '&q=' + encodeURIComponent(q);
  if (logsPrefs.level && logsPrefs.level !== 'all') url += '&level=' + encodeURIComponent(logsPrefs.level);
  if (realtime) url += '&tail=1';

  try {
    const payload: unknown = await api(url, { timeoutMs: realtime ? 15000 : 120000 });
    if (seq !== logsReqSeq) return;
    let rawLines: unknown[] = [];
    let totalValue: unknown;
    if (Array.isArray(payload)) rawLines = payload;
    else if (isRecord(payload)) {
      rawLines = Array.isArray(payload.lines) ? payload.lines : [];
      totalValue = payload.total;
    }
    const entries = parseLogLines(rawLines.filter((line): line is string => typeof line === 'string'));
    const parsedTotal = typeof totalValue === 'number' && Number.isFinite(totalValue) ? Math.max(0, Math.floor(totalValue)) : entries.length;
    const total = realtime ? entries.length : parsedTotal;
    const pages = Math.max(1, Math.ceil(total / pageSize));
    if (!realtime && total > 0 && currentPage > pages) {
      // 日志轮转或筛选后原页码越界：回到最后一页重新取数，避免把空页当成无结果。
      state.pageState.logs = pages;
      void loadLogs(ctx);
      return;
    }
    const displayPage = realtime ? 1 : (total === 0 ? 1 : currentPage);
    if (!realtime) state.pageState.logs = displayPage;
    logsData = { entries, total, page: displayPage, pageSize, realtime };
    logsLastUpdated = nowClock();
    logsLoading = false;
    logsLoadingQuiet = false;
    renderLogsSuccess();
  } catch (err) {
    if (seq !== logsReqSeq) return;
    logsLoading = false;
    logsLoadingQuiet = false;
    renderLogsFailure(errorText(err));
  } finally {
    if (seq === logsReqSeq) {
      logsLoading = false;
      logsLoadingQuiet = false;
      updateLogControls();
      if (logsRouteActive && logsRealtimeOn() && !document.hidden) armLogsRealtime(ctx);
    }
  }
}

async function loadLogSettings(): Promise<void> {
  const seq = ++logsSettingsSeq;
  const [logsResult, levelResult] = await Promise.allSettled([api('/settings/logs'), api('/settings/log-level')]);
  if (seq !== logsSettingsSeq) return;
  if (logsResult.status === 'fulfilled') {
    const days = parseLogRetentionResponse(logsResult.value);
    if (days !== null) {
      currentRetentionDays = days;
      const input = byId<HTMLInputElement>('logRetentionDays');
      if (input && !logsRetentionSaving) input.value = String(days);
    }
  }
  if (levelResult.status === 'fulfilled') {
    const value = levelResult.value;
    if (isRecord(value) && typeof value.level === 'string' && WRITE_LEVEL_LABELS[value.level]) {
      currentWriteLevel = value.level;
      const select = byId<HTMLSelectElement>('logLevelSelect');
      if (select && !logsLevelSaving) select.value = value.level;
    }
  }
}

async function saveLogRetention(): Promise<void> {
  if (logsRetentionSaving) return;
  const input = byId<HTMLInputElement>('logRetentionDays');
  if (!input) return;
  const raw = input.value.trim();
  const days = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(days) || days < 1) {
    showToast('日志保留期必须为不小于 1 的整数（天）', 'error');
    input.focus();
    return;
  }
  if (currentRetentionDays !== null && days < currentRetentionDays) {
    const ok = confirm(`将日志保留期从 ${currentRetentionDays} 天降低为 ${days} 天？到期后更早的运行日志与审计记录会被清理，无法恢复。`);
    if (!ok) return;
  }
  logsRetentionSaving = true;
  logsSettingsSeq++;
  updateSettingsControls();
  try {
    const response: unknown = await api('/settings/logs', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ retentionDays: days }),
    });
    const saved = parseLogRetentionSave(response);
    if (saved === null) throw new Error('服务端未确认新的保留期');
    currentRetentionDays = saved;
    input.value = String(saved);
    showToast(`日志保留期已保存：${saved} 天（运行日志与审计记录共用）`, 'ok');
  } catch (err) {
    if (currentRetentionDays !== null) input.value = String(currentRetentionDays);
    showToast(`保存日志保留期失败：${errorText(err)}`, 'error');
  } finally {
    logsRetentionSaving = false;
    updateSettingsControls();
  }
}

async function saveWriteLogLevel(): Promise<void> {
  if (logsLevelSaving) return;
  const select = byId<HTMLSelectElement>('logLevelSelect');
  if (!select) return;
  const level = select.value;
  if (!WRITE_LEVEL_LABELS[level]) {
    showToast('请选择有效的写入日志等级', 'error');
    if (currentWriteLevel !== null) select.value = currentWriteLevel;
    return;
  }
  logsLevelSaving = true;
  updateSettingsControls();
  try {
    const response: unknown = await api('/settings/log-level', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ level }),
    });
    if (!isRecord(response) || response.ok !== true || typeof response.level !== 'string') {
      throw new Error(isRecord(response) && typeof response.error === 'string' ? response.error : '服务端未确认写入等级');
    }
    currentWriteLevel = response.level;
    select.value = response.level;
    const suffix = response.level === 'debug' ? '（开发模式，每个操作均记录）' : response.level === 'info' ? '（生产默认，仅记录重要日志）' : '';
    showToast('写入日志等级已切换为：' + (WRITE_LEVEL_LABELS[response.level] ?? response.level) + suffix, 'ok');
  } catch (err) {
    if (currentWriteLevel !== null) select.value = currentWriteLevel;
    showToast(`切换写入日志等级失败：${errorText(err)}`, 'error');
  } finally {
    logsLevelSaving = false;
    updateSettingsControls();
  }
}

async function copyText(text: string): Promise<void> {
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(text);
      return;
    }
  } catch (_) { /* 权限或非安全上下文时回退到选区复制 */ }
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.setAttribute('readonly', '');
  ta.style.position = 'fixed';
  ta.style.left = '-9999px';
  ta.style.top = '0';
  document.body.appendChild(ta);
  ta.focus();
  ta.select();
  let ok = false;
  try { ok = !!document.execCommand('copy'); } finally { ta.remove(); }
  if (!ok) throw new Error('复制失败');
}

async function copyLogRaw(index: number, button: HTMLButtonElement): Promise<void> {
  const entry = logsData?.entries[index];
  if (!entry) return;
  try {
    await copyText(entry.raw);
    button.textContent = '已复制';
    showToast('已复制原始日志', 'ok');
    setTimeout(() => { if (button.isConnected) button.textContent = '复制原文'; }, 1600);
  } catch (_) {
    showToast('复制失败，请展开原始记录后手动选择', 'error');
  }
}

function onLogsListClick(ev: Event): void {
  const target = ev.target instanceof Element ? ev.target : null;
  const button = target?.closest('button[data-log-copy]') as HTMLButtonElement | null;
  if (!button) return;
  const index = Number(button.dataset.logCopy);
  if (Number.isInteger(index) && index >= 0) void copyLogRaw(index, button);
}

function refreshLogsNow(ctx: AppContext): void {
  stopLogsRealtime();
  void loadLogs(ctx);
}

/** 进入运行日志页：拉取当前查询与日志设置；重复进入不会叠加定时器。 */
export function enterLogs(ctx: AppContext): void {
  logsCtx = ctx;
  logsRouteActive = true;
  logsLoading = false;
  logsLoadingQuiet = false;
  stopLogsRealtime();
  updateLogControls();
  void loadLogs(ctx);
  void loadLogSettings();
}

/** 离开运行日志页：停止实时刷新，保留筛选偏好与上次结果供返回时立即显示。 */
export function leaveLogs(): void {
  logsRouteActive = false;
  stopLogsRealtime();
  logsLoading = false;
  logsLoadingQuiet = false;
  updateLogControls();
}

export function initLogsHandlers(ctx: AppContext): void {
  logsCtx = ctx;
  logsPrefs = parseLogPrefs((() => { try { return localStorage.getItem(PREFS_KEY); } catch (_) { return null; } })(), readLegacyPrefs());
  state.logsPageSize = logsPrefs.pageSize;
  const searchEl = byId<HTMLInputElement>('logSearch');
  if (searchEl) searchEl.value = logsPrefs.search;
  const levelEl = byId<HTMLSelectElement>('logLevel');
  if (levelEl) levelEl.value = logsPrefs.level;
  const allDatesEl = byId<HTMLInputElement>('logAllDates');
  if (allDatesEl) allDatesEl.checked = logsPrefs.allDates;
  const dateEl = byId<HTMLInputElement>('logDate');
  if (dateEl && !logsPrefs.allDates) dateEl.value = todayStr();
  updateLogControls();

  byId<HTMLButtonElement>('logRetentionSaveBtn')?.addEventListener('click', () => { void saveLogRetention(); });
  byId<HTMLSelectElement>('logLevelSelect')?.addEventListener('change', () => { void saveWriteLogLevel(); });
  byId<HTMLButtonElement>('logsRetryBtn')?.addEventListener('click', () => { if (!logsLoading) refreshLogsNow(ctx); });
  byId<HTMLButtonElement>('logRefreshBtn')?.addEventListener('click', () => { if (!(logsLoading && !logsLoadingQuiet)) refreshLogsNow(ctx); });

  const applyDate = () => {
    state.pageState.logs = 1;
    refreshLogsNow(ctx);
  };
  dateEl?.addEventListener('change', applyDate);
  allDatesEl?.addEventListener('change', () => {
    logsPrefs = { ...logsPrefs, allDates: !!allDatesEl.checked };
    if (!logsPrefs.allDates && dateEl && !dateEl.value) dateEl.value = todayStr();
    state.pageState.logs = 1;
    persistLogPrefs();
    updateLogControls();
    refreshLogsNow(ctx);
  });

  if (searchEl) {
    const applySearch = () => {
      const next = searchEl.value.trim().slice(0, 200);
      if (searchEl.value !== next) searchEl.value = next;
      logsPrefs = { ...logsPrefs, search: next };
      persistLogPrefs();
      state.pageState.logs = 1;
      refreshLogsNow(ctx);
    };
    searchEl.addEventListener('change', applySearch);
    searchEl.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); applySearch(); }
      else if (e.key === 'Escape') { searchEl.value = ''; applySearch(); }
    });
  }

  const applyLevel = (level: string) => {
    logsPrefs = { ...logsPrefs, level: (LOG_FILTER_LEVELS as readonly string[]).includes(level) ? level : 'all' };
    if (levelEl) levelEl.value = logsPrefs.level;
    persistLogPrefs();
    state.pageState.logs = 1;
    updateLogControls();
    refreshLogsNow(ctx);
  };
  levelEl?.addEventListener('change', () => applyLevel(levelEl.value));
  byId<HTMLButtonElement>('logErrorsOnlyBtn')?.addEventListener('click', () => {
    applyLevel(logsPrefs.level === 'error' ? 'all' : 'error');
  });

  const realtimeEl = byId<HTMLInputElement>('logRealtime');
  realtimeEl?.addEventListener('change', () => {
    stopLogsRealtime();
    if (realtimeEl.checked) state.pageState.logs = 1;
    updateLogControls();
    void loadLogs(ctx);
  });

  const pageSizeEl = byId<HTMLSelectElement>('logPageSize');
  pageSizeEl?.addEventListener('change', () => {
    const size = Number(pageSizeEl.value);
    logsPrefs = { ...logsPrefs, pageSize: (LOG_PAGE_SIZES as readonly number[]).includes(size) ? size : DEFAULT_LOG_PREFS.pageSize };
    state.logsPageSize = logsPrefs.pageSize;
    state.pageState.logs = 1;
    persistLogPrefs();
    updateLogControls();
    refreshLogsNow(ctx);
  });

  const logsList = byId<HTMLElement>('logsList');
  logsList?.addEventListener('click', onLogsListClick);

  document.addEventListener('visibilitychange', () => {
    if (!logsRouteActive || !logsCtx) return;
    if (document.hidden) {
      stopLogsRealtime();
    } else if (logsRealtimeOn() && !logsLoading) {
      void loadLogs(logsCtx);
    }
  });
}
