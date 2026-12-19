import { pageSizeFor } from './state';
import { esc, formatBytes, importStageZh, formatCheckCounts } from './utils';
import { state } from './state';
import { ensureAuth, api } from './api';
import { setToken } from './auth';
import { showToast, pager } from './ui';
interface AppContext {
  state: typeof state;
  api: typeof api;
  esc: typeof esc;
  formatBytes: typeof formatBytes;
  showToast: typeof showToast;
  pager: typeof pager;
  pageSizeFor: typeof pageSizeFor;
  loadNodes: () => unknown;
  loadTasks: (force?: unknown) => unknown;
  loadGlossary: () => unknown;
  loadAudit: () => unknown;
  loadLogs: () => unknown;
  loadProxy: () => unknown;
  loadReview: (taskId?: unknown) => unknown;
  loadRetranslate: (taskId?: unknown) => unknown;
  loadArtifacts: () => unknown;
  loadAll: () => unknown;
  scheduleLoadAll: (delay?: number) => unknown;
}
import * as nodesPage from './pages/nodes';
import * as tasksPage from './pages/tasks';
import * as glossaryPage from './pages/glossary';
import * as auditPage from './pages/audit';
import * as logsPage from './pages/logs';
import * as proxyPage from './pages/proxy';
import * as reviewPage from './pages/review';
import * as retranslatePage from './pages/retranslate';
import * as artifactsPage from './pages/artifacts';

