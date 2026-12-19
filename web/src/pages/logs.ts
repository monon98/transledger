import { state } from '../state';
import { api } from '../api';
import { todayStr } from '../utils';
import { showToast, pager } from '../ui';

function logsRealtimeOn() {
  const el = document.getElementById('logRealtime')!;
  return !!(el && el.checked);
}

const LOG_LEVEL_ZH: Record<string, string> = {
  error: '错误',
  warn: '警告',
  info: '信息',
  debug: '调试',
  trace: '跟踪',
  silent: '静默',
};

let logsRealtimeTimer: ReturnType<typeof setInterval> | null = null;
export function stopLogsRealtime() {
  if (logsRealtimeTimer) { clearInterval(logsRealtimeTimer); logsRealtimeTimer = null; }
}

export async function loadLogs(ctx: AppContext) {
  const dateInput = document.getElementById('logDate')!;
  if (dateInput && !dateInput.value) dateInput.value = todayStr();
  const date = dateInput?.value || '';
  const realtime = logsRealtimeOn();
  const psLabel = document.getElementById('logPageSize')?.parentElement as HTMLElement | null;
  if (psLabel) psLabel.style.display = realtime ? 'none' : '';
  const pagerEl = document.getElementById('logsPager');
  if (pagerEl) pagerEl.style.display = realtime ? 'none' : '';
  const page = realtime ? 1 : state.pageState.logs;
  const pageSize = state.logsPageSize;
  const offset = realtime ? 0 : (page - 1) * pageSize;
  const q = (document.getElementById('logSearch')?.value || '').trim();
  const level = document.getElementById('logLevel')?.value || 'all';
  let url = '/logs?limit=' + pageSize + '&offset=' + offset + (date ? '&date=' + encodeURIComponent(String(date)) : '');
  if (q) url += '&q=' + encodeURIComponent(String(q));
  if (level && level !== 'all') url += '&level=' + encodeURIComponent(String(level));
  if (realtime) url += '&tail=1';
  const data = await api(url).catch(() => ({ lines: [], total: 0 }));
  const lines = Array.isArray(data.lines) ? data.lines : (Array.isArray(data) ? data : []);
  document.getElementById('logTail')!.textContent = lines.join('\n');
  pager('logsPager', ((data.total as number) ?? lines.length), realtime ? 1 : page, (p: number) => { state.pageState.logs = p; if (!logsRealtimeOn()) ctx.loadLogs(); }, pageSize as number);
}

export function initLogsHandlers(ctx: AppContext) {
  document.getElementById('logRetentionSaveBtn')!.addEventListener('click', async () => {
    const n = Number(document.getElementById('logRetentionDays')!.value);
    if (!Number.isFinite(n) || n < 1) { showToast('日志保留期必须为不小于 1 的数字（天）', 'error'); return; }
    await api('/settings/logs', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ retentionDays: n }) }).catch(() => {});
    showToast('日志保留期已保存', 'ok');
  });
  const levelSel = document.getElementById('logLevelSelect');
  levelSel?.addEventListener('change', async () => {
    const level = (levelSel as HTMLSelectElement).value;
    const r = await api('/settings/log-level', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ level }) }).catch(() => null);
    if (r && r.ok) showToast('写入日志等级已切换为：' + (LOG_LEVEL_ZH[String(r.level)] ?? String(r.level)) + (r.level === 'debug' ? '（开发模式，每个操作均记录）' : r.level === 'info' ? '（生产默认，仅记录重要日志）' : ''), 'ok');
    else showToast('保存失败，请稍后重试', 'error');
  });
  document.getElementById('logRefreshBtn')!.addEventListener('click', async () => {
    await api('/logs/refresh', { method: 'POST' }).catch(() => {});
    state.pageState.logs = 1;
    ctx.loadLogs();
  });
  const dateEl = document.getElementById('logDate')!;
  dateEl.addEventListener('change', () => { state.pageState.logs = 1; ctx.loadLogs(); });
  const searchEl = document.getElementById('logSearch') as HTMLInputElement | null;
  if (searchEl) {
    const savedSearch = localStorage.getItem('logSearch');
    if (savedSearch) searchEl.value = savedSearch;
    const applySearch = () => {
      try { localStorage.setItem('logSearch', searchEl.value); } catch (_) {}
      state.pageState.logs = 1;
      ctx.loadLogs();
    };
    searchEl.addEventListener('change', applySearch);
    searchEl.addEventListener('keydown', (e) => { if (e.key === 'Enter') applySearch(); });
  }
  const levelEl = document.getElementById('logLevel') as HTMLSelectElement | null;
  if (levelEl) {
    const savedLevel = localStorage.getItem('logLevel');
    if (savedLevel) levelEl.value = savedLevel;
    levelEl.addEventListener('change', () => { try { localStorage.setItem('logLevel', levelEl.value); } catch (_) {} state.pageState.logs = 1; ctx.loadLogs(); });
  }
  const realtimeEl = document.getElementById('logRealtime') as HTMLInputElement | null;
  realtimeEl?.addEventListener('change', () => {
    stopLogsRealtime();
    if (realtimeEl.checked) {
      state.pageState.logs = 1;
      ctx.loadLogs();
      logsRealtimeTimer = setInterval(() => { if (logsRealtimeOn()) ctx.loadLogs(); else stopLogsRealtime(); }, 3000);
    } else {
      ctx.loadLogs();
    }
  });
  const pageSizeEl = document.getElementById('logPageSize') as HTMLSelectElement | null;
  pageSizeEl?.addEventListener('change', () => {
    state.logsPageSize = Number(pageSizeEl.value) || 20;
    state.pageState.logs = 1;
    ctx.loadLogs();
  });
}
