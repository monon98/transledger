import { state, pageSizeFor } from '../state.js';
import { api, downloadWithAuth } from '../api.js';
import { esc, formatBytes, todayStr, statusZh, importStageZh, failureTypeZh, isNoTranslateStatus, reviewStatusOf, reviewStatusZh, statusBadge } from '../../utils.js';
import { showToast, pager } from '../ui.js';

export async function loadArtifacts(ctx) {
  try {
    const r = await api('/settings/artifacts');
    const el = document.getElementById('artifactRetentionDays');
    if (el && r && r.retentionDays != null) el.value = r.retentionDays;
  } catch {}
  try {
    const r2 = await api('/settings/logs');
    const el2 = document.getElementById('logRetentionDays');
    if (el2 && r2 && r2.retentionDays != null) el2.value = r2.retentionDays;
  } catch {}
  const page = state.pageState.artifacts;
  const pageSize = state.PAGE_SIZE;
  const offset = (page - 1) * pageSize;
  const data = await api('/artifacts?limit=' + pageSize + '&offset=' + offset).catch(() => ({ items: [], total: 0 }));
  const items = Array.isArray(data.items) ? data.items : [];
  const tbody = document.getElementById('artifactsBody');
  if (!tbody) return;
  tbody.innerHTML = '';
  items.forEach(a => {
    const tr = document.createElement('tr');
    const sizeText = formatBytes(a.sizeBytes);
    const downloadHref = a.downloadUrl || ('/artifacts/' + encodeURIComponent(a.id) + '/download');
    tr.innerHTML = `<td>${esc(a.id)}</td><td>${esc(a.taskId || '-')}</td><td>${esc(a.fileName)}</td><td>${esc(sizeText)}</td><td>${a.createdAt ? new Date(a.createdAt).toLocaleString() : '-'}</td><td>${a.expiresAt ? new Date(a.expiresAt).toLocaleString() : '-'}</td>
      <td>
        <button data-action="download-artifact" data-url="${esc(downloadHref)}" data-file="${esc(a.fileName || 'artifact')}">下载</button>
        <button data-action="delete-artifact" data-id="${esc(a.id)}">删除</button>
      </td>`;
    tbody.appendChild(tr);
  });
  pager('artifactsPager', (data.total ?? items.length), page, (pp) => { state.pageState.artifacts = pp; ctx.loadArtifacts(); });
  tbody.querySelectorAll('button[data-action=download-artifact]').forEach(btn => {
    btn.addEventListener('click', async () => {
      try { await downloadWithAuth(btn.dataset.url, btn.dataset.file || 'artifact'); } catch (e) { showToast('下载失败：' + (e && e.message ? e.message : e), 'error'); }
    });
  });
  tbody.querySelectorAll('button[data-action=delete-artifact]').forEach(btn => {
    btn.addEventListener('click', async () => {
      if (!confirm('确认删除该产物？')) return;
      await api('/artifacts/' + encodeURIComponent(btn.dataset.id), { method: 'DELETE' }).catch(() => {});
      showToast('已删除', 'ok');
      ctx.loadArtifacts();
    });
  });
}

