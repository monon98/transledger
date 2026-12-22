import { state } from '../state';
import { api } from '../api';
import { esc } from '../utils';
import { showToast, pager } from '../ui';
import {
  errorMessage,
  filterProxyEndpoints,
  paginateProxyItems,
  proxyEndpointState,
  proxyLatencyText,
  proxyProtocolText,
  proxySubscriptionStatus,
  proxyTimeText,
  validateProxyManualEndpoint,
  validateProxySettingsDraft,
  type ProxySettingsDraft,
} from '../format/proxy-format';

let allEndpoints: Record<string, unknown>[] = [];
let latestProxy: Record<string, unknown> = {};
let latestSettings: Record<string, unknown> = {};
let loadSeq = 0;
let proxyRefreshRunning = false;
let remoteRefreshActive = false;
let healthRunning = false;
let settingsSaving = false;
let toggleSaving = false;
let urlImportRunning = false;
let yamlImportRunning = false;
let manualAddRunning = false;
let subActionRunning = false;

function byId<T extends HTMLElement = HTMLElement>(id: string): T {
  return document.getElementById(id) as T;
}

function asList(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? value.filter((item): item is Record<string, unknown> => !!item && typeof item === 'object') : [];
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function setInputValue(id: string, value: unknown): void {
  const el = byId<HTMLInputElement>(id);
  if (value !== undefined && value !== null) el.value = String(value);
}

function clearSettingsErrors(): void {
  const box = byId('proxySettingsError');
  box.textContent = '';
  box.hidden = true;
}

function showSettingsErrors(errors: string[]): void {
  const box = byId('proxySettingsError');
  box.innerHTML = errors.length ? `<ul>${errors.map((error) => `<li>${esc(error)}</li>`).join('')}</ul>` : '';
  box.hidden = errors.length === 0;
}

function setManualError(message: string): void {
  const box = byId('proxyManualError');
  box.textContent = message;
  box.hidden = !message;
}

function applySettingsValues(settings: Record<string, unknown>, proxy: Record<string, unknown>): void {
  setInputValue('proxyMaxActive', settings.maxActive ?? proxy.maxActive ?? 10);
  setInputValue('proxyMaxProxyRetries', settings.maxProxyRetries ?? proxy.maxProxyRetries ?? 3);
  setInputValue('proxyPingIntervalMs', settings.pingIntervalMs ?? proxy.pingIntervalMs ?? 600000);
  const pick = byId<HTMLSelectElement>('proxyPickStrategy');
  pick.value = String(settings.pickStrategy ?? proxy.pickStrategy ?? 'latency_rr');
  if (!pick.value) pick.value = 'latency_rr';

  const refreshMs = Number(settings.refreshIntervalMs ?? proxy.refreshIntervalMs);
  setInputValue('proxyRefreshIntervalMin', Number.isFinite(refreshMs) && refreshMs > 0 ? Math.round(refreshMs / 60000) : 1440);
  byId<HTMLInputElement>('proxyAutoRefresh').checked = !!(settings.autoRefresh ?? proxy.autoRefresh);

  const thresholds = asRecord(settings.thresholds ?? proxy.thresholds);
  setInputValue('pingDegradedThreshold', thresholds.pingDegraded ?? 3);
  setInputValue('pingUnhealthyThreshold', thresholds.pingUnhealthy ?? 6);
  setInputValue('pingRemoveThreshold', thresholds.pingRemove ?? 9);
  setInputValue('subscriptionFailRemoveThreshold', thresholds.subscriptionFailRemove ?? 5);
}

function syncEditControls(): void {
  const editing = state.proxyEditing;
  document.querySelectorAll<HTMLInputElement | HTMLSelectElement>('.proxy-setting').forEach((el) => {
    el.disabled = !editing || settingsSaving;
  });
  const editBtn = byId<HTMLButtonElement>('proxyEditBtn');
  editBtn.disabled = settingsSaving;
  editBtn.textContent = editing ? '取消编辑' : '编辑设置';
  const saveBtn = byId<HTMLButtonElement>('proxySaveSettingsBtn');
  saveBtn.hidden = !editing;
  saveBtn.disabled = settingsSaving;
  saveBtn.textContent = settingsSaving ? '保存中…' : '保存设置';
  byId<HTMLButtonElement>('proxyToggle').disabled = toggleSaving;
}

function settingsPendingText(): void {
  const hint = byId('proxyApplyHint');
  const pending = !!latestSettings.pending;
  hint.hidden = !pending;
  hint.textContent = pending ? '已保存的待应用设置将在下次开始翻译时统一生效；当前运行中的代理池保持不变。' : '';
}

function readSettingsDraft(): ProxySettingsDraft {
  const value = (id: string) => byId<HTMLInputElement>(id).value;
  return {
    refreshIntervalMin: value('proxyRefreshIntervalMin'),
    autoRefresh: byId<HTMLInputElement>('proxyAutoRefresh').checked,
    pingIntervalMs: value('proxyPingIntervalMs'),
    maxProxyRetries: value('proxyMaxProxyRetries'),
    maxActive: value('proxyMaxActive'),
    pickStrategy: byId<HTMLSelectElement>('proxyPickStrategy').value,
    thresholds: {
      pingDegraded: value('pingDegradedThreshold'),
      pingUnhealthy: value('pingUnhealthyThreshold'),
      pingRemove: value('pingRemoveThreshold'),
      subscriptionFailRemove: value('subscriptionFailRemoveThreshold'),
    },
  };
}

function renderSummary(proxy: Record<string, unknown>, subs: Record<string, unknown>[]): void {
  const activeCount = allEndpoints.filter((e) => !!e.active).length;
  const dormantCount = allEndpoints.filter((e) => proxyEndpointState(e).state === 'dormant').length;
  let text = `全池 ${allEndpoints.length} 个端点 · 备选（已启用） ${activeCount} 个 · 订阅 ${subs.length} 个`;
  if (dormantCount > 0) text += ` · 休眠探测 ${dormantCount} 个`;
  text += proxy.enabled ? ' · 代理已启用' : ' · 代理已停用';
  const progress = asRecord(proxy.refreshProgress);
  if (progress.active) text += ` · 正在刷新全部订阅 ${Number(progress.completed) || 0}/${Number(progress.total) || 0}`;
  byId('proxyStatus').textContent = text;
  remoteRefreshActive = !!progress.active;
  const refreshBtn = byId<HTMLButtonElement>('proxyRefreshBtn');
  refreshBtn.disabled = proxyRefreshRunning || remoteRefreshActive;
  if (!proxyRefreshRunning && remoteRefreshActive) {
    refreshBtn.textContent = `刷新中 ${Number(progress.completed) || 0}/${Number(progress.total) || 0}`;
  }
  const healthBtn = byId<HTMLButtonElement>('proxyHealthBtn');
  healthBtn.disabled = healthRunning || proxyRefreshRunning || remoteRefreshActive;
}

function subscriptionActionDisabled(): boolean {
  return proxyRefreshRunning || remoteRefreshActive || subActionRunning;
}

function renderSubscriptions(ctx: AppContext, subs: Record<string, unknown>[]): void {
  const body = byId('subsBody');
  const page = paginateProxyItems(subs, state.pageState.subs ?? 1, state.PAGE_SIZE);
  state.pageState.subs = page.page;
  body.innerHTML = '';
  if (page.items.length === 0) {
    body.innerHTML = '<tr class="proxy-table-empty"><td colspan="7">暂无订阅链接</td></tr>';
  } else {
    for (const sub of page.items) {
      const id = String(sub.id ?? sub.url ?? '');
      const url = String(sub.url ?? '');
      const activeCount = allEndpoints.filter((e) => !!e.active && (e.upstreamSubscription === id || e.upstreamSubscription === url)).length;
      const tr = document.createElement('tr');
      tr.innerHTML = `<td class="cell-url">${esc(url)}</td>
        <td>${esc(sub.endpointCount ?? 0)}</td><td>${esc(activeCount)}</td><td>${esc(sub.failCount ?? 0)}</td><td>${esc(proxyTimeText(sub.lastRefreshAt))}</td><td>${esc(proxySubscriptionStatus(sub.status))}</td>
        <td>
          <button type="button" class="sub-refresh" data-id="${esc(id)}" data-url="${esc(url)}"${subscriptionActionDisabled() ? ' disabled' : ''}>刷新</button>
          <button type="button" class="sub-del btn-danger" data-id="${esc(id)}" data-url="${esc(url)}"${subscriptionActionDisabled() ? ' disabled' : ''}>删除</button>
        </td>`;
      body.appendChild(tr);
    }
  }
  pager('subsPager', page.total, page.page, (next: number) => {
    state.pageState.subs = next;
    void ctx.loadProxy();
  });

  body.querySelectorAll<HTMLButtonElement>('.sub-refresh').forEach((button) => {
    button.addEventListener('click', async () => {
      if (subscriptionActionDisabled()) return;
      subActionRunning = true;
      const oldText = button.textContent;
      button.disabled = true;
      button.textContent = '刷新中…';
      const refreshBtn = byId<HTMLButtonElement>('proxyRefreshBtn');
      refreshBtn.disabled = true;
      try {
        const result = await api('/proxy/refresh-subscription', {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ url: button.dataset.url ?? '' }),
        });
        if (result?.error) throw new Error(String(result.error));
        showToast('订阅已刷新', 'ok');
      } catch (e) {
        showToast('订阅刷新失败：' + errorMessage(e), 'error');
      } finally {
        subActionRunning = false;
        if (button.isConnected) { button.disabled = false; button.textContent = oldText; }
        await ctx.loadProxy();
      }
    });
  });

  body.querySelectorAll<HTMLButtonElement>('.sub-del').forEach((button) => {
    button.addEventListener('click', async () => {
      if (subscriptionActionDisabled()) return;
      const url = button.dataset.url ?? '';
      if (!confirm(`删除订阅后，相关端点会保留并设为无上游，确认删除订阅「${url}」？`)) return;
      subActionRunning = true;
      const oldText = button.textContent;
      button.disabled = true;
      button.textContent = '删除中…';
      byId<HTMLButtonElement>('proxyRefreshBtn').disabled = true;
      try {
        const result = await api('/proxy/remove-subscription', {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ url }),
        });
        if (result?.error) throw new Error(String(result.error));
        showToast(`订阅已删除，受影响端点 ${Number(result.affectedEndpoints) || 0} 个`, 'ok');
      } catch (e) {
        showToast('订阅删除失败：' + errorMessage(e), 'error');
      } finally {
        subActionRunning = false;
        if (button.isConnected) { button.disabled = false; button.textContent = oldText; }
        await ctx.loadProxy();
      }
    });
  });
}

