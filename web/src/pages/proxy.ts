import { state } from '../state';
import { api } from '../api';
import { esc, epStatus } from '../utils';
import { showToast, pager } from '../ui';

export async function loadProxy(ctx: AppContext) {
  let p;
  try { p = await api('/proxy'); }
  catch (e) { document.getElementById('proxyStatus')!.textContent = '加载失败：' + (e instanceof Error ? (e as { message?: string })?.message : String(e)) + '（请重启 daemon）'; return; }
  document.getElementById('proxyToggle')!.checked = !!p.enabled;
  if (p.maxActive) document.getElementById('proxyMaxActive')!.value = String(p.maxActive);
  if (p.pickStrategy) document.getElementById('proxyPickStrategy')!.value = String(p.pickStrategy);
  if (p.maxProxyRetries !== undefined) document.getElementById('proxyMaxProxyRetries')!.value = String(p.maxProxyRetries);
  if (p.refreshIntervalMs) document.getElementById('proxyRefreshIntervalMin')!.value = String(Math.round(p.refreshIntervalMs / 60000));
  if (p.autoRefresh !== undefined) document.getElementById('proxyAutoRefresh')!.checked = !!p.autoRefresh;
  if (p.pingIntervalMs) document.getElementById('proxyPingIntervalMs')!.value = String(p.pingIntervalMs);
  if (p.thresholds) {
    document.getElementById('pingDegradedThreshold')!.value = p.thresholds.pingDegraded ?? 3;
    document.getElementById('pingUnhealthyThreshold')!.value = p.thresholds.pingUnhealthy ?? 6;
    document.getElementById('pingRemoveThreshold')!.value = p.thresholds.pingRemove ?? 9;
    document.getElementById('subscriptionFailRemoveThreshold')!.value = p.thresholds.subscriptionFailRemove ?? 5;
  }
  const endpoints = p.endpoints || [];
  const subs = p.subscriptions || [];
  // subscriptions table
  const subsBody = document.getElementById('subsBody')!;
  subsBody.innerHTML = '';
  const subPg = state.pageState.subs;
  const subStart = (subPg - 1) * state.PAGE_SIZE;
  subs.slice(subStart, subStart + state.PAGE_SIZE).forEach((u: Record<string, unknown>) => {
    const subId = u.id || u.url;
    const activeCount = endpoints.filter((e: Record<string, unknown>) => e.active && (e.upstreamSubscription === subId || e.upstreamSubscription === u.url)).length;
    const lastRefresh = u.lastRefreshAt ? new Date(u.lastRefreshAt as string).toLocaleString() : '-';
    const tr = document.createElement('tr');
    tr.innerHTML = `<td class="cell-url">${esc(u.url)}</td>
      <td>${esc(u.endpointCount ?? 0)}</td><td>${esc(activeCount)}</td><td>${esc(u.failCount ?? 0)}</td><td>${esc(lastRefresh)}</td><td>${esc(u.status || 'active')}</td>
      <td>
        <button class="sub-refresh" data-id="${esc(subId)}" data-url="${esc(u.url)}">刷新</button>
        <button class="sub-del" data-id="${esc(subId)}" data-url="${esc(u.url)}">删除</button>
      </td>`;
    subsBody.appendChild(tr);
  });
  pager('subsPager', subs.length, subPg, (pp: number) => { state.pageState.subs = pp; ctx.loadProxy(); });
  subsBody.querySelectorAll('.sub-refresh').forEach((b) => b.addEventListener('click', async () => {
    const key = b.dataset.id || b.dataset.url;
    const oldText = b.textContent;
    b.disabled = true;
    b.textContent = '刷新中…';
    try {
      const r = await api('/proxy/refresh-subscription', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: b.dataset.id, url: b.dataset.url }) });
      if (r.error) throw new Error(r.error);
      showToast('订阅已刷新', 'ok');
    } catch (e) {
      showToast('刷新失败：' + (e instanceof Error ? (e as { message?: string })?.message : String(e)), 'error');
    } finally {
      if (b.isConnected) { b.disabled = false; b.textContent = oldText; }
      await ctx.loadProxy();
    }
  }));
  subsBody.querySelectorAll('.sub-del').forEach((b) => b.addEventListener('click', async () => {
    const key = b.dataset.id || b.dataset.url;
    if (!confirm('删除订阅后代理将保留，仅置为无上游，确认？')) return;
    try {
      const r = await api('/proxy/remove-subscription', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: key, url: key }) });
      if (r.error) throw new Error(r.error);
      showToast('已删除订阅，受影响端点 ' + (r.affectedEndpoints ?? 0), 'ok');
      await ctx.loadProxy();
    } catch (e) { showToast('删除失败：' + (e instanceof Error ? (e as { message?: string })?.message : String(e)), 'error'); }
  }));

  const epRow = (e: Record<string, unknown>, showToggle: unknown) => {
    const tr = document.createElement('tr');
    tr.innerHTML = `<td>${esc(e.id)}</td><td>${esc(e.host)}</td><td>${esc(e.port)}</td><td>${esc(e.protocol)}${e.hasCredentials ? ' 🔐' : ''}</td><td>${esc(epStatus(e))} ${e.healthy ? '✓' : '✗'}</td><td>${esc((e.latency as number) >= 0 ? (e.latency as number) : '-')}</td><td>${esc(e.priority ?? 0)}</td><td>${esc(e.pingFailCount ?? 0)}</td><td class="cell-upstream">${esc(e.upstreamSubscription || '-')}</td>
      <td>
        ${showToggle ? `<button class="act-btn" data-id="${esc(e.id)}" data-active="${esc(e.active)}">${e.active ? '停用' : '激活'}</button>` : ''}
        <button class="del-btn" data-id="${esc(e.id)}">删除</button>
      </td>`;
    return tr;
  };

  // full pool (already sorted by backend)
  const fullBody = document.getElementById('fullBody')!;
  fullBody.innerHTML = '';
  const fullPg = state.pageState.full;
  const fullStart = (fullPg - 1) * state.PAGE_SIZE;
  endpoints.slice(fullStart, fullStart + state.PAGE_SIZE).forEach((e: Record<string, unknown>) => {
    const tr = epRow(e, true);
    fullBody.appendChild(tr);
  });
  pager('fullPager', endpoints.length, fullPg, (pp: number) => { state.pageState.full = pp; ctx.loadProxy(); });
  fullBody.querySelectorAll('.act-btn').forEach((b) => b.addEventListener('click', async () => {
    const active = b.dataset.active !== 'true';
    const r = await api('/proxy/set-active', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: b.dataset.id, active }) });
    if (r.error) { showToast(r.error, 'error'); return; }
    showToast(active ? '已激活' : '已停用', 'ok');
    ctx.loadProxy();
  }));
  fullBody.querySelectorAll('.del-btn').forEach((b) => b.addEventListener('click', async () => {
    await api('/proxy/delete-endpoint', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: b.dataset.id }) });
    showToast('已删除端点', 'ok');
    ctx.loadProxy();
  }));

  // candidate pool (active)
  const candBody = document.getElementById('candBody')!;
  candBody.innerHTML = '';
  const allCand = endpoints.filter((e: Record<string, unknown>) => e.active);
  const candPg = state.pageState.cand;
  const candStart = (candPg - 1) * state.PAGE_SIZE;
  allCand.slice(candStart, candStart + state.PAGE_SIZE).forEach((e: Record<string, unknown>) => {
    const tr = epRow(e, true);
    candBody.appendChild(tr);
  });
  pager('candPager', allCand.length, candPg, (pp: number) => { state.pageState.cand = pp; ctx.loadProxy(); });
  candBody.querySelectorAll('.act-btn').forEach((b) => b.addEventListener('click', async () => {
    const active = b.dataset.active !== 'true';
    const r = await api('/proxy/set-active', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: b.dataset.id, active }) });
    if (r.error) { showToast(r.error, 'error'); return; }
    showToast(active ? '已激活' : '已停用', 'ok');
    ctx.loadProxy();
  }));
  candBody.querySelectorAll('.del-btn').forEach((b) => b.addEventListener('click', async () => {
    await api('/proxy/delete-endpoint', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: b.dataset.id }) });
    showToast('已删除端点', 'ok');
    ctx.loadProxy();
  }));

  // proxyToggle / autoRefresh / refreshInterval are independent controls (not gated by edit mode)
  const configIds = ['proxyMaxActive','proxyMaxProxyRetries','proxyPingIntervalMs','pingDegradedThreshold','pingUnhealthyThreshold','pingRemoveThreshold','subscriptionFailRemoveThreshold'];
  configIds.forEach(id => { const el = document.getElementById(id); if (el) el.disabled = !state.proxyEditing; });
  const autoEl = document.getElementById('proxyAutoRefresh')!;
  const autoMin = document.getElementById('proxyRefreshIntervalMin')!;
  if (autoEl) autoEl.disabled = false;
  if (autoMin) autoMin.disabled = false;
  const toggleEl = document.getElementById('proxyToggle')!;
  if (toggleEl) toggleEl.disabled = false;
  const candCount = endpoints.filter((e: Record<string, unknown>) => e.active).length;
  let proxyStatusText = `全池 ${endpoints.length} · 备选(激活) ${candCount}` + (p.enabled ? ' · 已启用' : '') + ` · 订阅 ${subs.length}`;
  const rp = p.refreshProgress;
  if (rp?.active) proxyStatusText += ` · 刷新全部中 ${rp.completed ?? 0}/${rp.total ?? 0}`;
  document.getElementById('proxyStatus')!.textContent = proxyStatusText;
}
