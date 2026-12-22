import { state } from './state';
import { esc, formatBytes } from './utils';
import { api, apiResponseError } from './api';
import { ApiError, assertApiSuccess } from './api-error';
import { authToken, notifyUnauthorized, setToken } from './auth';
import { showToast } from './ui';

export interface ImportFlowDeps {
  loadAll: () => Promise<unknown>;
  scheduleLoadAll: (delay?: number) => unknown;
}

let flowDeps!: ImportFlowDeps;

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
export function setImportProgress(opts: { title?: unknown; stage?: unknown; pct?: unknown; detail?: unknown; error?: unknown; termStatus?: unknown; done?: unknown; failed?: unknown; showRetry?: unknown }) {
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
      setImportProgress({ stage: '解析文件', pct, detail: '正在解析词条：' + Math.min(i + chunk, normalized.length) + ' / ' + normalized.length });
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
      setImportProgress({ stage: '解析文件', pct, detail: '正在解析行：' + end + ' / ' + rawLines.length + '（有效词条 ' + entries.length + '）' });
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
      setImportProgress({ stage: '解析文件', pct, detail: '正在解析行：' + end + ' / ' + lines.length + '（有效词条 ' + entries.length + '）' });
      if (end < lines.length) await nextTick();
    }
  }
  return entries;
}

async function submitImportPayload(payload: Record<string, unknown>) {
  setImportProgress({ stage: '提交任务', pct: 85, detail: '正在提交到后端（词条 ' + (payload.entries ? (payload.entries as { length?: number }).length || 0 : 0) + '）…' });
  const res = await api('/tasks', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
  try {
    return assertApiSuccess(res);
  } catch (e) {
    if (e instanceof ApiError && res && res.id) {
      throw new ApiError(e.message + ' (id=' + String(res.id) + ')', {
        status: e.status, code: e.code, detail: e.detail, payload: res, cause: e,
      });
    }
    throw e;
  }
}

export function termStatusHtml(stage: unknown, done: boolean, failed: boolean) {
  if (stage === 'terms') return '<span class="status-badge status-needs_retranslate">术语分析中</span> 正在提取/生成术语…';
  if (stage === 'ledger') return '<span class="status-badge">写入中</span> 术语分析已完成，正在写入账本/队列…';
  if (stage === 'file') return '<span class="status-badge">收尾中</span> 正在写入任务文件…';
  if (done) return '<span class="status-badge status-done">术语已就绪</span> 术语分析/导入已完成。';
  if (failed) return '<span class="status-badge status-failed">术语分析失败</span> 导入失败，可重试。';
  return '<span class="status-badge status-untranslated">术语待处理</span> 等待后端导入/术语分析…';
}

export async function waitForImportCompletion(taskId: unknown, opts: unknown) {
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
  throw new Error('等待导入完成超时（可稍后在任务列表确认状态后自行开始翻译）');
}

async function runTaskAfterImport(taskId: unknown) {
  // only call run when import is truly finished
  setImportProgress({ stage: '启动翻译', pct: 99, detail: '导入完成，正在启动翻译…', termStatus: termStatusHtml('done', true, false) });
  const r = await api('/tasks/' + encodeURIComponent(String(String(taskId))) + '/run', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({}) });
  try {
    return assertApiSuccess(r);
  } catch (e) {
    const message = e instanceof Error && e.message ? e.message : '操作失败';
    throw new ApiError('启动翻译失败：' + message, { code: e instanceof ApiError ? e.code : '', cause: e });
  }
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
    // 基于基任务创建时后端先继承基任务术语再补跑一轮提取；全部已带译文时导入后自动开始翻译（无未翻译条目时为无操作）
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
    state.importJob.autoRun = allTarget && !base; // 全部翻译完成时导入后自动开始翻译；基于已有任务创建不自动开始，等用户手动点开始翻译
    setImportProgress({ stage: '提交任务', pct: 85, detail: '正在提交任务（' + entries.length + ' 条）…', termStatus: termStatusHtml('started', false, false) });
    const res = await submitImportPayload(payload);
    state.importJob.taskId = res.id;
    setImportProgress({ title: '导入：' + payload.fileName, stage: '后端导入', pct: 90, detail: '任务已创建（' + res.id + '），等待后端异步导入/术语分析…', termStatus: termStatusHtml('started', false, false), showRetry: false });
    showToast('任务 ' + res.id + ' 已创建，正在后台导入…', 'ok');
    await flowDeps.loadAll();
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
        setImportProgress({ stage: '导入完成', pct: 100, detail: '导入完成，但自动启动翻译失败：' + (((e as { message?: string })?.message) || e) + '。可在任务列表点击「开始翻译」。', termStatus: termStatusHtml('done', true, false), done: true, failed: false, showRetry: false });
      }
    } else {
      showToast('任务 ' + res.id + ' 导入完成，可在任务列表点击「开始翻译」', 'ok');
    }
    await flowDeps.loadAll();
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
    const token = authToken;
    const fd = new FormData();
    // 字段先于文件追加：部分 multipart 解析路径只收录文件之前的字段（后端已用 parts() 全量收集，这里保持顺序无关的双保险）
    if (baseVal) fd.append('baseTaskId', baseVal);
    fd.append('file', file);
    const r = await fetch('/tasks/import-zip', { method: 'POST', headers: token ? { Authorization: 'Bearer ' + token } : {}, body: fd });
    if (r.status === 401) {
      setToken('');
      notifyUnauthorized();
      throw await apiResponseError(r);
    }
    const body = (await r.json().catch(() => ({}))) as Record<string, unknown>;
    if (!r.ok) throw await apiResponseError(r);
    assertApiSuccess(body);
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
    flowDeps.scheduleLoadAll();
    if (taskId) await waitForImportCompletion(taskId, { timeoutMs: 30 * 60 * 1000 });
    const wsToasted = !!(state.importJob && state.importJob.wsImported);
    if (state.importJob) state.importJob.done = true;
    setImportProgress({
      stage: '导入完成', pct: 100, done: true, failed: false,
      detail: summary + ' 后端导入完成，请在任务列表点击该任务的「开始翻译」。',
      termStatus: '<span class="status-badge status-done">导入完成</span> ' + esc(failedFiles.length ? (String(failedFiles.length) + ' 个文件跳过/失败（红色标识见下方清单），跳过文件将在导出时按原路径完整还原。') : '全部文件已导入。') + (zipReportHtml ? '<br>' + zipReportHtml : ''),
    });
    if (!wsToasted) showToast('压缩包导入完成：任务 ' + taskId + (failedFiles.length ? '（' + failedFiles.length + ' 个文件跳过/失败）' : ''), 'ok');
    flowDeps.scheduleLoadAll();
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (state.importJob) { state.importJob.failed = true; state.importJob.error = msg; }
    setImportProgress({ stage: '导入失败', pct: 100, failed: true, done: false, error: msg, detail: '压缩包导入失败。', termStatus: zipReportHtml ? '<span class="status-badge status-failed">部分文件跳过/失败</span><br>' + zipReportHtml : termStatusHtml('error', false, true), showRetry: false });
    showToast('压缩包导入失败：' + msg, 'error');
  } finally {
    setImportBusy(false);
  }
}

export function initImportFlow(next: ImportFlowDeps): void {
  flowDeps = next;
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
}