function endpointRow(endpoint: Record<string, unknown>, showToggle: boolean): HTMLTableRowElement {
  const tr = document.createElement('tr');
  const info = proxyEndpointState(endpoint);
  const action = showToggle
    ? `<button type="button" class="ep-act-btn" data-id="${esc(endpoint.id)}" data-active="${endpoint.active ? 'true' : 'false'}">${endpoint.active ? '停用' : '启用'}</button>`
    : '';
  tr.innerHTML = `<td>${esc(endpoint.id)}</td><td>${esc(endpoint.host)}</td><td>${esc(endpoint.port)}</td>
    <td><span class="proxy-proto">${esc(proxyProtocolText(endpoint))}</span></td>
    <td><span class="proxy-state proxy-state-${info.state}">${esc(info.label)}</span></td>
    <td>${esc(proxyLatencyText(endpoint.latency))}</td><td>${esc(endpoint.priority ?? 0)}</td><td>${esc(endpoint.pingFailCount ?? 0)}</td>
    <td class="cell-upstream">${esc(endpoint.upstreamSubscription ?? '-')}</td>
    <td>${action}<button type="button" class="ep-del-btn btn-danger" data-id="${esc(endpoint.id)}">删除</button></td>`;
  return tr;
}

function bindEndpointActions(body: HTMLElement, ctx: AppContext): void {
  body.querySelectorAll<HTMLButtonElement>('.ep-act-btn').forEach((button) => {
    button.addEventListener('click', async () => {
      const id = button.dataset.id ?? '';
      const active = button.dataset.active !== 'true';
      if (!id) return;
      const oldText = button.textContent;
      button.disabled = true;
      button.textContent = '处理中…';
      try {
        const result = await api('/proxy/set-active', {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id, active }),
        });
        if (result?.error) throw new Error(String(result.error));
        showToast(active ? '端点已启用' : '端点已停用', 'ok');
      } catch (e) {
        showToast((active ? '启用' : '停用') + '端点失败：' + errorMessage(e), 'error');
      } finally {
        if (button.isConnected) { button.disabled = false; button.textContent = oldText; }
        await ctx.loadProxy();
      }
    });
  });

  body.querySelectorAll<HTMLButtonElement>('.ep-del-btn').forEach((button) => {
    button.addEventListener('click', async () => {
      const id = button.dataset.id ?? '';
      if (!id || !confirm(`确定删除端点「${id}」？删除后需重新导入订阅或文件才能恢复。`)) return;
      const oldText = button.textContent;
      button.disabled = true;
      button.textContent = '删除中…';
      try {
        const result = await api('/proxy/delete-endpoint', {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id }),
        });
        if (result?.error) throw new Error(String(result.error));
        showToast('端点已删除', 'ok');
      } catch (e) {
        showToast('端点删除失败：' + errorMessage(e), 'error');
      } finally {
        if (button.isConnected) { button.disabled = false; button.textContent = oldText; }
        await ctx.loadProxy();
      }
    });
  });
}