function currentRoute() {
  const h = location.hash.replace(/^#\/?/, '');
  return state.routes.includes(h) ? h : 'tasks';
}

function renderRoute() {
  const r = currentRoute();
  document.querySelectorAll('.view').forEach((v) => v.classList.remove('active'));
  const el = document.getElementById('view-' + r);
  if (el) el.classList.add('active');
  document.querySelectorAll('nav a').forEach((a) => {
    a.classList.toggle('active', a.dataset.route === r);
  });
  const entered = lastRoute !== null && lastRoute !== r;
  lastRoute = r;
  if (entered) {
    if (r === 'tasks') loadTasks();
    else if (r === 'review') loadReview();
    else if (r === 'glossary') loadGlossary();
    else if (r === 'proxy') loadProxy();
    else if (r === 'audit') loadAudit();
    else if (r === 'nodes') loadNodes();
  }
  if (r !== 'logs') { try { stopLogsRealtime(); } catch (_) {} }
  if (r === 'retranslate') loadRetranslate();
  if (r === 'artifacts') loadArtifacts();
  if (r === 'logs') loadLogs();
}
let lastRoute: string | null = null;

window.addEventListener('hashchange', renderRoute);
renderRoute();

let ctx!: AppContext;
function loadNodes() { return nodesPage.loadNodes(ctx); }
function loadTasks(force: unknown = undefined) { return tasksPage.loadTasks(ctx, force); }
function loadGlossary() { return glossaryPage.loadGlossary(ctx); }
function loadAudit() { return auditPage.loadAudit(ctx); }
function loadLogs() { return logsPage.loadLogs(ctx); }
function loadProxy() { return proxyPage.loadProxy(ctx); }
function loadReview(taskId?: unknown) { return reviewPage.loadReview(ctx, taskId); }
function loadRetranslate(taskId?: unknown) { return retranslatePage.loadRetranslate(ctx, taskId); }
function loadArtifacts() { return artifactsPage.loadArtifacts(ctx); }




document.getElementById('termScopeSelect')!.addEventListener('change', (e) => { state.termScopeFilter = (e.target as HTMLSelectElement).value; state.pageState.terms = 1; loadGlossary(); });
document.getElementById('termKindFilter')!.addEventListener('change', () => { state.pageState.terms = 1; loadGlossary(); });
document.getElementById('termPendingOnly')?.addEventListener('change', () => { state.pageState.terms = 1; loadGlossary(); });
document.getElementById('termTargetSource')?.addEventListener('change', () => { state.pageState.terms = 1; loadGlossary(); });
// 术语搜索：输入防抖自动过滤，回车/按钮立即检索，清除后恢复完整列表
let termSearchTimer: ReturnType<typeof setTimeout> | null = null;
const runTermSearch = () => { state.pageState.terms = 1; loadGlossary(); };
const termSearchInput = document.getElementById('termSearchInput') as HTMLInputElement | null;
termSearchInput?.addEventListener('input', () => {
  if (termSearchTimer) clearTimeout(termSearchTimer);
  termSearchTimer = setTimeout(() => { termSearchTimer = null; runTermSearch(); }, 300);
});
termSearchInput?.addEventListener('keydown', (e) => {
  if (e.key !== 'Enter' || e.isComposing) return;
  if (termSearchTimer) { clearTimeout(termSearchTimer); termSearchTimer = null; }
  e.preventDefault();
  runTermSearch();
});
document.getElementById('termSearchBtn')?.addEventListener('click', () => {
  if (termSearchTimer) { clearTimeout(termSearchTimer); termSearchTimer = null; }
  runTermSearch();
});
document.getElementById('termSearchClearBtn')?.addEventListener('click', () => {
  if (termSearchInput) { termSearchInput.value = ''; termSearchInput.focus(); }
  if (termSearchTimer) { clearTimeout(termSearchTimer); termSearchTimer = null; }
  runTermSearch();
});
// 手动加入术语（写入当前范围）：复用 POST /glossary/:term 的 upsert，术语不存在时即新建
// 译文输入框仅 fixed 类型出现；fixed 未填译文时加入后自动翻译补齐
const syncNewTermTargetVisibility = () => {
  const kindSel = document.getElementById('newTermKind') as HTMLSelectElement | null;
  const targetInputEl = document.getElementById('newTermTarget') as HTMLInputElement | null;
  if (targetInputEl) targetInputEl.style.display = kindSel?.value === 'fixed' ? '' : 'none';
};
document.getElementById('newTermKind')?.addEventListener('change', syncNewTermTargetVisibility);
syncNewTermTargetVisibility();
document.getElementById('addTermBtn')?.addEventListener('click', async () => {
  const input = document.getElementById('newTermText') as HTMLInputElement | null;
  const term = (input?.value || '').trim();
  if (!term) { showToast('请输入术语', 'error'); return; }
  const btn = document.getElementById('addTermBtn') as HTMLButtonElement | null;
  if (btn?.disabled) return;
  if (btn) btn.disabled = true;
  try {
    const kind = document.getElementById('newTermKind')?.value || 'keep';
    const targetInput = document.getElementById('newTermTarget') as HTMLInputElement | null;
    const targetVal = kind === 'fixed' ? (targetInput?.value || '').trim() : '';
    const taskId = (state.termScopeFilter && state.termScopeFilter !== 'all' && state.termScopeFilter !== 'global') ? state.termScopeFilter : null;
    const scopeLabel = taskId ? '当前任务范围' : '全局范围';
    // 手动添加术语前先做存在性与频次预检：已有术语禁止重复添加（少于 5 次时提示确认）；
    // 预检失败不阻断，后端 createOnly 仍会兜底拦截并发重复提交。
    try {
      const freq = await api('/glossary/' + encodeURIComponent(String(term)) + '/frequency' + (taskId ? ('?taskId=' + encodeURIComponent(String(taskId))) : '')) as { count?: unknown; lowFrequency?: unknown; exists?: unknown } | null;
      if (freq?.exists) { showToast(`术语「${term}」在${scopeLabel}已存在，请直接编辑列表中已有行`, 'error'); return; }
      const count = Number(freq?.count ?? 0);
      if (freq?.lowFrequency && !confirm(`术语「${term}」在当前范围仅出现 ${count} 次（少于 5 次），仍要加入术语表吗？`)) return;
    } catch { /* 预览失败不阻断 */ }
    const r = await api('/glossary/' + encodeURIComponent(String(term)), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ kind, target: kind === 'fixed' ? (targetVal || null) : null, taskId, source: 'manual', confirmLowFrequency: true, createOnly: true }) }).catch(()=>null) as { ok?: boolean; error?: string; message?: string; reset?: number; skippedManual?: number; pendingTranslation?: boolean; translationError?: string; translated?: string } | null;
    if (r && r.ok) {
      let autoNote = '';
      if (r.pendingTranslation) {
        autoNote = '，自动翻译失败（' + String(r.translationError || '无可用节点') + '），已标记待补译，可在列表中重试';
      } else if (kind === 'fixed' && !targetVal && r.translated) {
        autoNote = '，已自动翻译：' + String(r.translated);
      }
      showToast('已加入术语：' + term + (r.reset && r.reset > 0 ? '，联动重置 ' + r.reset + ' 条' : '') + (r.skippedManual && r.skippedManual > 0 ? '，人工词条跳过 ' + r.skippedManual + ' 条' : '') + autoNote, r.pendingTranslation ? 'error' : 'ok'); if (input) input.value = ''; if (targetInput) targetInput.value = ''; state.pageState.terms = 1; loadGlossary();
    } else if (r && r.error === 'exists') {
      showToast(String(r.message || ('术语「' + term + '」已存在，无需重复添加')), 'error');
    } else {
      showToast('加入术语失败' + (r && r.message ? '：' + String(r.message) : ''), 'error');
    }
  } finally {
    if (btn) btn.disabled = false;
  }
});
type TranslateJobView = { status?: string; processed?: number; total?: number; okCount?: number; failCount?: number; reset?: number; skippedManual?: number; currentTerm?: string | null; error?: string };
const termJobStatusEl = () => document.getElementById('termJobStatus');
const termJobProgressEl = () => document.getElementById('termJobProgress') as HTMLProgressElement | null;
const termJobButtons = () => ({
  all: document.getElementById('translateAllTermsBtn') as HTMLButtonElement | null,
  pending: document.getElementById('translatePendingTermsBtn') as HTMLButtonElement | null,
  cancel: document.getElementById('translateCancelJobBtn') as HTMLButtonElement | null,
});
const hideTermJobProgress = () => {
  const el = termJobProgressEl();
  if (el) el.style.display = 'none';
};
const setTermJobBusy = (busy: boolean) => {
  const { all, pending, cancel } = termJobButtons();
  if (all) all.disabled = busy;
  if (pending) pending.disabled = busy;
  if (cancel && !busy) {
    cancel.style.display = 'none';
    cancel.disabled = false;
    cancel.textContent = '取消补译';
  }
};
const beginTermJobUi = (label: string) => {
  setTermJobBusy(true);
  const statusEl = termJobStatusEl();
  if (statusEl) statusEl.textContent = label + '启动中…';
  const progressEl = termJobProgressEl();
  if (progressEl) {
    progressEl.max = 1;
    progressEl.value = 0;
    progressEl.style.display = '';
  }
};
const renderTermJobStatus = (label: string, job: TranslateJobView) => {
  const total = Math.max(0, Number(job.total) || 0);
  const processed = Math.max(0, Number(job.processed) || 0);
  const statusLabel = job.status === 'running' ? '中' : (job.status === 'done' ? '完成' : (job.status === 'cancelled' ? '已取消' : '失败'));
  const current = job.currentTerm ? `（当前：${job.currentTerm}）` : '';
  const statusEl = termJobStatusEl();
  if (statusEl) statusEl.textContent = `${label}${statusLabel}：${processed}/${total}（成功 ${Number(job.okCount) || 0}，失败 ${Number(job.failCount) || 0}，联动重置 ${Number(job.reset) || 0}，人工词条跳过 ${Number(job.skippedManual) || 0}）${current}`;
  const progressEl = termJobProgressEl();
  if (progressEl) {
    progressEl.max = Math.max(1, total);
    progressEl.value = Math.min(processed, total);
    progressEl.style.display = '';
  }
};
const watchTermJob = async (jobId: string, label: string): Promise<void> => {
  const { cancel } = termJobButtons();
  if (cancel) {
    cancel.style.display = '';
    cancel.disabled = false;
    cancel.textContent = '取消' + label;
    cancel.onclick = async () => {
      cancel.disabled = true;
      cancel.textContent = '取消中…';
      const r = await api('/glossary/translate-jobs/' + encodeURIComponent(jobId) + '/cancel', { method: 'POST' }).catch(() => null);
      if (!r || !r.ok) {
        showToast('取消失败：' + String(r?.error || 'unknown'), 'error');
        cancel.disabled = false;
        cancel.textContent = '取消' + label;
      }
    };
  }
  await new Promise<void>((resolve) => {
    const poll = async (): Promise<void> => {
      const res = await api('/glossary/translate-jobs/' + encodeURIComponent(jobId)).catch(() => null);
      const job = res?.job as TranslateJobView | undefined;
      if (!job) {
        const statusEl = termJobStatusEl();
        if (statusEl) statusEl.textContent = label + '状态查询失败';
        hideTermJobProgress();
        setTermJobBusy(false);
        showToast(label + '状态查询失败', 'error');
        resolve();
        return;
      }
      renderTermJobStatus(label, job);
      if (job.status === 'running') {
        setTimeout(() => { void poll(); }, 1000);
        return;
      }
      hideTermJobProgress();
      setTermJobBusy(false);
      const okCount = Number(job.okCount) || 0;
      const failCount = Number(job.failCount) || 0;
      const skippedNote = Number(job.skippedManual) > 0 ? `，人工词条跳过 ${Number(job.skippedManual)} 条` : '';
      if (job.status === 'done') {
        showToast(`${label}完成：成功 ${okCount} / 失败 ${failCount}${skippedNote}`, 'ok');
      } else if (job.status === 'cancelled') {
        showToast(`${label}已取消：已处理 ${Number(job.processed) || 0}/${Number(job.total) || 0}（成功 ${okCount}${skippedNote}）`, 'ok');
      } else {
        showToast(`${label}失败：` + String(job.error || 'unknown'), 'error');
      }
      loadGlossary();
      resolve();
    };
    void poll();
  });
};
document.getElementById('translateAllTermsBtn')!.addEventListener('click', async () => {
  const btn = document.getElementById('translateAllTermsBtn') as HTMLButtonElement | null;
  if (btn?.disabled) return;
  const scope = (state.termScopeFilter && state.termScopeFilter !== 'all' && state.termScopeFilter !== 'global') ? state.termScopeFilter : null;
  const overwriteBox = document.getElementById('termOverwriteManual') as HTMLInputElement | null;
  const overwriteManual = !!overwriteBox?.checked;
  if (overwriteManual && !confirm('将覆盖当前范围内人工确认或手动输入的固定译文术语，是否继续？')) return;
  beginTermJobUi('一键翻译');
  try {
    const payload: Record<string, unknown> = scope ? { taskId: scope } : {};
    if (overwriteManual) payload.overwriteManual = true;
    const start = await api('/glossary/translate-all', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) }).catch(() => null);
    if (!start || !start.ok) {
      showToast('一键翻译启动失败：' + String(start?.error || 'unknown'), 'error');
      hideTermJobProgress();
      setTermJobBusy(false);
      return;
    }
    if (!start.jobId) {
      const msg = String(start.message || '没有可一键翻译的 fixed 术语');
      const statusEl = termJobStatusEl();
      if (statusEl) statusEl.textContent = msg;
      hideTermJobProgress();
      showToast(msg, 'ok');
      setTermJobBusy(false);
      return;
    }
    const skippedTermRows = Number((start as { skippedManual?: unknown }).skippedManual ?? 0);
    if (skippedTermRows > 0) showToast(`人工译文术语已跳过 ${skippedTermRows} 个；如需覆盖请勾选「覆盖人工译文」后重试`, 'ok');
    await watchTermJob(String(start.jobId), '一键翻译');
  } catch {
    hideTermJobProgress();
    setTermJobBusy(false);
    showToast('一键翻译失败', 'error');
  }
});
document.getElementById('translatePendingTermsBtn')?.addEventListener('click', async () => {
  const btn = document.getElementById('translatePendingTermsBtn') as HTMLButtonElement | null;
  if (btn?.disabled) return;
  const scope = state.termScopeFilter === 'global' ? 'global' : (state.termScopeFilter || 'global');
  beginTermJobUi('补译');
  try {
    const start = await api('/glossary/translate-pending', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ scope }) }).catch(() => null);
    if (!start || !start.ok) {
      showToast('补译启动失败：' + String(start?.error || 'unknown'), 'error');
      hideTermJobProgress();
      setTermJobBusy(false);
      return;
    }
    if (!start.jobId) {
      const msg = String(start.message || '没有待补译术语');
      const statusEl = termJobStatusEl();
      if (statusEl) statusEl.textContent = msg;
      hideTermJobProgress();
      showToast(msg, 'ok');
      setTermJobBusy(false);
      return;
    }
    await watchTermJob(String(start.jobId), '补译');
  } catch {
    hideTermJobProgress();
    setTermJobBusy(false);
    showToast('补译失败', 'error');
  }
});


let logsRealtimeTimer: ReturnType<typeof setTimeout> | null = null;
function stopLogsRealtime() {
  if (logsRealtimeTimer) { clearInterval(logsRealtimeTimer); logsRealtimeTimer = null; }
}
function logsRealtimeOn() {
  const el = document.getElementById('logRealtime')!;
  return !!(el && (el as HTMLInputElement).checked);
}

