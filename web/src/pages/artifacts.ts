import { state } from '../state';
import { api, downloadWithAuth } from '../api';
import { esc, formatBytes } from '../utils';
import { showToast, pager } from '../ui';

export async function loadArtifacts(ctx: AppContext) {
  try {
    const r = await api('/settings/artifacts');
    const el = document.getElementById('artifactRetentionDays')!;
    if (el && r && r.retentionDays != null) el.value = r.retentionDays;
  } catch {}
  try {
    const r2 = await api('/settings/logs');
    const el2 = document.getElementById('logRetentionDays')!;
    if (el2 && r2 && r2.retentionDays != null) el2.value = r2.retentionDays;
  } catch {}
  try {
    const rl = await api('/settings/log-level');
    const els = document.getElementById('logLevelSelect') as HTMLSelectElement | null;
    if (els && rl && rl.level) els.value = String(rl.level);
  } catch {}
  const page = state.pageState.artifacts;
  const pageSize = state.PAGE_SIZE;
  const offset = (page - 1) * pageSize;
  const data = await api('/artifacts?limit=' + pageSize + '&offset=' + offset).catch(() => ({ items: [], total: 0 }));
  const items = Array.isArray(data.items) ? data.items : [];
  const tbody = document.getElementById('artifactsBody')!;
  if (!tbody) return;
  tbody.innerHTML = '';
  items.forEach((a: Record<string, unknown>) => {
    const tr = document.createElement('tr');
    const sizeText = formatBytes(a.sizeBytes as number);
    const downloadHref = (a.downloadUrl as string) || ('/artifacts/' + encodeURIComponent(String(a.id as string)) + '/download');
    tr.innerHTML = `<td>${esc(a.id)}</td><td>${esc(a.taskId || '-')}</td><td>${esc(a.fileName)}</td><td>${esc(sizeText)}</td><td>${a.createdAt ? new Date(a.createdAt as string).toLocaleString() : '-'}</td><td>${a.expiresAt ? new Date(a.expiresAt as string).toLocaleString() : '-'}</td>
      <td>
        <button data-action="download-artifact" data-url="${esc(downloadHref)}" data-file="${esc(a.fileName || 'artifact')}">下载</button>
        <button data-action="delete-artifact" data-id="${esc(a.id)}">删除</button>
      </td>`;
    tbody.appendChild(tr);
  });
  pager('artifactsPager', ((data.total as number) ?? items.length), page, (pp: number) => { state.pageState.artifacts = pp; ctx.loadArtifacts(); });
  tbody.querySelectorAll('button[data-action=download-artifact]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      try { await downloadWithAuth(btn.dataset.url as string, btn.dataset.file || 'artifact'); } catch (e) { showToast('下载失败：' + (e && (e as { message?: string })?.message ? (e as { message?: string })?.message : e), 'error'); }
    });
  });
  tbody.querySelectorAll('button[data-action=delete-artifact]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      if (!confirm('确认删除该产物？删除后无法恢复。')) return;
      await api('/artifacts/' + encodeURIComponent(String(btn.dataset.id as string)), { method: 'DELETE' }).catch(() => {});
      showToast('产物已删除', 'ok');
      ctx.loadArtifacts();
    });
  });
}