function renderEndpointTable(
  ctx: AppContext,
  tbodyId: string,
  pagerId: string,
  pageKey: string,
  endpoints: Record<string, unknown>[],
  showToggle: boolean,
  emptyText: string,
): void {
  const body = byId(tbodyId);
  const page = paginateProxyItems(endpoints, state.pageState[pageKey] ?? 1, state.PAGE_SIZE);
  state.pageState[pageKey] = page.page;
  body.innerHTML = '';
  if (page.items.length === 0) {
    const tr = document.createElement('tr');
    tr.className = 'proxy-table-empty';
    const td = document.createElement('td');
    td.colSpan = 10;
    td.textContent = emptyText;
    tr.appendChild(td);
    body.appendChild(tr);
  } else {
    for (const endpoint of page.items) body.appendChild(endpointRow(endpoint, showToggle));
    bindEndpointActions(body, ctx);
  }
  pager(pagerId, page.total, page.page, (next: number) => {
    state.pageState[pageKey] = next;
    if (pageKey === 'full') renderFullTable(ctx);
    else renderPoolTables(ctx);
  });
}

function renderPoolTables(ctx: AppContext): void {
  const activeEndpoints = allEndpoints.filter((e) => !!e.active);
  renderEndpointTable(ctx, 'candBody', 'candPager', 'cand', activeEndpoints, true, '暂无已启用的代理端点');
  renderFullTable(ctx);
}

