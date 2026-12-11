import { state, pageSizeFor } from '../state.js';
import { api, downloadWithAuth } from '../api.js';
import { esc, formatBytes, todayStr, statusZh, importStageZh, failureTypeZh, isNoTranslateStatus, reviewStatusOf, reviewStatusZh, statusBadge } from '../../utils.js';
import { showToast, pager } from '../ui.js';

export async function loadAudit(ctx) {
  const a = await api('/audit').catch(() => []);
  document.getElementById('auditLog').textContent = (Array.isArray(a) ? a : []).map(x => `[${new Date(x.ts).toLocaleString()}] ${x.actor} ${x.action} ${x.target || ''}`).join('\n');
}

