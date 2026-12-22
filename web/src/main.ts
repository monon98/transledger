import { pageSizeFor } from './state';
import { esc, formatBytes, importStageZh, formatCheckCounts } from './utils';
import { state } from './state';
import { api } from './api';
import { ApiError, assertApiSuccess } from './api-error';
import { RecurringPoller } from './async-lifecycle';
import { authToken, isAuthLost } from './auth';
import { showToast, pager } from './ui';
import { initTargetLangSelect } from './target-lang';
import { initImportFlow, setImportProgress, termStatusHtml, waitForImportCompletion } from './import-flow';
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
    if (r === 'proxy') loadProxy();
    else if (r === 'audit') loadAudit();
    else if (r === 'nodes') loadNodes();
  }
  if (r === 'tasks') {
    if (ctxReady) tasksPage.enterTasks(ctx);
  } else {
    tasksPage.leaveTasks();
  }
  if (r === 'terms') {
    if (ctxReady) glossaryPage.enterGlossary(ctx);
  } else {
    glossaryPage.leaveGlossary();
  }
  if (r === 'logs') {
    if (ctxReady) logsPage.enterLogs(ctx);
  } else {
    logsPage.leaveLogs();
  }
  if (r !== 'audit') { try { auditPage.stopAuditRealtime(); } catch (_) {} }
  if (r === 'retranslate') {
    if (ctxReady) retranslatePage.enterRetranslate(ctx);
  } else {
    retranslatePage.leaveRetranslate();
  }
  if (r === 'artifacts') {
    if (ctxReady) artifactsPage.enterArtifacts(ctx);
  } else if (ctxReady) {
    artifactsPage.leaveArtifacts();
  }
  if (r === 'review') {
    if (ctxReady) reviewPage.enterReview(ctx);
  } else {
    reviewPage.leaveReview();
  }
}
let lastRoute: string | null = null;
let ctxReady = false;

window.addEventListener('hashchange', renderRoute);
renderRoute();

let ctx!: AppContext;
function loadNodes() { return nodesPage.loadNodes(ctx); }
function loadTasks(force: unknown = undefined) { return tasksPage.loadTasks(ctx, force); }
function loadGlossary() { return glossaryPage.loadGlossary(ctx); }
function loadAudit() { return auditPage.loadAudit(ctx); }
function loadProxy() { return proxyPage.loadProxy(ctx); }
function loadReview(taskId?: unknown) { return reviewPage.loadReview(ctx, taskId); }
function loadRetranslate(taskId?: unknown) { return retranslatePage.loadRetranslate(ctx, taskId); }
function loadArtifacts() { return artifactsPage.loadArtifacts(ctx); }




document.getElementById('rtLoadBtn')!.addEventListener('click', () => { state.pageState.retranslate = 1; loadRetranslate(); });
// init task select on first show
// add rtTaskSelect change handler
document.getElementById('rtTaskSelect')!.addEventListener('change', () => { state.pageState.retranslate = 1; loadRetranslate(); });

async function loadAll() {
  if (isAuthLost()) return;
  if (state.loadAllRunning) { state.loadAllQueued = true; return; }
  state.loadAllRunning = true;
  try {
    // 翻译节点/产物管理/重译管理仅在激活时刷新，后台轮询不请求隐藏页面数据。
    const nodesRefresh = currentRoute() === 'nodes' ? loadNodes() : Promise.resolve();
    const artifactsRefresh = currentRoute() === 'artifacts' ? artifactsPage.loadArtifacts(ctx, { background: true }) : Promise.resolve();
    if (currentRoute() === 'retranslate') retranslatePage.scheduleRetranslateRefresh();
    if (currentRoute() === 'review') reviewPage.scheduleReviewRefresh();
    if (currentRoute() === 'terms') glossaryPage.scheduleGlossaryRefresh();
    const tasksRefresh = currentRoute() === 'tasks' ? loadTasks() : Promise.resolve();
    await Promise.all([nodesRefresh, artifactsRefresh, tasksRefresh, loadProxy()]);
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
  loadProxy,
  loadReview,
  loadRetranslate,
  loadArtifacts,
  loadAll,
  scheduleLoadAll,
};

initTargetLangSelect();
glossaryPage.initGlossaryHandlers(ctx);
proxyPage.initProxyHandlers(ctx);
nodesPage.initNodesHandlers(ctx);
tasksPage.initTasksHandlers(ctx);
logsPage.initLogsHandlers(ctx);
auditPage.initAuditHandlers(ctx);
artifactsPage.initArtifactsHandlers(ctx);
ctxReady = true;
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && currentRoute() === 'terms') glossaryPage.scheduleGlossaryRefresh(0);
});
if (currentRoute() === 'audit') loadAudit();
else if (currentRoute() === 'logs') logsPage.enterLogs(ctx);
else if (currentRoute() === 'nodes') loadNodes();
else if (currentRoute() === 'artifacts') artifactsPage.enterArtifacts(ctx);
else if (currentRoute() === 'retranslate') retranslatePage.enterRetranslate(ctx);
else if (currentRoute() === 'review') reviewPage.enterReview(ctx);
else if (currentRoute() === 'terms') glossaryPage.enterGlossary(ctx);
else if (currentRoute() === 'tasks') tasksPage.enterTasks(ctx);