function renderFullTable(ctx: AppContext): void {
  const search = byId<HTMLInputElement>('proxyFullSearch').value;
  const status = byId<HTMLSelectElement>('proxyFullStatus').value;
  const filtered = filterProxyEndpoints(allEndpoints, search, status);
  const filtering = search.trim() !== '' || status !== 'all';
  byId('proxyFullFilterCount').textContent = filtering
    ? `筛选结果 ${filtered.length} / ${allEndpoints.length} 个端点`
    : `共 ${allEndpoints.length} 个端点`;
  renderEndpointTable(ctx, 'fullBody', 'fullPager', 'full', filtered, true, filtering ? '没有符合筛选条件的端点' : '代理池暂无端点');
}

export async function loadProxy(ctx: AppContext): Promise<void> {
  const seq = ++loadSeq;
  try {
    const [proxy, settings] = await Promise.all([
      api('/proxy') as Promise<Record<string, unknown>>,
      api('/proxy/settings') as Promise<Record<string, unknown>>,
    ]);
    if (seq !== loadSeq) return;
    latestProxy = proxy ?? {};
    latestSettings = settings ?? {};
    allEndpoints = asList(latestProxy.endpoints);
    const subs = asList(latestProxy.subscriptions);
    renderSummary(latestProxy, subs);
    settingsPendingText();
    if (!state.proxyEditing) applySettingsValues(latestSettings, latestProxy);
    byId<HTMLInputElement>('proxyToggle').checked = !!latestProxy.enabled;
    syncEditControls();
    renderSubscriptions(ctx, subs);
    renderPoolTables(ctx);
  } catch (e) {
    if (seq !== loadSeq) return;
    const msg = '代理池加载失败：' + errorMessage(e);
    byId('proxyStatus').textContent = msg;
    showToast(msg, 'error');
  }
}

