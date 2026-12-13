import { state } from '../state';
import { api } from '../api';
import { todayStr } from '../utils';
import { pager } from '../ui';

function logsRealtimeOn() {
  const el = document.getElementById('logRealtime')!;
  return !!(el && el.checked);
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
