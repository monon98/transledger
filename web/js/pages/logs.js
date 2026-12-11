import { state, pageSizeFor } from '../state.js';
import { api, downloadWithAuth } from '../api.js';
import { esc, formatBytes, todayStr, statusZh, importStageZh, failureTypeZh, isNoTranslateStatus, reviewStatusOf, reviewStatusZh, statusBadge } from '../../utils.js';
import { showToast, pager } from '../ui.js';

function logsRealtimeOn() {
  const el = document.getElementById('logRealtime');
  return !!(el && el.checked);
}

export async function loadLogs(ctx) {
  const dateInput = document.getElementById('logDate');
  if (dateInput && !dateInput.value) dateInput.value = todayStr();
  const date = dateInput?.value || '';
  const realtime = logsRealtimeOn();
  const page = realtime ? 1 : state.pageState.logs;
  const pageSize = state.logsPageSize;
  const offset = realtime ? 0 : (page - 1) * pageSize;
  const q = (document.getElementById('logSearch')?.value || '').trim();
  const level = document.getElementById('logLevel')?.value || 'all';
  let url = '/logs?limit=' + pageSize + '&offset=' + offset + (date ? '&date=' + encodeURIComponent(date) : '');
  if (q) url += '&q=' + encodeURIComponent(q);
  if (level && level !== 'all') url += '&level=' + encodeURIComponent(level);
  if (realtime) url += '&tail=1';
  const data = await api(url).catch(() => ({ lines: [], total: 0 }));
  const lines = Array.isArray(data.lines) ? data.lines : (Array.isArray(data) ? data : []);
  document.getElementById('logTail').textContent = lines.join('\n');
  pager('logsPager', (data.total ?? lines.length), realtime ? 1 : page, (p) => { state.pageState.logs = p; if (!logsRealtimeOn()) ctx.loadLogs(); }, pageSize);
}