document.getElementById('proxyImportUrlBtn')!.addEventListener('click', async () => {
  const url = (document.getElementById('proxyUrl') as HTMLInputElement).value.trim();
  const status = document.getElementById('proxyStatus')!;
  if (!url) { status.textContent = '请输入订阅 URL'; showToast('请输入订阅 URL', 'error'); return; }
  status.textContent = '导入中…';
  try {
    const r = await api('/proxy/import-url', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ url }) });
    if (r.error) throw new Error(r.error);
    status.textContent = `导入 ${r.imported} 个，共 ${r.total} 个`;
    showToast(`导入 ${r.imported} 个节点`, 'ok');
    await loadProxy();
  } catch (e) {
    status.textContent = '导入失败：' + (e instanceof Error ? (e as { message?: string })?.message : String(e));
    showToast('导入失败：' + (e instanceof Error ? (e as { message?: string })?.message : String(e)), 'error');
    await loadProxy().catch(() => {});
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
    let summary = `刷新完成：导入 ${r.imported} 个，共 ${r.total} 个`;
    if (failures.length) summary += `；${failures.length} 个订阅刷新失败`;
    if (removed.length) summary += `；已自动移除 ${removed.length} 个订阅`;
    await loadProxy();
    status.textContent = summary;
    if (failures.length) {
      const detail = failures.slice(0, 3).map((f: { url?: unknown; error?: unknown; removed?: unknown }) => `${String(f.url ?? '')}${f.removed ? '（已移除）' : ''}：${String(f.error ?? '')}`).join('；');
      showToast(`刷新完成，但有 ${failures.length} 个订阅失败：${detail}`, 'error');
    } else {
      showToast(`刷新：${r.imported} 个节点${removed.length ? `，自动移除 ${removed.length} 个订阅` : ''}`, 'ok');
    }
  } catch (e) {
    const msg = '刷新失败：' + (e instanceof Error ? (e as { message?: string })?.message : String(e));
    await loadProxy();
    status.textContent = msg;
    showToast(msg, 'error');
  } finally {
    if (pollTimer) clearInterval(pollTimer);
    proxyRefreshRunning = false;
    if (btn) { btn.disabled = false; btn.textContent = '刷新全部订阅'; }
  }
});
const _autoRefreshSave = document.getElementById('proxyAutoRefreshSaveBtn')!;
if (_autoRefreshSave) _autoRefreshSave.addEventListener('click', async () => {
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
    status.textContent = r.enabled ? '代理已启用' : '代理已关闭';
    showToast(r.enabled ? '代理已启用' : '代理已关闭', 'ok');
  } catch (err) {
    const _e = err instanceof Error ? err : new Error(String(err));
    status.textContent = '切换失败：' + (err instanceof Error ? (err as { message?: string })?.message : String(err)) + '（请确认 daemon 已重启为最新构建）';
    showToast('切换失败：' + (err instanceof Error ? (err as { message?: string })?.message : String(err)), 'error');
    e.target!.checked = !e.target!.checked;
  }
  loadProxy();
});
document.getElementById('proxyMaxActive')!.addEventListener('change', async (e) => {
  const v = Number(e.target!.value);
  if (!Number.isFinite(v) || v < 1) { showToast('备选池大小需 ≥1', 'error'); loadProxy(); return; }
  try {
    const r = await api('/proxy/max-active', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ maxActive: v }) });
    if (r.error) throw new Error(r.error);
    showToast(`备选池大小已保存（${r.maxActive}），下次开始翻译时生效`, 'ok');
  } catch (err) {
    showToast('设置失败：' + (err instanceof Error ? (err as { message?: string })?.message : String(err)), 'error');
    loadProxy();
  }
});

document.getElementById('proxyImportBtn')!.addEventListener('click', async () => {
  const yaml = (document.getElementById('proxyYaml') as HTMLTextAreaElement).value;
  const status = document.getElementById('proxyStatus')!;
  if (!yaml.trim()) { status.textContent = '请先粘贴订阅内容'; showToast('请先粘贴订阅内容', 'error'); return; }
  status.textContent = '导入中…';
  try {
    const r = await api('/proxy/import', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ yaml }) });
    status.textContent = `导入 ${r.imported} 个，共 ${r.total} 个`;
    showToast(`导入 ${r.imported} 个节点`, 'ok');
    await loadProxy();
  } catch (e) {
    status.textContent = '导入失败：' + (e instanceof Error ? (e as { message?: string })?.message : String(e)) + '（请确认 daemon 已重启为最新构建）';
    alert('导入失败：' + (e instanceof Error ? (e as { message?: string })?.message : String(e)));
  }
});
document.getElementById('proxyHealthBtn')!.addEventListener('click', async () => {
  try {
    const r = await api('/proxy/health', { method: 'POST' });
    const healthy = (r.endpoints || []).filter((e: Record<string, unknown>) => e.healthy).length;
    showToast(`健康检查：${healthy}/${(r.endpoints||[]).length} 可用`, 'ok');
    loadProxy();
  } catch (e) {
    showToast('健康检查失败：' + (e instanceof Error ? (e as { message?: string })?.message : String(e)), 'error');
  }
});

document.getElementById('reviewLoadBtn')!.addEventListener('click', () => { state.pageState.review = 1; loadReview(); });
for (const _id of ['reviewSourceKeyword', 'reviewTargetKeyword']) document.getElementById(_id)!.addEventListener('keydown', (e) => { if (e.key === 'Enter') { state.pageState.review = 1; loadReview(); } });
document.getElementById('reviewStatusFilter')!.addEventListener('change', () => { state.pageState.review = 1; loadReview(); });
document.getElementById('reviewTaskSelect')?.addEventListener('change', () => { state.pageState.review = 1; loadReview(); });

document.getElementById('rtLoadBtn')!.addEventListener('click', () => { state.pageState.retranslate = 1; loadRetranslate(); });
// init task select on first show
// add rtTaskSelect change handler
document.getElementById('rtTaskSelect')!.addEventListener('change', () => { state.pageState.retranslate = 1; loadRetranslate(); });

document.getElementById('tasksPauseAllBtn')?.addEventListener('click', async () => {
  if (!confirm('确定暂停全部正在运行的任务？')) return;
  try {
    const r = await api('/tasks/pause-all', { method: 'POST' });
    if (r && r.error) { showToast('暂停失败：' + (r.message || r.error), 'error'); return; }
    showToast('已暂停 ' + ((r && r.affected) ?? 0) + ' 个任务', 'ok');
  } catch (e) { showToast('暂停失败：' + (e instanceof Error ? e.message : String(e)), 'error'); }
  loadTasks();
});
document.getElementById('auditRefreshBtn')?.addEventListener('click', () => { loadAudit(); });
document.getElementById('tasksKeyword')?.addEventListener('input', () => { state.pageState.tasks = 1; state.forceTaskRender = true; loadTasks(); });
document.getElementById('tasksStatusFilter')?.addEventListener('change', () => { state.pageState.tasks = 1; state.forceTaskRender = true; loadTasks(); });

async function loadAll() {
  if (state.loadAllRunning) { state.loadAllQueued = true; return; }
  state.loadAllRunning = true;
  try {
    await Promise.all([loadNodes(), loadTasks(), loadGlossary(), loadAudit(), loadLogs(), loadProxy(), loadReview(), loadRetranslate(), loadArtifacts()]);
  } finally {
    state.loadAllRunning = false;
    if (state.loadAllQueued) { state.loadAllQueued = false; scheduleLoadAll(0); }
  }
}
function scheduleLoadAll(delay = 0) {
  if (state.loadAllTimer) return;
  state.loadAllTimer = setTimeout(() => {
    state.loadAllTimer = null;
    loadAll();
  }, (typeof delay === 'number' ? delay : 150));
}

ctx = {
  state,
  api,
  esc,
  formatBytes,
  showToast,
  pager,
  pageSizeFor,
  loadNodes,
  loadTasks,
  loadGlossary,
  loadAudit,
  loadLogs,
  loadProxy,
  loadReview,
  loadRetranslate,
  loadArtifacts,
  loadAll,
  scheduleLoadAll,
};

document.getElementById('createTaskBtn')!.addEventListener('click', async () => {
  const res = await api('/tasks', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ profile: 'default', entries: [
    { idx: 0, source: 'Hello world, welcome to DeepSeek Translate.' },
    { idx: 1, source: 'This is a test sentence for the translation pipeline.' },
    { idx: 2, source: 'Good morning, Alice and Bob.' },
    { idx: 3, source: 'Alice lives in New York, Bob lives in London.' },
    { idx: 4, source: 'DeepSeek provides a Machine Learning model for translation.' },
    { idx: 5, source: 'The API endpoint accepts JSON and returns translated text.' },
    { idx: 6, source: 'Please keep the term "DeepSeek" untranslated.' },
    { idx: 7, source: 'Repeat DeepSeek to test candidate term extraction.' },
    { idx: 8, source: 'Special chars: <>&"\' and unicode café naïve.' },
    { idx: 9, source: 'A very long sentence that should be split or batched properly by the scheduler when it exceeds the maxChars limit of the selected node, ensuring no truncation occurs during translation.' },
    { idx: 10, source: 'function foo() { return 42; } // code snippet should be skipped' },
    { idx: 11, source: 'Numbers and dates: 2024-01-01, price $19.99, 50% off.' },
    { idx: 12, source: 'Mixed 语言 text with 中文 and English together.' },
    { idx: 13, source: 'DeepSeek DeepSeek DeepSeek repeated term frequency test.' },
    { idx: 14, source: 'Short.' },
    { idx: 15, source: 'Adult content keyword test: porn sex xxx explicit.' },
    { idx: 16, source: 'Emoji test: Hello 🌍 world 🚀 translation.' },
    { idx: 17, source: 'URL and email: https://example.com and user@test.com.' },
    { idx: 18, source: '   leading and trailing spaces   ' },
    { idx: 19, source: 'HTML entities: &lt;div&gt; &amp; &quot;test&quot;.' },
    { idx: 20, source: 'Very long repeated term: DeepSeek DeepSeek DeepSeek DeepSeek DeepSeek DeepSeek DeepSeek DeepSeek DeepSeek DeepSeek.' },
    { idx: 21, source: 'Single word: Hello' },
    { idx: 22, source: 'Punctuation-heavy: hello, world! how are you? (test) [brackets] {braces}.' },
    { idx: 23, source: 'Tab\there and newline\nembedded text.' },
    { idx: 24, source: 'Null-ish empty placeholder: N/A, n/a, none, null.' }
  ] }) }).catch(()=>null);
  if (res && res.id) showToast('任务 ' + res.id + ' 已创建，确认术语后点击「开始翻译」', 'ok');
  scheduleLoadAll();
});


