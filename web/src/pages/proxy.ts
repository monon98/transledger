import { state } from '../state';
import { api } from '../api';
import { esc, epStatus } from '../utils';
import { showToast, pager } from '../ui';

function subStatusZh(status: unknown): string {
  const s = String(status || 'active');
  if (s === 'active') return '正常';
  if (s === 'failing') return '刷新异常';
  if (s === 'removed') return '已移除';
  return '状态未知';
}

export async function loadProxy(ctx: AppContext) {
  let p;
  try { p = await api('/proxy'); }
  catch (e) { document.getElementById('proxyStatus')!.textContent = '加载失败：' + (e instanceof Error ? (e as { message?: string })?.message : String(e)) + '（请确认后台服务已重启）'; return; }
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
      <td>${esc(u.endpointCount ?? 0)}</td><td>${esc(activeCount)}</td><td>${esc(u.failCount ?? 0)}</td><td>${esc(lastRefresh)}</td><td>${esc(subStatusZh(u.status))}</td>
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
    if (!confirm('删除订阅后，相关端点会保留并设为无上游，确认？')) return;
    try {
      const r = await api('/proxy/remove-subscription', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: key, url: key }) });
      if (r.error) throw new Error(r.error);
      showToast('订阅已删除，受影响端点 ' + (r.affectedEndpoints ?? 0) + ' 个', 'ok');
      await ctx.loadProxy();
    } catch (e) { showToast('删除失败：' + (e instanceof Error ? (e as { message?: string })?.message : String(e)), 'error'); }
  }));

  const epRow = (e: Record<string, unknown>, showToggle: unknown) => {
    const tr = document.createElement('tr');
    tr.innerHTML = `<td>${esc(e.id)}</td><td>${esc(e.host)}</td><td>${esc(e.port)}</td><td>${esc(String(e.protocol || '').toUpperCase())}${e.hasCredentials ? ' 🔐' : ''}</td><td>${esc(epStatus(e))} ${e.healthy ? '✓' : '✗'}</td><td>${esc((e.latency as number) >= 0 ? (e.latency as number) : '-')}</td><td>${esc(e.priority ?? 0)}</td><td>${esc(e.pingFailCount ?? 0)}</td><td class="cell-upstream">${esc(e.upstreamSubscription || '-')}</td>
      <td>
        ${showToggle ? `<button class="act-btn" data-id="${esc(e.id)}" data-active="${esc(e.active)}">${e.active ? '停用' : '启用'}</button>` : ''}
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
    showToast(active ? '端点已启用' : '端点已停用', 'ok');
    ctx.loadProxy();
  }));
  fullBody.querySelectorAll('.del-btn').forEach((b) => b.addEventListener('click', async () => {
    await api('/proxy/delete-endpoint', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: b.dataset.id }) });
    showToast('端点已删除', 'ok');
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
    showToast(active ? '端点已启用' : '端点已停用', 'ok');
    ctx.loadProxy();
  }));
  candBody.querySelectorAll('.del-btn').forEach((b) => b.addEventListener('click', async () => {
    await api('/proxy/delete-endpoint', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: b.dataset.id }) });
    showToast('端点已删除', 'ok');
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
  let proxyStatusText = `全池 ${endpoints.length} 个 · 备选（已启用） ${candCount} 个 · 订阅 ${subs.length} 个` + (p.enabled ? ' · 代理已启用' : ' · 代理已停用');
  const rp = p.refreshProgress;
  if (rp?.active) proxyStatusText += ` · 正在刷新全部订阅 ${rp.completed ?? 0}/${rp.total ?? 0}`;
  document.getElementById('proxyStatus')!.textContent = proxyStatusText;
}

export function initProxyHandlers(ctx: AppContext) {
  document.getElementById('proxyImportUrlBtn')!.addEventListener('click', async () => {
    const url = (document.getElementById('proxyUrl') as HTMLInputElement).value.trim();
    const status = document.getElementById('proxyStatus')!;
    if (!url) { status.textContent = '请输入订阅地址'; showToast('请输入订阅地址', 'error'); return; }
    status.textContent = '导入中…';
    try {
      const r = await api('/proxy/import-url', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ url }) });
      if (r.error) throw new Error(r.error);
      status.textContent = `已导入 ${r.imported} 个端点，当前共 ${r.total} 个端点`;
      showToast(`已导入 ${r.imported} 个端点`, 'ok');
      await ctx.loadProxy();
    } catch (e) {
      status.textContent = '导入失败：' + (e instanceof Error ? (e as { message?: string })?.message : String(e));
      showToast('导入失败：' + (e instanceof Error ? (e as { message?: string })?.message : String(e)), 'error');
      try { await ctx.loadProxy(); } catch { /* 忽略刷新失败 */ }
    }
  });
  let proxyRefreshRunning = false;
  document.getElementById('proxyRefreshBtn')!.addEventListener('click', async () => {
    if (proxyRefreshRunning) return;
    const btn = document.getElementById('proxyRefreshBtn') as HTMLButtonElement | null;
    const status = document.getElementById('proxyStatus')!;
    proxyRefreshRunning = true;
    if (btn) { btn.disabled = true; btn.textContent = '刷新中…'; }
    status.textContent = '刷新中…';
    let pollTimer: ReturnType<typeof setInterval> | null = null;
    const pollProgress = async () => {
      try {
        const p = await api('/proxy');
        const rp = p?.refreshProgress;
        if (rp?.active) {
          status.textContent = `正在刷新全部订阅（${rp.completed ?? 0}/${rp.total ?? 0}）${rp.currentUrl ? '：' + String(rp.currentUrl) : ''}`;
          if (btn) btn.textContent = `刷新中 ${rp.completed ?? 0}/${rp.total ?? 0}`;
        }
      } catch { /* 进度轮询失败不打断正在进行的刷新 */ }
    };
    pollTimer = setInterval(() => { void pollProgress(); }, 700);
    try {
      await pollProgress();
      const r = await api('/proxy/refresh', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({}) });
      if (r.error) throw new Error(r.error);
      const failures = Array.isArray(r.failures) ? r.failures : [];
      const removed = Array.isArray(r.removedSubscriptions) ? r.removedSubscriptions : [];
      let summary = `刷新完成：已导入 ${r.imported} 个端点，当前共 ${r.total} 个端点`;
      if (failures.length) summary += `；${failures.length} 个订阅刷新失败`;
      if (removed.length) summary += `；已自动移除 ${removed.length} 个订阅`;
      await ctx.loadProxy();
      status.textContent = summary;
      if (failures.length) {
        const detail = failures.slice(0, 3).map((f: { url?: unknown; error?: unknown; removed?: unknown }) => `${String(f.url ?? '')}${f.removed ? '（已移除）' : ''}：${String(f.error ?? '')}`).join('；');
        showToast(`刷新完成，但有 ${failures.length} 个订阅失败：${detail}`, 'error');
      } else {
        showToast(`刷新完成：已导入 ${r.imported} 个端点${removed.length ? `，自动移除 ${removed.length} 个订阅` : ''}`, 'ok');
      }
    } catch (e) {
      const msg = '刷新失败：' + (e instanceof Error ? (e as { message?: string })?.message : String(e));
      await ctx.loadProxy();
      status.textContent = msg;
      showToast(msg, 'error');
    } finally {
      if (pollTimer) clearInterval(pollTimer);
      proxyRefreshRunning = false;
      if (btn) { btn.disabled = false; btn.textContent = '刷新全部订阅'; }
    }
  });
  document.getElementById('proxyAutoRefreshSaveBtn')!.addEventListener('click', async () => {
    const refreshIntervalMs = Math.max(60000, (Number(document.getElementById('proxyRefreshIntervalMin')!.value) || 1440) * 60 * 1000);
    const autoRefresh = !!document.getElementById('proxyAutoRefresh')?.checked;
    try {
      const r = await api('/proxy/settings', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ refreshIntervalMs, autoRefresh }) });
      if (r.error) throw new Error(r.error);
      showToast('自动刷新设置已保存，下次开始翻译时生效', 'ok');
    } catch (e) { showToast('保存失败：' + (e instanceof Error ? (e as { message?: string })?.message : String(e)), 'error'); }
  });
  document.getElementById('proxyToggle')!.addEventListener('change', async (e) => {
    const status = document.getElementById('proxyStatus')!;
    try {
      const r = await api('/proxy/enabled', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ enabled: e.target!.checked }) });
      status.textContent = r.enabled ? '代理已启用' : '代理已停用';
      showToast(r.enabled ? '代理已启用' : '代理已停用', 'ok');
    } catch (err) {
      status.textContent = '切换失败：' + (err instanceof Error ? (err as { message?: string })?.message : String(err)) + '（请确认后台服务已重启并加载最新版本）';
      showToast('切换失败：' + (err instanceof Error ? (err as { message?: string })?.message : String(err)), 'error');
      e.target!.checked = !e.target!.checked;
    }
    ctx.loadProxy();
  });
  document.getElementById('proxyMaxActive')!.addEventListener('change', async (e) => {
    const v = Number(e.target!.value);
    if (!Number.isFinite(v) || v < 1) { showToast('备选池大小不能小于 1', 'error'); ctx.loadProxy(); return; }
    try {
      const r = await api('/proxy/max-active', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ maxActive: v }) });
      if (r.error) throw new Error(r.error);
      showToast(`备选池大小已保存（${r.maxActive}），下次开始翻译时生效`, 'ok');
    } catch (err) {
      showToast('设置失败：' + (err instanceof Error ? (err as { message?: string })?.message : String(err)), 'error');
      ctx.loadProxy();
    }
  });
  document.getElementById('proxyImportBtn')!.addEventListener('click', async () => {
    const yaml = (document.getElementById('proxyYaml') as HTMLTextAreaElement).value;
    const status = document.getElementById('proxyStatus')!;
    if (!yaml.trim()) { status.textContent = '请先粘贴订阅内容'; showToast('请先粘贴订阅内容', 'error'); return; }
    status.textContent = '导入中…';
    try {
      const r = await api('/proxy/import', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ yaml }) });
      status.textContent = `已导入 ${r.imported} 个端点，当前共 ${r.total} 个端点`;
      showToast(`已导入 ${r.imported} 个端点`, 'ok');
      await ctx.loadProxy();
    } catch (e) {
      status.textContent = '导入失败：' + (e instanceof Error ? (e as { message?: string })?.message : String(e)) + '（请确认后台服务已重启并加载最新版本）';
      alert('导入失败：' + (e instanceof Error ? (e as { message?: string })?.message : String(e)));
    }
  });
  document.getElementById('proxyHealthBtn')!.addEventListener('click', async () => {
    try {
      const r = await api('/proxy/health', { method: 'POST' });
      const healthy = (r.endpoints || []).filter((e: Record<string, unknown>) => e.healthy).length;
      showToast(`健康检查完成：${healthy}/${(r.endpoints||[]).length} 可用`, 'ok');
      ctx.loadProxy();
    } catch (e) {
      showToast('健康检查失败：' + (e instanceof Error ? (e as { message?: string })?.message : String(e)), 'error');
    }
  });
  document.getElementById('proxyEditBtn')!.addEventListener('click', () => {
    state.proxyEditing = !state.proxyEditing;
    const btn = document.getElementById('proxyEditBtn')!;
    if (btn) btn.textContent = state.proxyEditing ? '取消编辑' : '编辑';
    ctx.loadProxy();
  });
  document.getElementById('proxySaveSettingsBtn')!.addEventListener('click', async () => {
    const refreshIntervalMs = Math.max(60000, (Number(document.getElementById('proxyRefreshIntervalMin')!.value) || 60) * 60 * 1000);
    const pingIntervalMs = Number(document.getElementById('proxyPingIntervalMs')!.value);
    const maxProxyRetries = Number(document.getElementById('proxyMaxProxyRetries')!.value);
    const thresholds = {
      pingDegraded: Number(document.getElementById('pingDegradedThreshold')!.value),
      pingUnhealthy: Number(document.getElementById('pingUnhealthyThreshold')!.value),
      pingRemove: Number(document.getElementById('pingRemoveThreshold')!.value),
      subscriptionFailRemove: Number(document.getElementById('subscriptionFailRemoveThreshold')!.value),
    };
    const maxActive = Number(document.getElementById('proxyMaxActive')!.value);
    const pickStrategy = (document.getElementById('proxyPickStrategy') as HTMLSelectElement | null)?.value ?? 'latency_rr';
    const nums = [pingIntervalMs, maxProxyRetries, maxActive, thresholds.pingDegraded, thresholds.pingUnhealthy, thresholds.pingRemove, thresholds.subscriptionFailRemove];
    if (nums.some((v) => !Number.isFinite(v))) { showToast('代理参数必须为数字', 'error'); return; }
    try {
      const r = await api('/proxy/settings', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ refreshIntervalMs, pingIntervalMs, maxProxyRetries, thresholds, maxActive, pickStrategy }) });
      if (r.error) throw new Error(r.error);
      showToast('设置已保存，下次开始翻译时生效', 'ok');
    } catch (e) { showToast('保存失败：' + (e instanceof Error ? (e as { message?: string })?.message : String(e)), 'error'); }
    state.proxyEditing = false;
    const eb = document.getElementById('proxyEditBtn')!;
    if (eb) eb.textContent = '编辑';
    await ctx.loadProxy();
  });
}