document.getElementById('createTaskBtn')!.addEventListener('click', async () => {
  try {
    const res = assertApiSuccess(await api('/tasks', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ profile: 'default', entries: [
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
    ] }) }));
    if (!res || res.id === undefined || res.id === null || res.id === '') {
      throw new ApiError('创建任务响应缺少 id', { code: 'invalid_response', payload: res });
    }
    showToast('任务 ' + res.id + ' 已创建，确认术语后点击「开始翻译」', 'ok');
  } catch (e) {
    const message = e instanceof Error && e.message ? e.message : String(e || '未知错误');
    showToast('创建任务失败：' + message, 'error');
  } finally {
    scheduleLoadAll();
  }
});


initImportFlow({ loadAll, scheduleLoadAll });

document.getElementById('refreshBtn')!.addEventListener('click', loadAll);

// WebSocket 实时推送：接收 progress 消息并刷新视图
(async () => {
  const wsProto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  async function fetchWsTicket() {
    if (isAuthLost()) return '';
    try {
      const _tok = authToken;
      const r = await api('/auth/ws-ticket', { method: 'POST', headers: _tok ? { Authorization: 'Bearer ' + _tok } : {} });
      return (r && r.ticket) ? String(r.ticket) : '';
    } catch (_) { return ''; }
  }
  async function connectWs() {
    if (isAuthLost()) return;
    let opened = false;
    let retried = false;
    try {
      const _wsTicket = await fetchWsTicket();
      if (isAuthLost()) return;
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
              showToast('任务 ' + String(msg.id ?? '') + ' ' + kindLabel + '完成，可在重译管理或翻译审校页查看最新版本', 'ok');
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
                ? '；自动质量校验完成：通过 ' + (v.passed ?? 0) + '/' + (v.checked ?? 0) + ' 条，新设为需重译 ' + (v.needsRetranslate ?? 0) + ' 条'
                  + ((v.existingNeedsRetranslate ?? 0) > 0 ? '；复检仍未过 ' + (v.existingNeedsRetranslate ?? 0) + ' 条' : '')
                  + ((v.releasedZeroCandidate ?? 0) > 0 ? '；无候选的待选择词条改为需重译 ' + (v.releasedZeroCandidate ?? 0) + ' 条' : '')
                  + (checkText ? '；未过检查项（同一条可能多项失败）：' + esc(checkText) : '')
                  + (((v.byDisposition?.toNoTranslation ?? 0) + (v.byDisposition?.toKeptOriginal ?? 0)) > 0 ? '；翻译完成词条改判：无需翻译 ' + (v.byDisposition?.toNoTranslation ?? 0) + ' 条、保留原文 ' + (v.byDisposition?.toKeptOriginal ?? 0) + ' 条' : '')
                : (vErr ? '；自动质量校验失败（' + esc(String(vErr)) + '），任务数据已导入，请在翻译审校页执行全量校验' : '');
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
            // 手动全量校验后台任务结束通知：停留在审校页时由轮询收尾提示，此处只补切页场景并刷新列表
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
            showToast('已将 ' + (msg.count ?? 0) + ' 条受影响词条设为需重译（术语：' + (msg.term || '') + '）' + (skipped > 0 ? `；跳过 ${skipped} 条人工词条` : ''), 'ok');
            scheduleLoadAll();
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
        // 断线/漏事件时提示刷新，避免静默不同步；令牌失效由 401 处理（清令牌并回登录页）
        const banner = document.getElementById('wsBanner')!;
        if (banner) banner.style.display = 'block';
        if (isAuthLost()) return;
        if (!opened && !retried) { retried = true; setTimeout(connectWs, 0); return; }
        setTimeout(connectWs, 3000);
      };
      ws.onerror = () => { /* onclose will handle reconnect */ };
    } catch {
      if (isAuthLost()) return;
      setTimeout(connectWs, 3000);
    }
  }
  connectWs();
})();


scheduleLoadAll();
// 任务页轮询兜底：仅 WS 断开、页面可见且存在导入/运行中任务时拉列表；
// 上一次请求完成后才安排下一次，慢请求不会因固定间隔而重叠。
const tasksFallbackPoller = new RecurringPoller({
  intervalMs: 4000,
  shouldPoll: () => !isAuthLost() && !state.wsConnected && !document.hidden && currentRoute() === 'tasks' && state.hasActiveTasks,
  poll: () => loadTasks(),
});
tasksFallbackPoller.start();
// 仅作兜底（WS 断线/漏事件时），避免频繁全量重建 DOM 影响编辑
export { loadAll, scheduleLoadAll, loadTasks };
export { waitForImportCompletion };