const importUi = {
  panel: () => document.getElementById('importPanel')!,
  title: () => document.getElementById('importTitle')!,
  stage: () => document.getElementById('importStage')!,
  pct: () => document.getElementById('importPct')!,
  bar: () => document.getElementById('importBar')!,
  detail: () => document.getElementById('importDetail')!,
  err: () => document.getElementById('importError')!,
  term: () => document.getElementById('importTermStatus')!,
  retry: () => document.getElementById('importRetryBtn')!,
  dismiss: () => document.getElementById('importDismissBtn')!,
  btn: () => document.getElementById('importFileBtn')!,
};

function setImportBusy(busy: unknown) {
  const btn = importUi.btn();
  if (btn) { btn.disabled = !!busy; btn.textContent = busy ? '导入中…' : '导入并创建任务'; }
  const input = document.getElementById('importFileInput')!;
  if (input) input.disabled = !!busy;
}
function showImportPanel(show: unknown) {
  const p = importUi.panel();
  if (p) p.style.display = show ? 'block' : 'none';
}
function setImportProgress(opts: { title?: unknown; stage?: unknown; pct?: unknown; detail?: unknown; error?: unknown; termStatus?: unknown; done?: unknown; failed?: unknown; showRetry?: unknown }) {
  const { title, stage, pct, detail, error, termStatus, done, failed, showRetry } = opts || {};
  showImportPanel(true);
  if (title != null && importUi.title()) importUi.title().textContent = String(title);
  if (stage != null && importUi.stage()) importUi.stage().textContent = String(stage);
  if (pct != null) {
    const v = Math.max(0, Math.min(100, Number(pct)));
    if (importUi.pct()) importUi.pct().textContent = v.toFixed(0) + '%';
    if (importUi.bar()) { importUi.bar().style.width = v + '%'; importUi.bar().className = 'progress-bar' + (failed ? ' error' : (done ? ' done' : '')); }
  }
  if (detail != null && importUi.detail()) importUi.detail().textContent = String(detail);
  if (importUi.err()) { importUi.err().style.display = error ? 'block' : 'none'; importUi.err().textContent = String(error || ''); }
  if (importUi.term()) { importUi.term().style.display = termStatus ? 'block' : 'none'; importUi.term().innerHTML = String(termStatus || ''); }
  if (importUi.retry()) importUi.retry().style.display = showRetry ? 'inline-block' : 'none';
}
function nextTick() { return new Promise(resolve => setTimeout(resolve, 0)); }
function readFileAsText(file: File, onProgress: (loaded: number, total: number) => void): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(reader.error || new Error('文件读取失败'));
    reader.onprogress = (e) => { if (e && e.lengthComputable && onProgress) onProgress(e.loaded, e.total); };
    reader.onload = () => resolve(String(reader.result || ''));
    reader.readAsText(file);
  });
}
function extLower(name: string) { return String(name || '').toLowerCase(); }
function normalizeImportedEntries(raw: string) {
  const out = [];
  if (Array.isArray(raw)) {
    for (let i = 0; i < raw.length; i++) {
      const e = raw[i];
      if (typeof e === 'string') out.push({ idx: out.length, source: e });
      else {
        const src = e && (e.source ?? e.text ?? e.src ?? '');
        const tgt = e && (e.target ?? e.translation ?? e.tgt);
        out.push({ idx: (e && e.idx != null) ? e.idx : out.length, source: src, target: (tgt && tgt !== src) ? tgt : undefined });
      }
    }
  } else if (raw && typeof raw === 'object') {
    for (const k of Object.keys(raw)) {
      const v = raw[k];
      const val = v == null ? '' : String(v);
      out.push({ idx: out.length, source: String(k), target: (val && val !== String(k)) ? val : undefined });
    }
  }
  return out;
}
// txt 三结构（<#> / |||）共用模板解析：模板随导入载荷带给守护进程落盘，
// 导出 ?format=txt 按模板逐行渲染（raw 行原样、词条行填台账译文）。
let pendingRvpackerTemplate: unknown = null;
let pendingJsonSkeleton: { text: string; kind: string } | null = null;
const TXT_IN_GAME_PREFIX = '<!>IN-GAME DISPLAYED NAME: ';
// 词条资格（与守护进程 txt.ts 一致）：非注释、含分隔符、首段 trim 非空；IN-GAME 前缀行为例外。
const hasTxtEntryLine = (raw: string, sep: string): boolean => {
  const inGame = raw.startsWith(TXT_IN_GAME_PREFIX);
  if (!inGame && raw.startsWith('<!>')) return false;
  if (raw.trim() === '') return false;
  const bodyTxt = inGame ? raw.slice(TXT_IN_GAME_PREFIX.length) : raw;
  const at = bodyTxt.indexOf(sep);
  return at >= 0 && bodyTxt.slice(0, at).trim() !== '';
};
const detectTxtSeparator = (value: string): string | null => {
  const ls = String(value || '').split(/\r\n|\n|\r/);
  if (ls.some((l) => hasTxtEntryLine(l, '<#>'))) return '<#>';
  if (ls.some((l) => hasTxtEntryLine(l, '|||'))) return '|||';
  return null;
};
// 默认任务名：原文件名（不含后缀）-YYMMDD.hhmmss（本地时间；与守护进程 task-name.ts 一致）
const buildDefaultTaskNameWeb = (fileName: string): string => {
  const rawName = String(fileName || '').trim();
  const dot = rawName.lastIndexOf('.');
  const base = (dot > 0 ? rawName.slice(0, dot) : rawName) || 'task';
  const d = new Date();
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `${base}-${pad(d.getFullYear() % 100)}${pad(d.getMonth() + 1)}${pad(d.getDate())}.${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
};
async function parseFileToEntries(file: File) {
  pendingRvpackerTemplate = null;
  pendingJsonSkeleton = null;
  const name = extLower(file.name);
  setImportProgress({ title: '导入：' + file.name, stage: '读取文件', pct: 0, detail: '正在读取文件（' + formatBytes(file.size) + '）…', error: '', termStatus: '', done: false, failed: false, showRetry: false });
  const text = await readFileAsText(file, (loaded: number, total: number) => {
    const pct = total ? (loaded / total * 30) : 10;
    setImportProgress({ stage: '读取文件', pct, detail: '正在读取文件：' + formatBytes(loaded) + ' / ' + formatBytes(total) });
  });
  setImportProgress({ stage: '解析文件', pct: 35, detail: '读取完成，正在解析…' });
  await nextTick();
  let entries = [];
  const txtSeparator = name.endsWith('.json') ? null : detectTxtSeparator(String(text || ''));
  if (name.endsWith('.json')) {
    let obj;
    try { obj = JSON.parse(String(text)); } catch (e) { throw new Error('JSON 解析失败：' + String((e as Error)?.message || e), { cause: e }); }
    await nextTick();
    const normalized = normalizeImportedEntries(obj);
    // chunked filter to keep UI responsive
    const chunk = 5000;
    for (let i = 0; i < normalized.length; i += chunk) {
      const part = normalized.slice(i, i + chunk);
      for (let j = 0; j < part.length; j++) {
        const e = part[j];
        if (e && e.source && String(e.source).trim().length > 0) entries.push(e);
      }
      const pct = 35 + (normalized.length ? (Math.min(i + chunk, normalized.length) / normalized.length * 45) : 45);
      setImportProgress({ stage: '解析文件', pct, detail: '正在解析条目：' + Math.min(i + chunk, normalized.length) + ' / ' + normalized.length });
      if (i + chunk < normalized.length) await nextTick();
    }
    // 保形导出：记录原始 JSON 文本与形态，词条按可用条目顺序重排 idx（与模板回填计数一致）
    entries.forEach((e: Record<string, unknown>, i: number) => { e.idx = i; });
    pendingJsonSkeleton = { text: String(text || ''), kind: Array.isArray(obj) ? 'json-array' : 'json-map' };
  } else if (txtSeparator) {
    // txt（<#> 或 |||）: 原文<分隔符>译文; <!> 注释行/无分隔符行/首段空行仅保留在模板中、不入条目,
    // IN-GAME DISPLAYED NAME 行入条目并标记 inGame（前缀留在模板中）;
    // existing translation = last non-empty slot; \# preserved literally.
    const body = String(text || '').replace(/^\uFEFF/, '');
    const eol = body.includes('\r\n') ? '\r\n' : '\n';
    const rawLines = body.split(/\r\n|\n|\r/);
    const tplLines: Array<{ kind: string; raw?: string; idx?: number; prefix?: string; segments?: string[]; hasSeparator?: boolean }> = [];
    const chunk = 5000;
    let idx = 0;
    for (let i = 0; i < rawLines.length; i += chunk) {
      const end = Math.min(i + chunk, rawLines.length);
      for (let k = i; k < end; k++) {
        const raw = String(rawLines[k] || '');
        const inGame = raw.startsWith(TXT_IN_GAME_PREFIX);
        if (!hasTxtEntryLine(raw, txtSeparator)) { tplLines.push({ kind: 'raw', raw }); continue; }
        const prefix = inGame ? TXT_IN_GAME_PREFIX : '';
        const segments = raw.slice(prefix.length).split(txtSeparator);
        const source = segments[0] || '';
        let target = undefined;
        for (let s = segments.length - 1; s >= 1; s--) { if (String(segments[s] || '').trim() !== '') { target = segments[s]; break; } }
        const entryIdx = idx++;
        tplLines.push({ kind: 'entry', idx: entryIdx, prefix, segments, hasSeparator: true });
        entries.push({ idx: entryIdx, source, ...(target !== undefined ? { target } : {}), ...(inGame ? { inGame: true } : {}) });
      }
      const pct = 35 + (rawLines.length ? (end / rawLines.length * 45) : 45);
      setImportProgress({ stage: '解析文件', pct, detail: '正在解析行：' + end + ' / ' + rawLines.length + '（有效条目 ' + entries.length + '）' });
      if (end < rawLines.length) await nextTick();
    }
    pendingRvpackerTemplate = { format: 'txt', separator: txtSeparator, eol, lines: tplLines };
  } else {
    // TXT: parse in chunks by lines
    const lines = String(text || '').split(/\r?\n/);
    const chunk = 5000;
    let idx = 0;
    for (let i = 0; i < lines.length; i += chunk) {
      const end = Math.min(i + chunk, lines.length);
      for (let k = i; k < end; k++) {
        const s = String(lines[k] || '').trim();
        if (!s) continue;
        const parts = s.split('|||');
        if (parts.length >= 2) entries.push({ idx: idx++, source: parts[0].trim(), target: parts.slice(1).join('|||').trim() });
        else {
          const tabParts = s.split('\t');
          if (tabParts.length >= 2) entries.push({ idx: idx++, source: tabParts[0].trim(), target: tabParts.slice(1).join('\t').trim() });
          else entries.push({ idx: idx++, source: s });
        }
      }
      const pct = 35 + (lines.length ? (end / lines.length * 45) : 45);
      setImportProgress({ stage: '解析文件', pct, detail: '正在解析行：' + end + ' / ' + lines.length + '（有效条目 ' + entries.length + '）' });
      if (end < lines.length) await nextTick();
    }
  }
  return entries;
}

async function submitImportPayload(payload: Record<string, unknown>) {
  setImportProgress({ stage: '提交任务', pct: 85, detail: '正在提交到后端（条目 ' + (payload.entries ? (payload.entries as { length?: number }).length || 0 : 0) + '）…' });
  const res = await api('/tasks', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
  if (!res || res.error) {
    const err = (res && res.error) ? res.error : '未知错误';
    throw new Error(err + ((res && res.id) ? (' (id=' + res.id + ')') : ''));
  }
  return res;
}

function termStatusHtml(stage: unknown, done: boolean, failed: boolean) {
  if (stage === 'terms') return '<span class="status-badge status-needs_retranslate">术语分析中</span> 正在提取/生成术语…';
  if (stage === 'ledger') return '<span class="status-badge">写入中</span> 术语分析已完成，正在写入账本/队列…';
  if (stage === 'file') return '<span class="status-badge">收尾中</span> 正在写入任务文件…';
  if (done) return '<span class="status-badge status-done">术语已就绪</span> 术语分析/导入已完成。';
  if (failed) return '<span class="status-badge status-failed">术语分析失败</span> 导入失败，可重试。';
  return '<span class="status-badge status-untranslated">术语待处理</span> 等待后端导入/术语分析…';
}

async function waitForImportCompletion(taskId: unknown, opts: unknown) {
  const timeoutMs = ((opts as { timeoutMs?: number } | null)?.timeoutMs) || 10 * 60 * 1000;
  const started = Date.now();
  let lastStage = 'started';
  while (Date.now() - started < timeoutMs) {
    if (state.importJob && state.importJob.taskId === taskId && state.importJob.failed) throw new Error(String(state.importJob.error || '导入失败'));
    if (state.importJob && state.importJob.taskId === taskId && state.importJob.done) return { ok: true };
    try {
      const tasks = await api('/tasks').catch(() => []);
      const t = Array.isArray(tasks) ? tasks.find(x => String(x.id) === String(taskId)) : null;
      if (t) {
        if (t.status === 'failed') throw new Error('后端导入失败（任务状态 failed）');
        if (t.status !== 'importing') return { ok: true, status: t.status, task: t };
        // poll progress for detail
        const p = await api('/tasks/' + encodeURIComponent(String(String(taskId))) + '/progress').catch(() => null);
        if (p && p.stage === 'importing' && p.data) {
          const d = p.data as Record<string, unknown>;
          const done = Number((d.done as number) || 0);
          const total = Number((d.total as number) || 0);
          const pct = total > 0 ? (90 + (done / total) * 9) : 92;
          lastStage = String(d.stage || lastStage);
          setImportProgress({ stage: '后端导入', pct, detail: '后端导入中：' + (d.stage || '处理中') + '（' + done + '/' + total + '）', termStatus: termStatusHtml(d.stage, false, false) });
        } else if (p && p.stage === 'imported') {
          return { ok: true, status: 'imported' };
        }
      }
    } catch (e) {
      // keep polling unless clearly failed
      if (String((e as { message?: unknown })?.message || '').includes('导入失败')) throw e;
    }
    await new Promise(r => setTimeout(r, 1200));
  }
  throw new Error('等待导入完成超时（可稍后在任务列表确认状态后手动运行）');
}

async function runTaskAfterImport(taskId: unknown) {
  // only call run when import is truly finished
  setImportProgress({ stage: '启动翻译', pct: 99, detail: '导入完成，正在启动翻译…', termStatus: termStatusHtml('done', true, false) });
  const r = await api('/tasks/' + encodeURIComponent(String(String(taskId))) + '/run', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ targetLang: 'zh-CN' }) });
  if (r && (r as Record<string, unknown>).error) throw new Error('启动翻译失败：' + (r as Record<string, unknown>).error + (((r as Record<string, unknown>).message) ? ('，' + (r as Record<string, unknown>).message) : ''));
  return r;
}

async function startImportFlow(file: File | null, existingPayload: Record<string, unknown> | null) {
  if (state.importJob && !state.importJob.done && !state.importJob.failed) {
    showToast('已有导入任务进行中，请等待完成', 'error');
    return;
  }
  const base = (document.getElementById('newTaskBase') as HTMLSelectElement).value;
  let payload: Record<string, unknown> | null = existingPayload;
  setImportBusy(true);
  state.importJob = { taskId: null, fileName: file ? file.name : (payload && payload.fileName) || '', payload: null, autoRun: false, skipTerm: false, done: false, failed: false, error: null };
  try {
    let entries;
    if (payload && Array.isArray(payload.entries)) {
      entries = payload.entries;
      setImportProgress({ title: '导入：' + (payload.fileName || '重试任务'), stage: '复用解析结果', pct: 80, detail: '复用上次解析结果（' + entries.length + ' 条），准备提交…', error: '', termStatus: termStatusHtml('', false, false), done: false, failed: false, showRetry: false });
    } else {
      entries = await parseFileToEntries(file as File);
      entries = entries.filter(e => e && e.source && String(e.source).trim().length > 0);
    }
    if (entries.length === 0) throw new Error('未解析到有效词条');
    // 基于基任务创建时后端先继承基任务术语再补跑一轮提取；全部已带译文时导入后自动开始翻译（无待译条目时为无操作）
    const allTarget = entries.every((e: Record<string, unknown>) => !!e.target);
    // 基于基任务但带新模板时同步告知后端强制重分析（不继承基任务术语行、只重新分析）
    const forceReanalyzeTerms = !!base && !!pendingRvpackerTemplate;
    const name = buildDefaultTaskNameWeb(file ? file.name : String((payload && payload.fileName) || 'import'));
    const rvpackerTemplate = pendingRvpackerTemplate || (payload && payload.rvpackerTemplate) || null;
    const rvpackerFormat = pendingRvpackerTemplate ? 'txt' : (payload && payload.format);
    pendingRvpackerTemplate = null;
    const jsonSkeleton = pendingJsonSkeleton;
    pendingJsonSkeleton = null;
    payload = { profile: 'default', entries, skipTermAnalysis: false, forceReanalyzeTerms, fileName: (file ? file.name : (payload && payload.fileName) || 'import.json'), name };
    if ((rvpackerFormat === 'txt' || rvpackerFormat === 'rvpacker-txt') && rvpackerTemplate) { payload.format = 'txt'; payload.rvpackerTemplate = rvpackerTemplate; }
    if (jsonSkeleton) { payload.jsonSkeleton = jsonSkeleton.text; payload.jsonKind = jsonSkeleton.kind; }
    if (base) payload.baseTaskId = base;
    state.importJob.payload = payload;
    state.importJob.skipTerm = false;
    state.importJob.autoRun = allTarget && !base; // 全部已译时导入后自动开始翻译；基于已有任务创建不自动开始，等用户手动点开始翻译
    setImportProgress({ stage: '提交任务', pct: 85, detail: '正在提交任务（' + entries.length + ' 条）…', termStatus: termStatusHtml('started', false, false) });
    const res = await submitImportPayload(payload);
    state.importJob.taskId = res.id;
    setImportProgress({ title: '导入：' + payload.fileName, stage: '后端导入', pct: 90, detail: '任务已创建（' + res.id + '），等待后端异步导入/术语分析…', termStatus: termStatusHtml('started', false, false), showRetry: false });
    showToast('任务 ' + res.id + ' 已创建，正在后台导入…', 'ok');
    await loadAll();
    // wait for backend import to finish (WS will also update panel)
    await waitForImportCompletion(res.id, { timeoutMs: 30 * 60 * 1000 });
    state.importJob.done = true;
    setImportProgress({ stage: '导入完成', pct: 100, detail: '后端导入完成（任务 ' + res.id + '）。' + (state.importJob.autoRun ? ' 将自动启动翻译。' : ' 请在任务列表点击该任务的「开始翻译」。'), termStatus: termStatusHtml('done', true, false), done: true, failed: false, showRetry: false });
    if (state.importJob.autoRun) {
      try {
        await runTaskAfterImport(res.id);
        showToast('任务 ' + res.id + ' 导入完成并已开始翻译', 'ok');
      } catch (e) {
        // import itself succeeded; run failed separately
        showToast((e as { message?: string })?.message ? (e as { message: string }).message : '启动翻译失败', 'error');
        setImportProgress({ stage: '导入完成', pct: 100, detail: '导入完成，但自动启动翻译失败：' + (((e as { message?: string })?.message) || e) + '。可在任务列表手动点击“开始翻译”。', termStatus: termStatusHtml('done', true, false), done: true, failed: false, showRetry: false });
      }
    } else {
      showToast('任务 ' + res.id + ' 导入完成，可在任务列表点击「开始翻译」', 'ok');
    }
    await loadAll();
  } catch (e) {
    const msg = (e as { message?: string })?.message ? (e as { message: string }).message : String(e);
    if (state.importJob) { state.importJob.failed = true; state.importJob.error = msg; }
    setImportProgress({ stage: '失败', pct: 100, detail: '导入失败。', error: msg, termStatus: termStatusHtml('error', false, true), failed: true, done: false, showRetry: true });
    showToast('导入失败：' + msg, 'error');
  } finally {
    setImportBusy(false);
  }
}

async function startZipImportFlow(file: File) {
  if (state.importJob && !state.importJob.done && !state.importJob.failed) {
    showToast('已有导入任务进行中，请等待完成', 'error');
    return;
  }
  const baseVal = (document.getElementById('newTaskBase') as HTMLSelectElement | null)?.value;
  setImportBusy(true);
  state.importJob = { taskId: null, fileName: file.name, payload: null, autoRun: false, skipTerm: false, zipReportHtml: '', done: false, failed: false, error: null };
  let zipReportHtml = '';
  try {
    setImportProgress({ title: '导入压缩包：' + file.name, stage: '上传压缩包', pct: 10, detail: '正在上传并解析 ' + formatBytes(file.size) + '…', error: '', termStatus: '', done: false, failed: false, showRetry: false });
    const token = await ensureAuth();
    const fd = new FormData();
    // 字段先于文件追加：部分 multipart 解析路径只收录文件之前的字段（后端已用 parts() 全量收集，这里保持顺序无关的双保险）
    if (baseVal) fd.append('baseTaskId', baseVal);
    fd.append('file', file);
    const r = await fetch('/tasks/import-zip', { method: 'POST', headers: token ? { Authorization: 'Bearer ' + token } : {}, body: fd });
    const body = (await r.json().catch(() => ({}))) as Record<string, unknown>;
    if (!r.ok) throw new Error(String(body.message || body.error || (r.status + ' ' + r.statusText)));
    const report = (body.report ?? {}) as { files?: Array<{ name: string; status: string; reason?: string; entries?: number }>; totalEntries?: number };
    const taskId = body.id != null ? String(body.id) : '';
    const reportFiles = report.files ?? [];
    const importedFiles = reportFiles.filter((f) => f.status === 'imported');
    const failedFiles = reportFiles.filter((f) => f.status !== 'imported');
    // 失败/跳过文件用 status-failed 红色徽标标红（detail 为 textContent 不能着色，清单放 termStatus 的 innerHTML）
    zipReportHtml = [
      ...importedFiles.map((f) => '<span class="status-badge status-done">已导入</span> ' + esc(f.name) + (f.entries ? '（' + f.entries + ' 条）' : '')),
      ...failedFiles.map((f) => '<span class="status-badge status-failed">跳过/失败</span> ' + esc(f.name) + '：' + esc(f.reason || f.status || '未导入')),
    ].join('<br>');
    // 先登记报告 HTML 再登记 taskId，避免 WS task-imported 先到时拿不到清单
    if (state.importJob) { state.importJob.zipReportHtml = zipReportHtml; if (taskId) state.importJob.taskId = taskId; }
    const summary = '任务 ' + taskId + ' 已创建，共 ' + (report.totalEntries ?? 0) + ' 条；导入 ' + importedFiles.length + ' 个文件，跳过/失败 ' + failedFiles.length + ' 个文件。';
    setImportProgress({ stage: '后端导入', pct: 90, done: false, failed: false, detail: summary + ' 等待后端导入/术语分析完成…', termStatus: zipReportHtml ? '<span class="status-badge">压缩包清单</span><br>' + zipReportHtml : '' });
    showToast('压缩包已提交：' + (report.totalEntries ?? 0) + ' 条词条，等待导入完成…', 'ok');
    scheduleLoadAll();
    if (taskId) await waitForImportCompletion(taskId, { timeoutMs: 30 * 60 * 1000 });
    const wsToasted = !!(state.importJob && state.importJob.wsImported);
    if (state.importJob) state.importJob.done = true;
    setImportProgress({
      stage: '导入完成', pct: 100, done: true, failed: false,
      detail: summary + ' 后端导入完成，请在任务列表点击该任务的「开始翻译」。',
      termStatus: '<span class="status-badge status-done">导入完成</span> ' + esc(failedFiles.length ? (String(failedFiles.length) + ' 个文件跳过/失败（红色标识见下方清单），跳过文件将在导出时按原路径完整还原。') : '全部文件已导入。') + (zipReportHtml ? '<br>' + zipReportHtml : ''),
    });
    if (!wsToasted) showToast('压缩包导入完成：任务 ' + taskId + (failedFiles.length ? '（' + failedFiles.length + ' 个文件跳过/失败）' : ''), 'ok');
    scheduleLoadAll();
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (state.importJob) { state.importJob.failed = true; state.importJob.error = msg; }
    setImportProgress({ stage: '导入失败', pct: 100, failed: true, done: false, error: msg, detail: '压缩包导入失败。', termStatus: zipReportHtml ? '<span class="status-badge status-failed">部分文件跳过/失败</span><br>' + zipReportHtml : termStatusHtml('error', false, true), showRetry: false });
    showToast('压缩包导入失败：' + msg, 'error');
  } finally {
    setImportBusy(false);
  }
}

document.getElementById('importFileBtn')!.addEventListener('click', async () => {
  const input = document.getElementById('importFileInput')!;
  const file = input.files && input.files[0];
  if (!file) { alert('请选择文件'); return; }
  if (extLower(file.name).endsWith('.zip')) { await startZipImportFlow(file); return; }
  await startImportFlow(file, null);
});
const _importRetry = document.getElementById('importRetryBtn')!;
if (_importRetry) _importRetry.addEventListener('click', async () => {
  if (!state.importJob || !state.importJob.payload) { showToast('没有可重试的导入任务', 'error'); return; }
  // retry by resubmitting the same payload; new task id will be created
  const payload = JSON.parse(JSON.stringify(state.importJob.payload));
  // refresh name timestamp to avoid duplicate-id conflict
  payload.name = buildDefaultTaskNameWeb(String(payload.fileName || 'import'));
  await startImportFlow(null, payload as Record<string, unknown>);
});
const _importDismiss = document.getElementById('importDismissBtn')!;
if (_importDismiss) _importDismiss.addEventListener('click', () => { showImportPanel(false); if (state.importJob) { state.importJob.dismissed = true; if (state.importJob.done || state.importJob.failed) state.importJob = null; } });
document.getElementById('refreshBtn')!.addEventListener('click', loadAll);

document.getElementById('proxyEditBtn')!.addEventListener('click', () => {
  state.proxyEditing = !state.proxyEditing;
  const btn = document.getElementById('proxyEditBtn')!;
  if (btn) btn.textContent = state.proxyEditing ? '取消编辑' : '编辑';
  loadProxy();
});

const _proxySaveBtn = document.getElementById('proxySaveSettingsBtn')!;
if (_proxySaveBtn) _proxySaveBtn.addEventListener('click', async () => {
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
  const _proxyNums = [pingIntervalMs, maxProxyRetries, maxActive, thresholds.pingDegraded, thresholds.pingUnhealthy, thresholds.pingRemove, thresholds.subscriptionFailRemove];
  if (_proxyNums.some((v) => !Number.isFinite(v))) { showToast('代理参数必须是数字', 'error'); return; }
  try {
    const r = await api('/proxy/settings', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ refreshIntervalMs, pingIntervalMs, maxProxyRetries, thresholds, maxActive, pickStrategy }) });
    if (r.error) throw new Error(r.error);
    showToast('设置已保存，下次开始翻译时生效', 'ok');
  } catch (e) { showToast('保存失败：' + (e instanceof Error ? (e as { message?: string })?.message : String(e)), 'error'); }
  state.proxyEditing = false;
  const eb = document.getElementById('proxyEditBtn')!;
  if (eb) eb.textContent = '编辑';
  await loadProxy();
});

document.getElementById('entryConcurrencySaveBtn')?.addEventListener('click', async () => {
  const v = Number(document.getElementById('entryConcurrency')?.value);
  if (!Number.isFinite(v) || v < 1) { showToast('全局并发数必须是数字', 'error'); return; }
  const r = await api('/settings/entry-concurrency', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ value: v }) }).catch(() => null);
  if (r && r.ok) showToast('全局并发数已保存：' + r.value + '（下次开始翻译时生效）', 'ok'); else showToast('保存失败', 'error');
});
const _artSave = document.getElementById('artifactRetentionSaveBtn')!;
if (_artSave) _artSave.addEventListener('click', async () => {
  const n = Number(document.getElementById('artifactRetentionDays')!.value);
  if (!Number.isFinite(n) || n < 1) { showToast('产物保留期必须是数字（天）', 'error'); return; }
  await api('/settings/artifacts', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ retentionDays: n }) }).catch(() => {});
  showToast('产物保留期已保存', 'ok');
  loadArtifacts();
});
const _logSave = document.getElementById('logRetentionSaveBtn')!;
if (_logSave) _logSave.addEventListener('click', async () => {
  const n = Number(document.getElementById('logRetentionDays')!.value);
  if (!Number.isFinite(n) || n < 1) { showToast('日志保留期必须是数字（天）', 'error'); return; }
  await api('/settings/logs', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ retentionDays: n }) }).catch(() => {});
  showToast('日志保留期已保存', 'ok');
});
const _logLevelSel = document.getElementById('logLevelSelect');
_logLevelSel?.addEventListener('change', async () => {
  const level = (_logLevelSel as HTMLSelectElement).value;
  const r = await api('/settings/log-level', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ level }) }).catch(() => null);
  if (r && r.ok) showToast('日志等级已切换为：' + r.level + (r.level === 'debug' ? '（开发模式：每个操作均记录）' : r.level === 'info' ? '（生产默认：仅记重要日志，轻量化）' : ''), 'ok');
  else showToast('保存失败', 'error');
});
const _logRefresh = document.getElementById('logRefreshBtn')!;
if (_logRefresh) _logRefresh.addEventListener('click', async () => {
  await api('/logs/refresh', { method: 'POST' }).catch(() => {});
  state.pageState.logs = 1;
  loadLogs();
});
const _logLoad = document.getElementById('logLoadBtn')!;
if (_logLoad) _logLoad.addEventListener('click', () => { state.pageState.logs = 1; loadLogs(); });
const _logDate = document.getElementById('logDate')!;
if (_logDate) _logDate.addEventListener('change', () => { state.pageState.logs = 1; loadLogs(); });
const _logSearch = document.getElementById('logSearch')!;
if (_logSearch) {
  const savedSearch = localStorage.getItem('logSearch');
  if (savedSearch) (_logSearch as HTMLInputElement).value = savedSearch;
  _logSearch.addEventListener('change', () => { try { localStorage.setItem('logSearch', (_logSearch as HTMLInputElement).value); } catch (_) {} state.pageState.logs = 1; loadLogs(); });
  _logSearch.addEventListener('keydown', (e) => { if (e.key === 'Enter') { try { localStorage.setItem('logSearch', (_logSearch as HTMLInputElement).value); } catch (_) {} state.pageState.logs = 1; loadLogs(); } });
}
const _logLevel = document.getElementById('logLevel') as HTMLSelectElement | null;
if (_logLevel) {
  const savedLevel = localStorage.getItem('logLevel');
  if (savedLevel) _logLevel.value = savedLevel;
  _logLevel.addEventListener('change', () => { try { localStorage.setItem('logLevel', _logLevel.value); } catch (_) {} state.pageState.logs = 1; loadLogs(); });
}
const _logRealtime = document.getElementById('logRealtime')!;
if (_logRealtime) _logRealtime.addEventListener('change', () => {
  stopLogsRealtime();
  if (_logRealtime.checked) {
    state.pageState.logs = 1;
    loadLogs();
    logsRealtimeTimer = setInterval(() => { if (logsRealtimeOn()) loadLogs(); else stopLogsRealtime(); }, 3000);
  } else {
    loadLogs();
  }
});
const _logPageSize = document.getElementById('logPageSize')!;
if (_logPageSize) _logPageSize.addEventListener('change', () => {
  state.logsPageSize = Number(_logPageSize.value) || 20;
  state.pageState.logs = 1;
  loadLogs();
});

// WebSocket 实时推送：接收 progress 消息并刷新视图
(async () => {
  const wsProto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  async function fetchWsTicket() {
    try {
      const _tok = await ensureAuth();
      const r = await api('/auth/ws-ticket', { method: 'POST', headers: _tok ? { Authorization: 'Bearer ' + _tok } : {} });
      return (r && r.ticket) ? String(r.ticket) : '';
    } catch (_) { return ''; }
  }
  async function connectWs() {
    let opened = false;
    let retried = false;
    try {
      const _wsTicket = await fetchWsTicket();
      const wsUrl = wsProto + '//' + location.host + '/ws' + (_wsTicket ? ('?ticket=' + encodeURIComponent(String(_wsTicket))) : '');
      const ws = new WebSocket(wsUrl);
      ws.onopen = () => {
        opened = true;
        state.wsConnected = true;
        const banner = document.getElementById('wsBanner')!;
        if (banner) banner.style.display = 'none';
      };
      ws.onmessage = (ev) => {
        try {
          const msg = JSON.parse(ev.data);
          if (msg.type === 'progress') {
            scheduleLoadAll();
          } else if (msg.type === 'task-progress') {
            // 兼容旧字段：若后端仍广播 task-progress，显示简单进度（仅导入进行中才更新面板；导入完成后的翻译进度不得再弹出导入面板）
            if (state.importJob && !state.importJob.done && !state.importJob.failed && !state.importJob.dismissed && msg.id && String(msg.id) === String(state.importJob.taskId)) {
              const done = Number(msg.done || 0);
              const total = Number(msg.total || 0);
              const pct = total > 0 ? (90 + (done / total) * 9) : 92;
              setImportProgress({ stage: '后端导入', pct, detail: '后端导入中：' + done + '/' + total, termStatus: termStatusHtml('ledger', false, false) });
            }
            scheduleLoadAll();
          } else if (msg.type === 'task-import-progress') {
            // 后端合同：{type:'task-import-progress', id, stage, done, total}
            if (state.importJob && !state.importJob.done && !state.importJob.failed && !state.importJob.dismissed && msg.id && String(msg.id) === String(state.importJob.taskId)) {
              const done = Number(msg.done || 0);
              const total = Number(msg.total || 0);
              const stage = msg.stage || '处理中';
              const pct = total > 0 ? (90 + (done / total) * 9) : (stage === 'started' ? 90 : 92);
              const label = importStageZh(stage);
              const termHtml = termStatusHtml(stage, false, false);
              setImportProgress({
                title: '导入：' + (state.importJob.fileName || msg.id),
                stage: '后端导入',
                pct,
                detail: '后端导入中：' + label + '（' + done + '/' + total + '）',
                termStatus: termHtml,
                failed: false,
                done: false,
              });
            } else {
              // 非当前导入任务也给轻提示（不打断）
              if (msg.id && msg.stage) {
                // no-op: list refresh below will show status
              }
            }
            // 进度 tick 只刷新导入面板，不重建任务列表（避免导入中反复清空列表闪烁）；完成时由 task-imported 一次性刷新
          } else if (msg.type === 'task-done') {
            if (state.notifyTaskId && String(msg.id) === String(state.notifyTaskId)) {
              const kindLabel = state.notifyKind === '重试' ? '重试' : '重译';
              state.notifyTaskId = null; state.notifyKind = '';
              showToast('任务 ' + String(msg.id ?? '') + ' ' + kindLabel + '完成，可在重译/复核页查看最新版本', 'ok');
            } else {
              showToast('任务 ' + String(msg.id ?? '') + ' 翻译完成', 'ok');
            }
            scheduleLoadAll();
          } else if (msg.type === 'task-failed') {
            if (state.notifyTaskId && String(msg.id) === String(state.notifyTaskId)) {
              const kindLabel = state.notifyKind === '重试' ? '重试' : '重译';
              state.notifyTaskId = null; state.notifyKind = '';
              showToast('任务 ' + String(msg.id ?? '') + ' ' + kindLabel + '失败：' + String(msg.error ?? ''), 'error');
            } else {
              showToast('任务 ' + String(msg.id ?? '') + ' 翻译失败：' + String(msg.error ?? ''), 'error');
            }
            scheduleLoadAll();
          } else if (msg.type === 'task-imported') {
            if (state.importJob && !state.importJob.done && !state.importJob.wsImported && msg.id && String(msg.id) === String(state.importJob.taskId)) {
              // 仅更新可见状态；完成收尾/自动启动由 startImportFlow 统一处理，避免重复 toast/重复 run
              state.importJob.wsImported = true;
              const terms = (msg.terms != null) ? msg.terms : null;
              const termMsg = (terms === 0)
                ? '术语分析完成（0 条候选；纯中文源可能无候选，属预期）'
                : (terms != null ? ('术语分析完成（候选 ' + terms + ' 条）') : '术语分析完成');
              const v = (msg as { validation?: { checked?: number; passed?: number; needsRetranslate?: number; existingNeedsRetranslate?: number; releasedZeroCandidate?: number; currentNeedsRetranslate?: number; pendingSelection?: number; untranslatedRemaining?: number; byCheck?: Record<string, number>; byDisposition?: { toNoTranslation?: number; toKeptOriginal?: number } } }).validation;
              const vErr = (msg as { validationError?: unknown }).validationError;
              const checkText = formatCheckCounts(v?.byCheck);
              const validationMsg = v
                ? '；自动质量校验完成：通过 ' + (v.passed ?? 0) + '/' + (v.checked ?? 0) + ' 条，新置为需重译 ' + (v.needsRetranslate ?? 0) + ' 条'
                  + ((v.existingNeedsRetranslate ?? 0) > 0 ? '；复检仍未过 ' + (v.existingNeedsRetranslate ?? 0) + ' 条' : '')
                  + ((v.releasedZeroCandidate ?? 0) > 0 ? '；无候选待选择转需重译 ' + (v.releasedZeroCandidate ?? 0) + ' 条' : '')
                  + (checkText ? '；未过检查项（同一条可能多项失败）：' + esc(checkText) : '')
                  + (((v.byDisposition?.toNoTranslation ?? 0) + (v.byDisposition?.toKeptOriginal ?? 0)) > 0 ? '；翻译完成条目改判：无需翻译 ' + (v.byDisposition?.toNoTranslation ?? 0) + ' 条、保留原文 ' + (v.byDisposition?.toKeptOriginal ?? 0) + ' 条' : '')
                : (vErr ? '；自动质量校验失败（' + esc(String(vErr)) + '），任务数据已导入，请手动全量校验' : '');
              setImportProgress({
                stage: '导入完成',
                pct: 100,
                detail: '后端导入完成（任务 ' + msg.id + '）。' + (state.importJob.autoRun ? ' 正在启动翻译…' : ' 请在任务列表点击该任务的「开始翻译」。'),
                termStatus: '<span class="status-badge status-done">术语已就绪</span> ' + esc(termMsg) + (msg.noTranslation ? ('；无需翻译 ' + msg.noTranslation + ' 条') : '') + validationMsg + (typeof state.importJob?.zipReportHtml === 'string' && state.importJob.zipReportHtml ? '<br>' + state.importJob.zipReportHtml : ''),
                done: true,
                failed: false,
                showRetry: false,
              });
              if (typeof state.importJob?.zipReportHtml === 'string' && state.importJob.zipReportHtml) {
                showToast('压缩包导入完成：任务 ' + String(msg.id ?? ''), 'ok');
              }
            }
            scheduleLoadAll();
          } else if (msg.type === 'validate-done') {
            // 手动全量校验后台任务结束通知：停留在复核页时由轮询收尾提示，此处只补切页场景并刷新列表
            if (currentRoute() !== 'review') {
              if (msg.status === 'done') showToast('全量校验完成：任务 ' + String(msg.taskId ?? ''), 'ok');
              else if (msg.status === 'cancelled') showToast('全量校验已取消：任务 ' + String(msg.taskId ?? ''), 'error');
              else if (msg.error) showToast('全量校验失败：' + String(msg.error), 'error');
            }
            scheduleLoadAll();
          } else if (msg.type === 'task-import-error') {
            if (state.importJob && !state.importJob.done && msg.id && String(msg.id) === String(state.importJob.taskId)) {
              // 标记失败供轮询/主流程感知；UI 立即反馈
              state.importJob.failed = true;
              state.importJob.error = msg.error || '导入失败';
              setImportProgress({
                stage: '失败',
                pct: 100,
                detail: '后端导入失败。',
                error: String(msg.error || '未知错误'),
                termStatus: termStatusHtml('import-error', false, true),
                failed: true,
                done: false,
                showRetry: true,
              });
            }
            scheduleLoadAll();
          } else if (msg.type === 'glossary-retranslate-done') {
            const skipped = Number(msg.skippedManual) || 0;
            showToast('已标记 ' + (msg.count ?? 0) + ' 条受影响词条需重译（术语：' + (msg.term || '') + '）' + (skipped > 0 ? `；跳过 ${skipped} 条人工词条` : ''), 'ok');
          } else if (msg.type === 'task-term-done') {
            // t3 合同：task-term-done (含 terms=0; 纯中文源 candidates 为 0 系用户拍板不做CJK提取)
            if (state.importJob && !state.importJob.done && !state.importJob.failed && !state.importJob.dismissed && msg.id && String(msg.id) === String(state.importJob.taskId)) {
              const terms = (msg.terms != null) ? Number(msg.terms) : null;
              const note = (terms === 0)
                ? '术语生成完成：0 条候选（纯中文源候选为 0 属预期，不做 CJK 提取）'
                : ('术语生成完成：' + terms + ' 条');
              setImportProgress({ termStatus: '<span class="status-badge status-done">术语完成</span> ' + esc(note) });
            }
            showToast('术语分析完成' + (msg.id ? ('：' + msg.id) : '') + ((msg.terms != null) ? ('（' + msg.terms + ' 条）') : ''), 'ok');
            // 导入中的术语完成不重建列表（task-imported 时统一刷新一次）；手动重分析则立即刷新
            if (!(state.importJob && !state.importJob.done && !state.importJob.failed && !state.importJob.dismissed && msg.id && String(msg.id) === String(state.importJob.taskId))) scheduleLoadAll();
          } else if (msg.type === 'task-term-error') {
            if (state.importJob && !state.importJob.done && !state.importJob.failed && !state.importJob.dismissed && msg.id && String(msg.id) === String(state.importJob.taskId)) {
              const err = msg.error || msg.message || '术语分析失败';
              setImportProgress({ termStatus: '<span class="status-badge status-failed">术语失败</span> ' + esc(String(err)) });
            }
            showToast('术语分析失败：' + (msg.error || msg.message || '未知错误'), 'error');
            scheduleLoadAll();
          } else if (msg.type === 'task-created' || msg.type === 'task-deleted' || msg.type.startsWith('task-')) {
            scheduleLoadAll();
          }
        } catch {}
      };
      ws.onclose = () => {
        state.wsConnected = false;
        // 断线/漏事件时提示刷新，避免静默不同步；自动重连并用最新 token
        const banner = document.getElementById('wsBanner')!;
        if (banner) banner.style.display = 'block';
        // 若从未成功握手就断开，token 可能已失效/被服务端清空；清掉以便下次 ensureAuth 重新登录
        if (!opened) { try { setToken(''); } catch {} }
        if (!opened && !retried) { retried = true; setTimeout(connectWs, 0); return; }
        setTimeout(connectWs, 3000);
      };
      ws.onerror = () => { /* onclose will handle reconnect */ };
    } catch {
      setTimeout(connectWs, 3000);
    }
  }
})();


scheduleLoadAll();
// 任务页轮询兜底：WS 未连接（断线/未握手）时，每 4 秒仅在任务页可见、页面未隐藏且有运行中/导入中任务时拉列表；
// WS 正常时由 progress 定时推送驱动 loadAll，此处跳过避免双重请求。
setInterval(() => {
  if (state.wsConnected) return;
  if (document.hidden) return;
  if (currentRoute() !== 'tasks') return;
  if (!state.hasActiveTasks) return;
  loadTasks();
}, 4000);
// 仅作兜底（WS 断线/漏事件时），避免频繁全量重建 DOM 影响编辑
export { loadAll, scheduleLoadAll, loadTasks };
export { waitForImportCompletion };