export function initProxyHandlers(ctx: AppContext): void {
  const refreshButton = byId<HTMLButtonElement>('proxyRefreshBtn');
  const healthButton = byId<HTMLButtonElement>('proxyHealthBtn');
  const fullSearch = byId<HTMLInputElement>('proxyFullSearch');
  const fullStatus = byId<HTMLSelectElement>('proxyFullStatus');

  fullSearch.addEventListener('input', () => { state.pageState.full = 1; renderFullTable(ctx); });
  fullStatus.addEventListener('change', () => { state.pageState.full = 1; renderFullTable(ctx); });
  byId<HTMLButtonElement>('proxyFullResetBtn').addEventListener('click', () => {
    fullSearch.value = '';
    fullStatus.value = 'all';
    state.pageState.full = 1;
    renderFullTable(ctx);
  });

  byId<HTMLButtonElement>('proxyEditBtn').addEventListener('click', () => {
    if (settingsSaving) return;
    state.proxyEditing = !state.proxyEditing;
    clearSettingsErrors();
    if (!state.proxyEditing) applySettingsValues(latestSettings, latestProxy);
    syncEditControls();
    if (state.proxyEditing) byId<HTMLInputElement>('proxyMaxActive').focus();
  });

  byId<HTMLButtonElement>('proxySaveSettingsBtn').addEventListener('click', async () => {
    if (settingsSaving) return;
    const checked = validateProxySettingsDraft(readSettingsDraft());
    if (!checked.ok) {
      showSettingsErrors(checked.errors);
      showToast(checked.errors[0] ?? '代理设置无效', 'error');
      return;
    }
    clearSettingsErrors();
    settingsSaving = true;
    syncEditControls();
    try {
      const result = await api('/proxy/settings', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(checked.value),
      });
      if (result?.error) throw new Error(String(result.error));
      state.proxyEditing = false;
      showToast('设置已保存，将在下次开始翻译时生效', 'ok');
    } catch (e) {
      showSettingsErrors(['保存失败：' + errorMessage(e)]);
      showToast('保存失败：' + errorMessage(e), 'error');
    } finally {
      settingsSaving = false;
      syncEditControls();
    }
    if (!state.proxyEditing) await ctx.loadProxy();
  });

  byId<HTMLInputElement>('proxyToggle').addEventListener('change', async (event) => {
    if (toggleSaving) return;
    const checkbox = event.currentTarget as HTMLInputElement;
    const desired = checkbox.checked;
    toggleSaving = true;
    checkbox.disabled = true;
    try {
      const result = await api('/proxy/enabled', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ enabled: desired }),
      });
      if (result?.error) throw new Error(String(result.error));
      showToast(result?.enabled ? '代理已启用' : '代理已停用', 'ok');
    } catch (e) {
      checkbox.checked = !desired;
      const msg = '切换代理开关失败：' + errorMessage(e);
      byId('proxyStatus').textContent = msg;
      showToast(msg, 'error');
    } finally {
      toggleSaving = false;
      syncEditControls();
    }
    await ctx.loadProxy();
  });

  const manualForm = byId<HTMLFormElement>('proxyManualForm');
  manualForm.addEventListener('input', () => { if (!byId('proxyManualError').hidden) setManualError(''); });
  manualForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (manualAddRunning) return;
    const checked = validateProxyManualEndpoint({
      host: byId<HTMLInputElement>('proxyManualHost').value,
      port: byId<HTMLInputElement>('proxyManualPort').value,
      protocol: byId<HTMLSelectElement>('proxyManualProtocol').value,
      username: byId<HTMLInputElement>('proxyManualUsername').value,
      password: byId<HTMLInputElement>('proxyManualPassword').value,
    });
    if (!checked.ok) {
      setManualError(checked.error);
      showToast(checked.error, 'error');
      return;
    }
    manualAddRunning = true;
    setManualError('');
    const button = byId<HTMLButtonElement>('proxyManualSubmit');
    button.disabled = true;
    button.textContent = '添加中…';
    try {
      const result = await api('/proxy/add-endpoint', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(checked.value),
      });
      if (result?.error) throw new Error(String(result.error));
      manualForm.reset();
      const msg = '已添加端点 ' + checked.value.host + ':' + checked.value.port + '，可在全池中启用；当前共 ' + (Number(result.total) || 0) + ' 个端点';
      await ctx.loadProxy();
      byId('proxyStatus').textContent = msg;
      showToast('端点已添加，可在全池中启用', 'ok');
    } catch (e) {
      const msg = '添加端点失败：' + errorMessage(e);
      setManualError(msg);
      showToast(msg, 'error');
    } finally {
      manualAddRunning = false;
      if (button.isConnected) { button.disabled = false; button.textContent = '添加端点'; }
    }
  });

  byId<HTMLButtonElement>('proxyImportUrlBtn').addEventListener('click', async () => {
    if (urlImportRunning) return;
    const input = byId<HTMLInputElement>('proxyUrl');
    const url = input.value.trim();
    const status = byId('proxyStatus');
    if (!url) { showToast('请输入订阅地址', 'error'); return; }
    urlImportRunning = true;
    const button = byId<HTMLButtonElement>('proxyImportUrlBtn');
    button.disabled = true;
    button.textContent = '导入中…';
    try {
      const result = await api('/proxy/import-url', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ url }),
      });
      if (result?.error) throw new Error(String(result.error));
      input.value = '';
      const msg = `已导入 ${Number(result.imported) || 0} 个端点，当前共 ${Number(result.total) || 0} 个端点`;
      await ctx.loadProxy();
      status.textContent = msg;
      showToast(`已导入 ${Number(result.imported) || 0} 个端点`, 'ok');
    } catch (e) {
      const msg = '订阅导入失败：' + errorMessage(e);
      await ctx.loadProxy();
      status.textContent = msg;
      showToast(msg, 'error');
    } finally {
      urlImportRunning = false;
      if (button.isConnected) { button.disabled = false; button.textContent = '添加订阅'; }
    }
  });

  byId<HTMLButtonElement>('proxyImportBtn').addEventListener('click', async () => {
    if (yamlImportRunning) return;
    const input = byId<HTMLTextAreaElement>('proxyYaml');
    const yaml = input.value;
    const status = byId('proxyStatus');
    if (!yaml.trim()) { showToast('请先粘贴订阅内容', 'error'); return; }
    yamlImportRunning = true;
    const button = byId<HTMLButtonElement>('proxyImportBtn');
    button.disabled = true;
    button.textContent = '导入中…';
    try {
      const result = await api('/proxy/import', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ yaml }),
      });
      if (result?.error) throw new Error(String(result.error));
      input.value = '';
      const msg = `已导入 ${Number(result.imported) || 0} 个端点，当前共 ${Number(result.total) || 0} 个端点`;
      await ctx.loadProxy();
      status.textContent = msg;
      showToast(`已导入 ${Number(result.imported) || 0} 个端点`, 'ok');
    } catch (e) {
      const msg = '订阅内容导入失败：' + errorMessage(e);
      await ctx.loadProxy();
      status.textContent = msg;
      showToast(msg, 'error');
    } finally {
      yamlImportRunning = false;
      if (button.isConnected) { button.disabled = false; button.textContent = '导入订阅内容'; }
    }
  });

  refreshButton.addEventListener('click', async () => {
    if (proxyRefreshRunning || remoteRefreshActive || subActionRunning) return;
    proxyRefreshRunning = true;
    const status = byId('proxyStatus');
    refreshButton.disabled = true;
    refreshButton.textContent = '刷新中…';
    document.querySelectorAll<HTMLButtonElement>('#subsBody .sub-refresh, #subsBody .sub-del').forEach((button) => { button.disabled = true; });
    const pollProgress = async () => {
      try {
        const proxy = await api('/proxy') as Record<string, unknown>;
        const progress = asRecord(proxy?.refreshProgress);
        if (progress.active) {
          const done = Number(progress.completed) || 0;
          const total = Number(progress.total) || 0;
          const current = progress.currentUrl ? `：${String(progress.currentUrl)}` : '';
          status.textContent = `正在刷新全部订阅（${done}/${total}）${current}`;
          refreshButton.textContent = `刷新中 ${done}/${total}`;
        }
      } catch { /* 进度轮询失败不中断正在进行的刷新请求 */ }
    };
    const pollTimer = setInterval(() => { void pollProgress(); }, 700);
    try {
      await pollProgress();
      const result = await api('/proxy/refresh', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({}),
      });
      if (result?.error) throw new Error(String(result.error));
      const failures = asList(result.failures);
      const removed = Array.isArray(result.removedSubscriptions) ? result.removedSubscriptions : [];
      let summary = `刷新完成：已导入 ${Number(result.imported) || 0} 个端点，当前共 ${Number(result.total) || 0} 个端点`;
      if (failures.length) summary += `；${failures.length} 个订阅刷新失败`;
      if (removed.length) summary += `；已自动移除 ${removed.length} 个订阅`;
      await ctx.loadProxy();
      status.textContent = summary;
      if (failures.length) {
        const detail = failures.slice(0, 3).map((failure) => `${String(failure.url ?? '')}${failure.removed ? '（已移除）' : ''}：${String(failure.error ?? '')}`).join('；');
        showToast(`刷新完成，但有 ${failures.length} 个订阅失败：${detail}`, 'error');
      } else {
        showToast(`刷新完成：已导入 ${Number(result.imported) || 0} 个端点${removed.length ? `，自动移除 ${removed.length} 个订阅` : ''}`, 'ok');
      }
    } catch (e) {
      const msg = '刷新全部订阅失败：' + errorMessage(e);
      await ctx.loadProxy();
      status.textContent = msg;
      showToast(msg, 'error');
    } finally {
      clearInterval(pollTimer);
      proxyRefreshRunning = false;
      if (refreshButton.isConnected) {
        refreshButton.disabled = remoteRefreshActive;
        refreshButton.textContent = remoteRefreshActive ? '后台刷新中' : '刷新全部订阅';
      }
    }
  });

  healthButton.addEventListener('click', async () => {
    if (healthRunning || proxyRefreshRunning || remoteRefreshActive) return;
    healthRunning = true;
    const oldText = healthButton.textContent;
    healthButton.disabled = true;
    healthButton.textContent = '检查中…';
    try {
      const result = await api('/proxy/health', { method: 'POST' });
      if (result?.error) throw new Error(String(result.error));
      const endpoints = asList(result?.endpoints);
      const healthy = endpoints.filter((e) => !!e.healthy).length;
      showToast(`健康检查完成：${healthy}/${endpoints.length} 个端点可用`, 'ok');
    } catch (e) {
      showToast('健康检查失败：' + errorMessage(e), 'error');
    } finally {
      healthRunning = false;
      if (healthButton.isConnected) { healthButton.disabled = false; healthButton.textContent = oldText; }
      await ctx.loadProxy();
    }
  });
}
