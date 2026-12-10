function esc(v){return String(v==null?'':v).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;').replace(/'/g,'&#39;');}
const routes = ['tasks','terms','review','retranslate','artifacts','nodes','proxy','logs','audit'];
let termScopeFilter = 'global';
const PAGE_SIZE = 10;
const pageState = { tasks:1, terms:1, review:1, retranslate:1, nodes:1, subs:1, cand:1, full:1, artifacts:1, logs:1 };
const pageSizes = { terms: 10, review: 10, retranslate: 10 };
function pageSizeFor(key) { const v = parseInt(pageSizes[key], 10); return Number.isFinite(v) && v >= 1 ? Math.min(200, v) : 10; }
let logsPageSize = 20;
let proxyEditing = false;
function pager(id, total, page, onChange, size, sizeKey) {
  const ps = sizeKey ? pageSizeFor(sizeKey) : (size || PAGE_SIZE);
  const pages = Math.max(1, Math.ceil(total / ps));
  const el = document.getElementById(id);
  if (!el) return;
  let html = '第 ' + page + '/' + pages + ' 页 ';
  if (pages > 1) {
    if (page > 1) html += '<button data-p="first">首页</button> <button data-p="prev">上一页</button> ';
    if (page < pages) html += '<button data-p="next">下一页</button> <button data-p="last">尾页</button> ';
  }
  if (pages > 1) {
    html += '<span style="margin-left:6px;">跳转到 <input type="text" inputmode="numeric" value="' + page + '" data-jump="1" style="width:52px;"/> <button data-p="jump">GO</button></span>';
    if (sizeKey) {
      html += ' 每页 <select data-pagesize="1">' + [10, 20, 50, 100].map(v => '<option value="' + v + '"' + (v === ps ? ' selected' : '') + '>' + v + '</option>').join('') + '</select>';
    }
  }
  el.innerHTML = html;
  el.querySelectorAll('button').forEach(b => b.addEventListener('click', () => {
    const p = b.dataset.p;
    if (p === 'first') onChange(1);
    else if (p === 'last') onChange(pages);
    else if (p === 'prev') onChange(Math.max(1, page - 1));
    else if (p === 'next') onChange(Math.min(pages, page + 1));
    else if (p === 'jump') {
      const inp = el.querySelector('input[data-jump]');
      let v = parseInt(inp && inp.value, 10);
      if (!Number.isFinite(v)) v = page;
      v = Math.max(1, Math.min(pages, v));
      onChange(v);
    }
  }));
  const sizeSel = el.querySelector('select[data-pagesize]');
  if (sizeSel) sizeSel.addEventListener('change', () => { pageSizes[sizeKey] = parseInt(sizeSel.value, 10) || 10; onChange(1); });
  const inp = el.querySelector('input[data-jump]');
  if (inp) inp.addEventListener('keydown', (e) => { if (e.key === 'Enter') { const btn = el.querySelector('button[data-p="jump"]'); if (btn) btn.click(); } });
}
function formatBytes(n) {
  const v = Number(n);
  if (!Number.isFinite(v) || v < 0) return '-';
  if (v < 1024) return v + ' B';
  if (v < 1024 * 1024) return (v / 1024).toFixed(1) + ' KB';
  return (v / (1024 * 1024)).toFixed(2) + ' MB';
}
function todayStr() {
  const d = new Date();
  const pad = (x) => String(x).padStart(2, '0');
  return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
}

function currentRoute() {
  const h = location.hash.replace(/^#\/?/, '');
  return routes.includes(h) ? h : 'tasks';
}

function renderRoute() {
  const r = currentRoute();
  document.querySelectorAll('.view').forEach(v => v.classList.remove('active'));
  const el = document.getElementById('view-' + r);
  if (el) el.classList.add('active');
  document.querySelectorAll('nav a').forEach(a => {
    a.classList.toggle('active', a.dataset.route === r);
  });
  if (r !== 'logs') { try { stopLogsRealtime(); } catch (_) {} }
  if (r === 'retranslate') loadRetranslate();
  if (r === 'artifacts') loadArtifacts();
  if (r === 'logs') loadLogs();
}

window.addEventListener('hashchange', renderRoute);
renderRoute();

let authToken = '';
try { authToken = localStorage.getItem('authToken') || ''; } catch (_) {}

async function ensureAuth() {
  if (authToken) return authToken;
  try {
    const r = await fetch('/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'admin' }),
    });
    if (r.ok) {
      const j = await r.json();
      if (j && j.token) {
        authToken = j.token;
        try { localStorage.setItem('authToken', authToken); } catch (_) {}
        return authToken;
      }
    }
  } catch (_) {}
  return '';
}

async function downloadWithAuth(url, filename) {
  const token = authToken || await ensureAuth();
  const r = await fetch(url, { headers: token ? { Authorization: 'Bearer ' + token } : {} });
  if (!r.ok) throw new Error(r.status + ' ' + r.statusText);
  const blob = await r.blob();
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

async function api(path, opts) {
  const o = Object.assign({}, opts || {});
  o.headers = Object.assign({}, o.headers || {});
  const token0 = authToken || await ensureAuth();
  if (token0) o.headers.Authorization = 'Bearer ' + token0;
  let r = await fetch(path, o);
  if (r.status === 401) {
    authToken = '';
    try { localStorage.removeItem('authToken'); } catch (_) {}
    const token1 = await ensureAuth();
    if (token1) { o.headers.Authorization = 'Bearer ' + token1; r = await fetch(path, o); }
  }
  if (!r.ok) throw new Error(r.status + ' ' + r.statusText);
  const ct = r.headers.get('content-type') || '';
  return ct.includes('json') ? r.json() : r.text();
}
function showToast(msg, type) {
  const t = document.getElementById('toast');
  t.textContent = msg;
  t.style.background = type === 'error' ? '#dc2626' : '#16a34a';
  t.style.display = 'block';
  clearTimeout(t._timer);
  t._timer = setTimeout(() => { t.style.display = 'none'; }, 3000);
}

async function loadNodes() {
  // 编辑进行中（焦点在节点表格内）时不重建 DOM，避免输入被刷新冲掉
  const active = document.activeElement;
  if (active && active.closest && active.closest('#nodesBody')) return;
  const nodes = await api('/nodes').catch(() => []);
  try { const ec = await api('/settings/entry-concurrency'); const ecEl = document.getElementById('entryConcurrency'); if (ecEl && ec) ecEl.value = ec.value ?? 5; } catch {}
  const tbody = document.getElementById('nodesBody');
  tbody.innerHTML = '';
  const allNodes = Array.isArray(nodes) ? nodes : [];
   allNodes.sort((a, b) => (b.priority ?? 0) - (a.priority ?? 0));
  allNodes.forEach(n => {
    const tr = document.createElement('tr');
    tr.innerHTML = `
      <td>${esc(n.id)}</td><td>${esc(n.type)}</td>
      <td><input type="checkbox" ${n.enabled ? 'checked' : ''} data-id="${esc(n.id)}" data-field="enabled"/></td>
      <td><input type="text" inputmode="numeric" value="${esc(n.priority ?? 0)}" data-id="${esc(n.id)}" data-field="priority" style="width:60px"/></td>
      <td>${esc(n.max_chars ?? '-')}</td>
      <td>${n.batch ? '✓' : '✗'}</td>
      <td>${n.adult ? '✓' : '✗'}</td>`;
    tbody.appendChild(tr);
  });
  const np = document.getElementById('nodesPager'); if (np) np.innerHTML = '共 ' + allNodes.length + ' 个节点';
  tbody.querySelectorAll('input').forEach(inp => {
    inp.addEventListener('change', async (e) => {
      const id = e.target.dataset.id;
      const field = e.target.dataset.field;
      const val = e.target.type === 'checkbox' ? e.target.checked : Number(e.target.value);
      if (field === 'priority' && !Number.isFinite(val)) { showToast('优先级必须是数字', 'error'); loadNodes(); return; }
      await api('/nodes/' + id, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ [field]: val }) }).catch(()=>{});
      showToast('节点已更新', 'ok');
    });
  });
}

function statusZh(s) {
  const m = {
    pending:'待翻译', running:'翻译中', paused:'已暂停', done:'已完成', cancelled:'已取消', failed:'失败', pending_delete:'待删除',
    importing:'导入中',
    // entry statuses (backend naming aligned)
    untranslated:'未翻译', needs_retranslate:'需重译', retranslated:'已重译', completed:'翻译完成',
    no_translate:'无需翻译', no_op:'无需翻译', noop:'无需翻译', skipped:'已跳过'
  };
  return m[s] || s;
}
function importStageZh(stage) {
  const m = { started:'已创建', terms:'术语分析', ledger:'写入账本', file:'写入文件', imported:'导入完成', 'import-error':'导入失败' };
  return m[stage] || stage || '-';
}
function failureTypeZh(err) {
  const s = String(err || '');
  const low = s.toLowerCase();
  if (s.startsWith('node_error') || low.includes('node_error')) return '节点报错';
  if (s.startsWith('rejected') || low.includes('rejected')) return '拒绝翻译';
  if (s.startsWith('rate_limited') || low.includes('rate limit') || low.includes('too many')) return '限流';
  if (s.startsWith('quota_exhausted') || low.includes('quota')) return '配额耗尽';
  if (s.startsWith('invalid_result') || low.includes('invalid_result')) return '无效结果';
  if (s.startsWith('unknown')) return '未知错误';
  return s.length > 40 ? s.slice(0, 40) + '…' : s;
}
function isNoTranslateStatus(s) {
  const v = String(s || '').toLowerCase();
  return v === 'no_translate' || v === 'no-translation' || v === 'no_translation' || v === 'no-op' || v === 'no_op' || v === 'noop' || v === 'skipped' || v === 'skip';
}
function reviewStatusOf(r) {
  const rawStatus = String(r.status || r.translation_status || r.translationStatus || r.state || '').toLowerCase();
  const reason = String(r.reason || r.skip_reason || r.skipReason || r.error || '').toLowerCase();
  const channel = String(r.channel || r.translation_channel || r.translationChannel || '').toLowerCase();
  // Backend naming: ledger.channel === 'no-translation' (ok=1,target=原文) means no translation needed.
  if (
    isNoTranslateStatus(rawStatus) ||
    channel === 'no-translation' || channel === 'no_translation' || channel === 'notranslation' ||
    rawStatus === 'skipped' ||
    reason === 'no_translate' || reason === 'noop' || reason === 'numeric_only' || reason === 'number_only' ||
    r.no_translate === true || r.noTranslate === true
  ) {
    return 'no_translate';
  }
  const failed = !!r.failed || (!!r.error && String(r.error).trim() !== '' && !isNoTranslateStatus(rawStatus));
  const retranslated = !!r.retranslated;
  const needsRetranslate = !!r.retranslate && !retranslated;
  const completed = !!r.ok && !!r.target && !failed;
  if (failed) return 'failed';
  if (retranslated) return 'retranslated';
  if (needsRetranslate) return 'needs_retranslate';
  if (completed) return 'completed';
  return 'untranslated';
}
function reviewStatusZh(status) {
  const m = { untranslated:'未翻译', needs_retranslate:'需重译', retranslated:'已重译', failed:'翻译失败', completed:'翻译完成', no_translate:'无需翻译' };
  return m[status] || status;
}
function statusBadge(status, text) {
  const s = String(status || 'unknown');
  const label = text || reviewStatusZh(s) || statusZh(s) || s;
  return '<span class="status-badge status-' + esc(s) + '">' + esc(label) + '</span>';
}
async function loadTasks() {
  const tasks = await api('/tasks').catch(() => []);
  const tbody = document.getElementById('tasksBody');
  tbody.innerHTML = '';
  const allTasksRaw = Array.isArray(tasks) ? tasks : [];
  const seen = new Set();
  const allTasks = allTasksRaw.filter(t => {
    const id = String(t?.id ?? '');
    if (!id || seen.has(id)) return false;
    seen.add(id);
    return true;
  });
  const baseSel = document.getElementById('newTaskBase');
  if (baseSel) {
    const cur = baseSel.value;
    baseSel.innerHTML = '<option value="">无</option>' + allTasks.map(t => `<option value="${esc(t.id)}">任务 ${esc(t.id)}</option>`).join('');
    if (cur) baseSel.value = cur;
  }
  const pg = pageState.tasks;
  const start = (pg - 1) * PAGE_SIZE;
  const pageTasks = allTasks.slice(start, start + PAGE_SIZE);
  pageTasks.forEach(t => {
    const tr = document.createElement('tr');
    const running = t.status === 'running';
    const importing = t.status === 'importing';
    const canPause = running || importing || t.status === 'pending';
    const noTr = Number(t.noTranslation ?? t.no_translation ?? 0) || 0;
    const rtTotal = Number(t.retranslateTotal ?? 0) || 0;
    const rtDone = Number(t.retranslateDone ?? 0) || 0;
    const rtTodo = Math.max(0, rtTotal - rtDone);
    const progressText = (t.progress || '-')
      + (noTr > 0 ? ` <span class="status-badge status-no_translate" title="纯数字/编号等无需翻译条目">无需翻译 ${noTr}</span>` : '')
      + (importing ? ' <span class="status-badge status-needs_retranslate">导入中</span>' : '')
      + (rtTotal > 0 ? ` <span class="status-badge status-needs_retranslate" title="需重译 ${rtTodo}，已重译 ${rtDone}/${rtTotal}">重译 ${rtDone}/${rtTotal}</span>` : '')
      + (Number(t.inFlight ?? 0) > 0 ? ` <span class="status-badge" title="翻译中使用的条数（并行 ${esc(t.inFlight)}/${esc(t.cap)}）与各节点条数">${(() => { const nc = Object.entries(t.nodeCounts || {}).filter(([, c]) => Number(c) > 0); const s = nc.length ? nc.map(([n, c]) => esc(n) + '节点：' + c).join('、') : esc((t.activeNodes || []).join('、')); return s ? ('（' + s + '）') : ''; })()}</span>` : '');
    tr.innerHTML = `
      <td>${esc(t.name || t.id)}</td><td>${statusBadge(t.status, statusZh(t.status))}</td><td>${progressText}</td><td>${new Date(t.created_at).toLocaleString()}</td>
      <td>
        <span><span style="font-size:11px;color:#888;">跳转：</span>
        <button data-action="terms" data-id="${esc(t.id)}">术语管理</button>
        <button data-action="review" data-id="${esc(t.id)}">检查翻译管理</button>
        <button data-action="retranslate-mgmt" data-id="${esc(t.id)}">重译词条</button></span>
        <span style="margin-left:8px;"><span style="font-size:11px;color:#888;">状态变更：</span>
        <button data-action="pause" data-id="${esc(t.id)}" ${canPause?'':'disabled'}>暂停</button>
        <button data-action="resume" data-id="${esc(t.id)}" ${t.status==='paused'?'':'disabled'}>继续</button></span>
        <span style="margin-left:8px;"><span style="font-size:11px;color:#888;">任务操作：</span>
         <button data-action="run" data-id="${esc(t.id)}" ${running||importing||t.status==='done'||t.status==='cancelled'||t.status==='failed'||t.status==='pending_delete'?'disabled':''}>${importing ? '导入中…' : '开始翻译'}</button>
         <button data-action="retry-failed" data-id="${esc(t.id)}" ${t.status==='failed'?'':'disabled'}>重译失败</button>
         <button data-action="retranslate-marked" data-id="${esc(t.id)}" ${t.status==='running'||t.status==='importing'||t.status==='pending_delete'?'disabled':''}>重译标记</button>
         <button data-action="reterms" data-id="${esc(t.id)}" ${running||importing||t.status==='pending_delete'?'disabled':''}>术语分析</button>
         <button data-action="export" data-id="${esc(t.id)}">下载</button>
        <button data-action="delete" data-id="${esc(t.id)}" ${t.status==='pending_delete'?'disabled':''}>删除</button></span>
      </td>`;
    tbody.appendChild(tr);
  });
  pager('tasksPager', allTasks.length, pg, (p) => { pageState.tasks = p; loadTasks(); });
  tbody.querySelectorAll('button').forEach(btn => {
    btn.addEventListener('click', async () => {
      const id = btn.dataset.id;
      const action = btn.dataset.action;
      if (action === 'terms') { termScopeFilter = id; pageState.terms = 1; location.hash = '#/terms'; loadGlossary(); return; }
       if (action === 'reterms') {
         btn.disabled = true;
         try {
           showToast('正在重新进行术语分析…', 'ok');
           const r = await api('/tasks/' + id + '/terms/extract', { method: 'POST' });
           if (r && r.error) { showToast('术语分析失败：' + (r.message || r.error), 'error'); }
           else showToast('术语分析完成，共 ' + ((r && r.terms) ?? 0) + ' 个术语', 'ok');
         } catch (e) { showToast('术语分析失败：' + (e && e.message ? e.message : e), 'error'); }
         loadAll();
         return;
       }
       if (action === 'review') { location.hash = '#/review'; loadReview(id); return; }
       if (action === 'retranslate-mgmt') { location.hash = '#/retranslate'; loadRetranslate(id); return; }
       if (action === 'progress') {
         const p = await api('/tasks/' + id + '/progress').catch(()=>null);
         showToast('进度：' + (p && p.stage ? p.stage : '未知'), 'ok');
         return;
       }
       if (action === 'export') {
         const ex = await api('/tasks/' + id + '/export').catch(()=>null);
         if (ex) {
           await downloadWithAuth('/artifacts/' + encodeURIComponent(id + '.json') + '/download', id + '.json');
           showToast('已生成产物 ' + (Array.isArray(ex) ? ex.length : Object.keys(ex).length) + ' 条', 'ok');
         }
         return;
       }
        if (action === 'run' || action === 'resume') { // 继续翻译走 /run 真正重启循环（旧 /resume 只改状态）
         btn.disabled = true;
         try {
           const r = await api('/tasks/' + id + '/run', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ targetLang: 'zh-CN' }) });
           if (r && r.error === 'importing') { showToast('任务正在导入，请等待导入完成后再开始翻译', 'error'); loadAll(); return; }
           if (r && r.error) { showToast('启动失败：' + (r.message || r.error), 'error'); loadAll(); return; }
           showToast('已开始翻译', 'ok');
         } catch (e) { showToast('启动失败：' + (e && e.message ? e.message : e), 'error'); }
         loadAll();
         return;
       }
        if (action === 'retry-failed') {
          btn.disabled = true;
          try {
            const rf = await api('/tasks/' + id + '/retry-failed', { method: 'POST' });
            if (rf && rf.error === 'importing') { showToast('任务正在导入，请等待导入完成后再操作', 'error'); loadAll(); return; }
            if (rf && rf.error) { showToast('重置失败：' + (rf.message || rf.error), 'error'); loadAll(); return; }
            const rr = await api('/tasks/' + id + '/run', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ targetLang: 'zh-CN' }) });
            if (rr && rr.error === 'importing') { showToast('任务正在导入，请等待导入完成后再运行', 'error'); loadAll(); return; }
            if (rr && rr.error) { showToast('启动失败：' + (rr.message || rr.error), 'error'); loadAll(); return; }
            showToast('已开始重译失败条目', 'ok');
          } catch (e) { showToast('操作失败：' + (e && e.message ? e.message : e), 'error'); }
          loadAll();
          return;
        }
         if (action === 'retranslate-marked') {
           btn.disabled = true;
           try {
             const r = await api('/tasks/' + id + '/retranslate-marked', { method: 'POST' });
             if (r && r.error === 'importing') { showToast('任务正在导入，请等待导入完成后再操作', 'error'); loadAll(); return; }
             if (r && r.ok && (r.count||0) > 0) {
               const rr = await api('/tasks/' + id + '/run', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ targetLang: 'zh-CN' }) });
               if (rr && rr.error === 'importing') { showToast('任务正在导入，请等待导入完成后再运行', 'error'); loadAll(); return; }
               if (rr && rr.error) { showToast('启动失败：' + (rr.message || rr.error), 'error'); loadAll(); return; }
               showToast('已重置 ' + r.count + ' 条标记词条并开始重译', 'ok');
             } else {
               showToast((r && (r.message||r.error)) || '无标记词条', r && r.error ? 'error' : 'ok');
             }
           } catch (e) { showToast('操作失败：' + (e && e.message ? e.message : e), 'error'); }
           loadAll();
           return;
         }
       if (action === 'delete' && !confirm('确认删除任务？')) return;
       const path = action === 'delete' ? '/tasks/' + id : '/tasks/' + id + '/' + action;
      const method = action === 'delete' ? 'DELETE' : 'POST';
      await api(path, { method }).catch(()=>{});
      const labels = { pause:'已暂停', resume:'已恢复', cancel:'已取消', run:'已开始翻译', delete:'已删除' };
      showToast(labels[action] || '操作完成', 'ok');
      loadAll();
    });
  });
}

async function loadGlossary() {
  const sel = document.getElementById('termScopeSelect');
  const kindFilter = document.getElementById('termKindFilter')?.value || 'all';
  const scopeParam = termScopeFilter || 'global';
  const params = new URLSearchParams({ scope: scopeParam, kind: kindFilter, page: String(pageState.terms || 1), pageSize: String(pageSizeFor('terms')) });
  // 范围选项与术语页并发加载；仅服务端分页返回当前页数据，翻页不再全量拉取 glossary
  const [tasks, gRes] = await Promise.all([
    api('/tasks').catch(() => []),
    api('/glossary?' + params.toString()).catch(() => null),
  ]);
  // populate options (keep current selection)，签名未变不重建 DOM
  const cur = termScopeFilter || sel.value || 'global';
  const opts = ['<option value="global">全局</option>'];
  (Array.isArray(tasks) ? tasks : []).filter(t => !['pending_delete','deleted','cancelled'].includes(t.status)).forEach(t => opts.push(`<option value="${esc(t.id)}">任务 ${esc(t.id)}</option>`));
  const optsHtml = opts.join('');
  if (sel.dataset.opts !== optsHtml) { sel.innerHTML = optsHtml; sel.dataset.opts = optsHtml; }
  if (!cur) termScopeFilter = 'global';
  if (termScopeFilter) sel.value = termScopeFilter;
  if (sel.value) termScopeFilter = sel.value;

  const tbody = document.getElementById('glossaryBody');
  tbody.innerHTML = '';
  const pageRows = (gRes && Array.isArray(gRes.rows)) ? gRes.rows : [];
  const total = (gRes && typeof gRes.total === 'number') ? gRes.total : pageRows.length;
  // 删除后当前页可能为空但总数>0：回退到最后一页
  if (!pageRows.length && total > 0 && pageState.terms > Math.max(1, Math.ceil(total / pageSizeFor('terms')))) {
    pageState.terms = Math.max(1, Math.ceil(total / pageSizeFor('terms')));
    return loadGlossary();
  }
  pageRows.forEach(x => {
    const tr = document.createElement('tr');
    const kindLabel = x.kind === 'keep' ? '保留原文' : x.kind === 'fixed' ? '固定译文' : '候选术语';
    tr.innerHTML = `<td>${esc(x.term)}</td>
      <td>
        <select data-term="${esc(x.term)}" data-field="kind" style="width:90px;">
          <option value="keep" ${x.kind==='keep'?'selected':''}>保留原文</option>
          <option value="fixed" ${x.kind==='fixed'?'selected':''}>固定译文</option>
          <option value="candidate" ${x.kind==='candidate'?'selected':''}>候选术语</option>
        </select>
      </td>
      <td>${esc(x.target || '-')}</td>
      <td>${esc(x.count ?? 1)}</td>
      <td>
        <button data-action="edit-target" data-term="${esc(x.term)}">译文</button>
        <button data-action="translate-term" data-term="${esc(x.term)}">翻译</button>
        ${(x.kind === 'keep' || x.kind === 'fixed') ? '<button data-action="force-retranslate" data-term="' + esc(x.term) + '">强制重译</button>' : ''}
        <button data-action="delete-term" data-term="${esc(x.term)}">删除</button>
      </td>`;
    tbody.appendChild(tr);
  });
  pager('glossaryPager', total, pageState.terms, (p) => { pageState.terms = p; loadGlossary(); }, pageSizeFor('terms'), 'terms');
  tbody.querySelectorAll('button[data-action=delete-term]').forEach(btn => {
    btn.addEventListener('click', async () => {
      const term = btn.dataset.term;
      const row = btn.closest('tr');
      const kindSel = row.querySelector('select[data-field=kind]');
      const kind = kindSel ? kindSel.value : 'candidate';
      const scope = (termScopeFilter && termScopeFilter !== 'all' && termScopeFilter !== 'global') ? termScopeFilter : '';
      const params = new URLSearchParams();
      params.set('taskId', scope);
      // 固定译文删除需要重译受影响词条；候选术语/保留原文删除不需要
      if (kind === 'fixed') { params.set('retranslateAffected','1'); params.set('async','1'); }
      row.remove();
      showToast(kind === 'fixed' ? '术语已删除，受影响词条正在后台标记重译' : '术语已删除', 'ok');
      await api('/glossary/' + encodeURIComponent(term) + '?' + params.toString(), { method: 'DELETE' }).catch(()=>{});
      loadGlossary();
    });
  });
  // 保留原文：强制重新翻译相关词条
  tbody.querySelectorAll('button[data-action=force-retranslate]').forEach(btn => {
    btn.addEventListener('click', async () => {
      const term = btn.dataset.term;
      const scope = (termScopeFilter && termScopeFilter !== 'all' && termScopeFilter !== 'global') ? termScopeFilter : '';
      const params = new URLSearchParams();
      if (scope) params.set('taskId', scope);
      await api('/glossary/' + encodeURIComponent(term) + '/retranslate-affected?' + params.toString(), { method: 'POST' }).catch(()=>{});
      showToast('已标记相关词条需重译', 'ok');
    });
  });
  // 自动保存：类型下拉变更
  tbody.querySelectorAll('select[data-field=kind]').forEach(sel => {
    sel.addEventListener('change', async () => {
      const term = sel.dataset.term;
      const kind = sel.value;
      const row = sel.closest('tr');
      const target = row.querySelector('td:nth-child(3)').textContent.trim();
      const targetVal = target === '-' ? null : target;
      const taskId = (termScopeFilter && termScopeFilter !== 'all' && termScopeFilter !== 'global') ? termScopeFilter : null;
      await api('/glossary/' + encodeURIComponent(term), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ kind, target: kind === 'keep' ? null : targetVal, taskId }) }).catch(()=>{});
      showToast('类型已更新', 'ok');
    });
  });

  tbody.querySelectorAll('button[data-action=edit-target]').forEach(btn => {
    btn.addEventListener('click', async () => {
      const term = btn.dataset.term;
      const row = btn.closest('tr');
      const cur = row.querySelector('td:nth-child(3)').textContent.trim();
      const val = prompt('输入译文（留空清除）', cur === '-' ? '' : cur);
      if (val === null) return;
      const target = val.trim() || null;
      const kind = row.querySelector('select[data-field=kind]').value;
      const taskId = (termScopeFilter && termScopeFilter !== 'all' && termScopeFilter !== 'global') ? termScopeFilter : null;
      await api('/glossary/' + encodeURIComponent(term), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ kind, target, taskId }) }).catch(()=>{});
      showToast('译文已更新', 'ok');
      loadGlossary();
    });
  });
  tbody.querySelectorAll('button[data-action=translate-term]').forEach(btn => {
    btn.addEventListener('click', async () => {
      const term = btn.dataset.term;
      const first = await api('/glossary/' + encodeURIComponent(term) + '/translate-single', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({}) }).catch(()=>null);
      if (!first || !first.ok) { showToast('翻译失败：' + (first?.error || 'unknown'), 'error'); return; }
      const cands = Array.isArray(first.candidates) ? first.candidates : [];
      if (!cands.length) { showToast('无可用翻译节点', 'error'); return; }
      const list = cands.map((c, i) => (i + 1) + '. [' + c.nodeId + '] ' + c.translated).join('\n');
      const pick = prompt('选择翻译节点（输入序号）：\n' + list, '1');
      if (pick === null) return;
      const idx = parseInt(pick, 10) - 1;
      if (!Number.isFinite(idx) || idx < 0 || idx >= cands.length) { showToast('序号无效，已取消', 'error'); return; }
      const chosen = cands[idx];
      const res = await api('/glossary/' + encodeURIComponent(term) + '/translate-single', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ nodeId: chosen.nodeId }) }).catch(()=>null);
      if (res && res.ok) {
        showToast('术语已翻译（' + chosen.nodeId + '）：' + (res.translated || chosen.translated || ''), 'ok');
      } else {
        showToast('翻译失败：' + (res?.error || 'unknown'), 'error');
      }
      loadGlossary();
    });
  });
}
document.getElementById('termScopeSelect').addEventListener('change', (e) => { termScopeFilter = e.target.value; pageState.terms = 1; loadGlossary(); });
document.getElementById('termKindFilter').addEventListener('change', () => { pageState.terms = 1; loadGlossary(); });
// 手动加入术语（写入当前范围）：复用 POST /glossary/:term 的 upsert，术语不存在时即新建
document.getElementById('addTermBtn')?.addEventListener('click', async () => {
  const input = document.getElementById('newTermText');
  const term = (input?.value || '').trim();
  if (!term) { showToast('请输入术语', 'error'); return; }
  const kind = document.getElementById('newTermKind')?.value || 'candidate';
  const taskId = (termScopeFilter && termScopeFilter !== 'all' && termScopeFilter !== 'global') ? termScopeFilter : null;
  const r = await api('/glossary/' + encodeURIComponent(term), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ kind, target: null, taskId, source: 'manual' }) }).catch(()=>null);
  if (r && r.ok) { showToast('已加入术语：' + term, 'ok'); input.value = ''; pageState.terms = 1; loadGlossary(); }
  else showToast('加入术语失败', 'error');
});
// 批量删除低频候选术语（当前范围、kind=candidate 且频次 ≤ 上限）
document.getElementById('batchDeleteTermsBtn')?.addEventListener('click', async () => {
  const maxCount = Number(document.getElementById('batchDeleteMaxCount')?.value);
  if (!Number.isFinite(maxCount) || maxCount < 0) { showToast('频次上限无效', 'error'); return; }
  if (!confirm(`确定批量删除当前范围频次 ≤ ${maxCount} 的候选术语？此操作不可恢复。`)) return;
  const scope = (termScopeFilter && termScopeFilter !== 'all') ? termScopeFilter : 'global';
  const r = await api('/glossary/batch-delete', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ scope, maxCount }) }).catch(()=>null);
  if (r && r.ok) { showToast('已批量删除 ' + (r.deleted ?? 0) + ' 条低频术语', 'ok'); pageState.terms = 1; loadGlossary(); }
  else showToast('批量删除失败', 'error');
});
document.getElementById('translateAllTermsBtn').addEventListener('click', async () => {
  const scope = (termScopeFilter && termScopeFilter !== 'all' && termScopeFilter !== 'global') ? termScopeFilter : null;
  const r = await api('/glossary/translate-all', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ taskId: scope }) }).catch(()=>null);
  if (r && r.ok) showToast('一键翻译完成：成功 ' + r.okCount + ' / 失败 ' + r.failCount, 'ok');
  else showToast('一键翻译失败', 'error');
  loadGlossary();
});

async function loadAudit() {
  const a = await api('/audit').catch(() => []);
  document.getElementById('auditLog').textContent = (Array.isArray(a) ? a : []).map(x => `[${new Date(x.ts).toLocaleString()}] ${x.actor} ${x.action} ${x.target || ''}`).join('\n');
}

let logsRealtimeTimer = null;
function stopLogsRealtime() {
  if (logsRealtimeTimer) { clearInterval(logsRealtimeTimer); logsRealtimeTimer = null; }
}
function logsRealtimeOn() {
  const el = document.getElementById('logRealtime');
  return !!(el && el.checked);
}
async function loadLogs() {
  const dateInput = document.getElementById('logDate');
  if (dateInput && !dateInput.value) dateInput.value = todayStr();
  const date = dateInput?.value || '';
  const realtime = logsRealtimeOn();
  const page = realtime ? 1 : pageState.logs;
  const pageSize = logsPageSize;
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
  pager('logsPager', (data.total ?? lines.length), realtime ? 1 : page, (p) => { pageState.logs = p; if (!logsRealtimeOn()) loadLogs(); }, pageSize);
}

function epStatus(e) {
  if (e.healthy && (e.priority ?? 0) >= 60) return '健康';
  if ((e.priority ?? 0) > 0) return '降级';
  return '失效';
}
async function loadProxy() {
  let p;
  try { p = await api('/proxy'); }
  catch (e) { document.getElementById('proxyStatus').textContent = '加载失败：' + e.message + '（请重启 daemon）'; return; }
  document.getElementById('proxyToggle').checked = !!p.enabled;
  if (p.maxActive) document.getElementById('proxyMaxActive').value = p.maxActive;
  if (p.maxProxyRetries !== undefined) document.getElementById('proxyMaxProxyRetries').value = p.maxProxyRetries;
  if (p.refreshIntervalMs) document.getElementById('proxyRefreshIntervalMin').value = Math.round(p.refreshIntervalMs / 60000);
  if (p.autoRefresh !== undefined) document.getElementById('proxyAutoRefresh').checked = !!p.autoRefresh;
  if (p.pingIntervalMs) document.getElementById('proxyPingIntervalMs').value = p.pingIntervalMs;
  if (p.thresholds) {
    document.getElementById('pingDegradedThreshold').value = p.thresholds.pingDegraded ?? 3;
    document.getElementById('pingUnhealthyThreshold').value = p.thresholds.pingUnhealthy ?? 6;
    document.getElementById('pingRemoveThreshold').value = p.thresholds.pingRemove ?? 9;
    document.getElementById('subscriptionFailRemoveThreshold').value = p.thresholds.subscriptionFailRemove ?? 5;
  }
  const endpoints = p.endpoints || [];
  const subs = p.subscriptions || [];
  // subscriptions table
  const subsBody = document.getElementById('subsBody');
  subsBody.innerHTML = '';
  const subPg = pageState.subs;
  const subStart = (subPg - 1) * PAGE_SIZE;
  subs.slice(subStart, subStart + PAGE_SIZE).forEach(u => {
    const subId = u.id || u.url;
    const activeCount = endpoints.filter(e => e.active && (e.upstreamSubscription === subId || e.upstreamSubscription === u.url)).length;
    const lastRefresh = u.lastRefreshAt ? new Date(u.lastRefreshAt).toLocaleString() : '-';
    const tr = document.createElement('tr');
    tr.innerHTML = `<td style="max-width:260px;word-break:break-all;">${esc(u.url)}</td>
      <td>${esc(u.endpointCount ?? 0)}</td><td>${esc(activeCount)}</td><td>${esc(u.failCount ?? 0)}</td><td>${esc(lastRefresh)}</td><td>${esc(u.status || 'active')}</td>
      <td>
        <button class="sub-refresh" data-id="${esc(subId)}" data-url="${esc(u.url)}">刷新</button>
        <button class="sub-del" data-id="${esc(subId)}" data-url="${esc(u.url)}">删除</button>
      </td>`;
    subsBody.appendChild(tr);
  });
  pager('subsPager', subs.length, subPg, (pp) => { pageState.subs = pp; loadProxy(); });
  subsBody.querySelectorAll('.sub-refresh').forEach(b => b.addEventListener('click', async () => {
    const key = b.dataset.id || b.dataset.url;
    try {
      const r = await api('/proxy/refresh-subscription', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: key, url: key }) });
      if (r.error) throw new Error(r.error);
      showToast('订阅已刷新', 'ok');
      await loadProxy();
    } catch (e) { showToast('刷新失败：' + e.message, 'error'); }
  }));
  subsBody.querySelectorAll('.sub-del').forEach(b => b.addEventListener('click', async () => {
    const key = b.dataset.id || b.dataset.url;
    if (!confirm('删除订阅后代理将保留，仅置为无上游，确认？')) return;
    try {
      const r = await api('/proxy/remove-subscription', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: key, url: key }) });
      if (r.error) throw new Error(r.error);
      showToast('已删除订阅，受影响端点 ' + (r.affectedEndpoints ?? 0), 'ok');
      await loadProxy();
    } catch (e) { showToast('删除失败：' + e.message, 'error'); }
  }));

  const epRow = (e, showToggle) => {
    const tr = document.createElement('tr');
    tr.innerHTML = `<td>${esc(e.id)}</td><td>${esc(e.host)}</td><td>${esc(e.port)}</td><td>${esc(e.protocol)}</td><td>${esc(epStatus(e))}</td><td>${e.healthy ? '✓' : '✗'}</td><td>${esc(e.latency >= 0 ? e.latency : '-')}</td><td>${esc(e.priority ?? 0)}</td><td>${esc(e.pingFailCount ?? 0)}</td><td style="max-width:180px;word-break:break-all;">${esc(e.upstreamSubscription || '-')}</td>
      <td>
        ${showToggle ? `<button class="act-btn" data-id="${esc(e.id)}" data-active="${esc(e.active)}">${e.active ? '停用' : '激活'}</button>` : ''}
        <button class="del-btn" data-id="${esc(e.id)}">删除</button>
      </td>`;
    return tr;
  };

  // full pool (already sorted by backend)
  const fullBody = document.getElementById('fullBody');
  fullBody.innerHTML = '';
  const fullPg = pageState.full;
  const fullStart = (fullPg - 1) * PAGE_SIZE;
  endpoints.slice(fullStart, fullStart + PAGE_SIZE).forEach(e => {
    const tr = epRow(e, true);
    fullBody.appendChild(tr);
  });
  pager('fullPager', endpoints.length, fullPg, (pp) => { pageState.full = pp; loadProxy(); });
  fullBody.querySelectorAll('.act-btn').forEach(b => b.addEventListener('click', async () => {
    const active = b.dataset.active !== 'true';
    const r = await api('/proxy/set-active', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: b.dataset.id, active }) });
    if (r.error) { showToast(r.error, 'error'); return; }
    showToast(active ? '已激活' : '已停用', 'ok');
    loadProxy();
  }));
  fullBody.querySelectorAll('.del-btn').forEach(b => b.addEventListener('click', async () => {
    await api('/proxy/delete-endpoint', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: b.dataset.id }) });
    showToast('已删除端点', 'ok');
    loadProxy();
  }));

  // candidate pool (active)
  const candBody = document.getElementById('candBody');
  candBody.innerHTML = '';
  const allCand = endpoints.filter(e => e.active);
  const candPg = pageState.cand;
  const candStart = (candPg - 1) * PAGE_SIZE;
  allCand.slice(candStart, candStart + PAGE_SIZE).forEach(e => {
    const tr = epRow(e, true);
    candBody.appendChild(tr);
  });
  pager('candPager', allCand.length, candPg, (pp) => { pageState.cand = pp; loadProxy(); });
  candBody.querySelectorAll('.act-btn').forEach(b => b.addEventListener('click', async () => {
    const active = b.dataset.active !== 'true';
    const r = await api('/proxy/set-active', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: b.dataset.id, active }) });
    if (r.error) { showToast(r.error, 'error'); return; }
    showToast(active ? '已激活' : '已停用', 'ok');
    loadProxy();
  }));
  candBody.querySelectorAll('.del-btn').forEach(b => b.addEventListener('click', async () => {
    await api('/proxy/delete-endpoint', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: b.dataset.id }) });
    showToast('已删除端点', 'ok');
    loadProxy();
  }));

  // proxyToggle / autoRefresh / refreshInterval are independent controls (not gated by edit mode)
  const configIds = ['proxyMaxActive','proxyMaxProxyRetries','proxyPingIntervalMs','pingDegradedThreshold','pingUnhealthyThreshold','pingRemoveThreshold','subscriptionFailRemoveThreshold'];
  configIds.forEach(id => { const el = document.getElementById(id); if (el) el.disabled = !proxyEditing; });
  const autoEl = document.getElementById('proxyAutoRefresh');
  const autoMin = document.getElementById('proxyRefreshIntervalMin');
  if (autoEl) autoEl.disabled = false;
  if (autoMin) autoMin.disabled = false;
  const toggleEl = document.getElementById('proxyToggle');
  if (toggleEl) toggleEl.disabled = false;
  const candCount = endpoints.filter(e => e.active).length;
  document.getElementById('proxyStatus').textContent = `全池 ${endpoints.length} · 备选(激活) ${candCount}` + (p.enabled ? ' · 已启用' : '') + ` · 订阅 ${subs.length}`;
}

document.getElementById('proxyImportUrlBtn').addEventListener('click', async () => {
  const url = document.getElementById('proxyUrl').value.trim();
  const status = document.getElementById('proxyStatus');
  if (!url) { status.textContent = '请输入订阅 URL'; showToast('请输入订阅 URL', 'error'); return; }
  status.textContent = '导入中…';
  try {
    const r = await api('/proxy/import-url', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ url }) });
    if (r.error) throw new Error(r.error);
    status.textContent = `导入 ${r.imported} 个，共 ${r.total} 个`;
    showToast(`导入 ${r.imported} 个节点`, 'ok');
    await loadProxy();
  } catch (e) {
    status.textContent = '导入失败：' + e.message;
    showToast('导入失败：' + e.message, 'error');
  }
});
document.getElementById('proxyRefreshBtn').addEventListener('click', async () => {
  const status = document.getElementById('proxyStatus');
  status.textContent = '刷新中…';
  try {
    const r = await api('/proxy/refresh', { method: 'POST' });
    if (r.error) throw new Error(r.error);
    status.textContent = `刷新：导入 ${r.imported} 个，共 ${r.total} 个`;
    showToast(`刷新：${r.imported} 个节点`, 'ok');
    await loadProxy();
  } catch (e) {
    status.textContent = '刷新失败：' + e.message;
    showToast('刷新失败：' + e.message, 'error');
  }
});
const _autoRefreshSave = document.getElementById('proxyAutoRefreshSaveBtn');
if (_autoRefreshSave) _autoRefreshSave.addEventListener('click', async () => {
  const refreshIntervalMs = Math.max(60000, (Number(document.getElementById('proxyRefreshIntervalMin').value) || 1440) * 60 * 1000);
  const autoRefresh = !!document.getElementById('proxyAutoRefresh')?.checked;
  try {
    const r = await api('/proxy/settings', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ refreshIntervalMs, autoRefresh }) });
    if (r.error) throw new Error(r.error);
    showToast('自动刷新设置已保存，下次开始翻译时生效', 'ok');
  } catch (e) { showToast('保存失败：' + e.message, 'error'); }
});

document.getElementById('proxyToggle').addEventListener('change', async (e) => {
  const status = document.getElementById('proxyStatus');
  try {
    const r = await api('/proxy/enabled', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ enabled: e.target.checked }) });
    status.textContent = r.enabled ? '代理已启用' : '代理已关闭';
    showToast(r.enabled ? '代理已启用' : '代理已关闭', 'ok');
  } catch (err) {
    status.textContent = '切换失败：' + err.message + '（请确认 daemon 已重启为最新构建）';
    showToast('切换失败：' + err.message, 'error');
    e.target.checked = !e.target.checked;
  }
  loadProxy();
});
document.getElementById('proxyMaxActive').addEventListener('change', async (e) => {
  const v = Number(e.target.value);
  if (!Number.isFinite(v) || v < 1) { showToast('备选池大小需 ≥1', 'error'); loadProxy(); return; }
  try {
    const r = await api('/proxy/max-active', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ maxActive: v }) });
    if (r.error) throw new Error(r.error);
    showToast(`备选池大小已保存（${r.maxActive}），下次开始翻译时生效`, 'ok');
  } catch (err) {
    showToast('设置失败：' + err.message, 'error');
    loadProxy();
  }
});

document.getElementById('proxyImportBtn').addEventListener('click', async () => {
  const yaml = document.getElementById('proxyYaml').value;
  const status = document.getElementById('proxyStatus');
  if (!yaml.trim()) { status.textContent = '请先粘贴 Clash YAML'; showToast('请先粘贴 Clash YAML', 'error'); return; }
  status.textContent = '导入中…';
  try {
    const r = await api('/proxy/import', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ yaml }) });
    status.textContent = `导入 ${r.imported} 个，共 ${r.total} 个`;
    showToast(`导入 ${r.imported} 个节点`, 'ok');
    await loadProxy();
  } catch (e) {
    status.textContent = '导入失败：' + e.message + '（请确认 daemon 已重启为最新构建）';
    alert('导入失败：' + e.message);
  }
});
document.getElementById('proxyHealthBtn').addEventListener('click', async () => {
  try {
    const r = await api('/proxy/health', { method: 'POST' });
    const healthy = (r.endpoints || []).filter(e => e.healthy).length;
    showToast(`健康检查：${healthy}/${(r.endpoints||[]).length} 可用`, 'ok');
    loadProxy();
  } catch (e) {
    showToast('健康检查失败：' + e.message, 'error');
  }
});

async function loadReview(taskId) {
  const sel = document.getElementById('reviewTaskSelect');
  // populate task select
  const tasks = await api('/tasks').catch(() => []);
  const cur = taskId || sel.value;
  sel.innerHTML = '';
  (Array.isArray(tasks) ? tasks : []).filter(t => !['pending_delete','deleted','cancelled'].includes(t.status)).forEach(t => {
    const opt = document.createElement('option');
    opt.value = t.id;
    opt.textContent = t.id + ' (' + t.status + ')';
    sel.appendChild(opt);
  });
  if (cur) sel.value = cur;
  const tid = sel.value;
  const statusFilter = document.getElementById('reviewStatusFilter').value;
  const rows = await api('/ledger' + (tid ? '?taskId=' + encodeURIComponent(tid) : '')).catch(() => []);
  const tbody = document.getElementById('reviewBody');
  tbody.innerHTML = '';
  const kw = (document.getElementById('reviewKeyword').value || '').trim().toLowerCase();
  const filtered = (Array.isArray(rows) ? rows : []).filter(r => {
    const st = reviewStatusOf(r);
    if (statusFilter === 'all') return true;
    return st === statusFilter;
  }).filter(r => {
    if (!kw) return true;
    const hay = ((r.source || '') + ' ' + (r.target || '')).toLowerCase();
    return hay.includes(kw);
  });
  const pg = pageState.review;
  const reviewPs = pageSizeFor('review');
  const start = (pg - 1) * reviewPs;
  const pageEntries = filtered.slice(start, start + reviewPs);
  const markBtn = document.getElementById('reviewMarkPageBtn');
  if (markBtn) {
    markBtn.disabled = !pageEntries.length;
    markBtn.onclick = async () => {
      if (!pageEntries.length) return;
      if (!confirm('将当前分页 ' + pageEntries.length + ' 条全部置为重翻译？')) return;
      markBtn.disabled = true;
      try {
        const res = await api('/ledger/batch-retranslate', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ entries: pageEntries.map(r => ({ taskId: r.task_id, idx: r.idx })) }) });
        showToast('已置为重翻译 ' + ((res && res.affected) ?? pageEntries.length) + ' 条', 'ok');
      } catch (e) { showToast('批量标记失败', 'error'); }
      loadReview(); loadRetranslate();
    };
  }
  pageEntries.forEach(r => {
    const tr = document.createElement('tr');
    const st = reviewStatusOf(r);
    const failType = (r.error && st === 'failed') ? failureTypeZh(r.error) : '';
    const label = st === 'failed' && failType ? `${reviewStatusZh(st)}（${failType}）` : reviewStatusZh(st);
    const canMark = st !== 'no_translate';
    tr.innerHTML = `<td>${esc(r.idx)}</td><td style="max-width:200px;white-space:pre-wrap;">${esc(r.source || '-')}</td><td style="max-width:200px;white-space:pre-wrap;">${esc(r.target || '-')}</td><td>${statusBadge(st, label)}</td>
      <td>
        <button data-action="keep-original" data-task="${esc(r.task_id)}" data-idx="${esc(r.idx)}">不翻译</button>
        ${canMark ? `<button data-action="mark" data-task="${esc(r.task_id)}" data-idx="${esc(r.idx)}" ${!r.retranslate ? '' : 'disabled'}>置为重翻译</button>` : ''}
        <button data-action="unmark" data-task="${esc(r.task_id)}" data-idx="${esc(r.idx)}" ${canMark ? '' : 'disabled'}>置为已翻译</button>
        ${st === 'no_translate' ? `<button data-action="manual-translate" data-task="${esc(r.task_id)}" data-idx="${esc(r.idx)}">翻译</button> <button data-action="manual-target" data-task="${esc(r.task_id)}" data-idx="${esc(r.idx)}">手动译文</button>` : ''}
      </td>`;
    tbody.appendChild(tr);
  });

  pager('reviewPager', filtered.length, pg, (p) => { pageState.review = p; loadReview(); }, pageSizeFor('review'), 'review');
  const summary = document.getElementById('reviewSummary');
  if (summary) {
    const counts = { untranslated:0, needs_retranslate:0, retranslated:0, failed:0, completed:0, no_translate:0 };
    (Array.isArray(rows) ? rows : []).forEach(r => { const st = reviewStatusOf(r); counts[st] = (counts[st] || 0) + 1; });
    const parts = [
      ['no_translate','无需翻译'],['untranslated','未翻译'],['needs_retranslate','需重译'],['retranslated','已重译'],['failed','翻译失败'],['completed','翻译完成']
    ].map(([k,label]) => ({ k, label, n: counts[k] || 0 }));
    const shown = parts.filter(p => p.n > 0 || p.k === 'no_translate');
    summary.textContent = `共 ${(Array.isArray(rows)?rows.length:0)} 条` + (shown.length ? ' · ' + shown.map(p => `${p.label} ${p.n}`).join(' · ') : '');
  }

  tbody.querySelectorAll('button[data-action=mark]').forEach(btn => {
    btn.addEventListener('click', async () => {
      const tid = btn.dataset.task;
      const idx = btn.dataset.idx;
      await api('/ledger/' + encodeURIComponent(tid) + '/' + idx + '/retranslate', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ retranslate: true }) }).catch(()=>{});
      loadReview();
      loadRetranslate();
    });
  });
  tbody.querySelectorAll('button[data-action=unmark]').forEach(btn => {
    btn.addEventListener('click', async () => {
      const tid = btn.dataset.task;
      const idx = btn.dataset.idx;
      await api('/ledger/' + encodeURIComponent(tid) + '/' + idx + '/retranslate', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ retranslate: false }) }).catch(()=>{});
      loadReview();
      loadRetranslate();
    });
  });
  tbody.querySelectorAll('button[data-action=manual-target]').forEach(btn => {
    btn.addEventListener('click', async () => {
      const tid = btn.dataset.task; const idx = btn.dataset.idx;
      const text = prompt('请输入译文');
      if (text === null) return;
      if (!text.trim()) { showToast('译文不能为空', 'error'); return; }
      await api('/ledger/' + encodeURIComponent(tid) + '/' + idx + '/apply-translation', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text }) }).catch(()=>{});
      showToast('译文已保存', 'ok'); loadReview(); loadRetranslate();
    });
  });
  tbody.querySelectorAll('button[data-action=manual-translate]').forEach(btn => {
    btn.addEventListener('click', async () => {
      const tid = btn.dataset.task; const idx = btn.dataset.idx;
      btn.disabled = true; btn.textContent = '翻译中…';
      try {
        const r = await api('/ledger/' + encodeURIComponent(tid) + '/' + idx + '/translate-candidates', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
        const cands = (r && Array.isArray(r.candidates)) ? r.candidates : [];
        const missing = (r && Array.isArray(r.missingNodes)) ? r.missingNodes : [];
        if (missing.length) { showToast('未全部输出译文，缺失节点：' + missing.join('、') + '（保持原文）', 'error'); loadReview(); return; }
        if (!cands.length) { showToast('无可用翻译候选（保持原文）', 'error'); loadReview(); return; }
        const lines = cands.map((c, i) => (i + 1) + '. [' + c.nodeId + '] ' + c.text);
        const pick = prompt('请选择译文（输入序号，取消则保持原文）：\n' + lines.join('\n'));
        if (pick === null || !pick.trim()) { showToast('已取消，保持原文', 'ok'); loadReview(); return; }
        const n = parseInt(pick, 10);
        if (!Number.isFinite(n) || n < 1 || n > cands.length) { showToast('序号无效，保持原文', 'error'); loadReview(); return; }
        const chosen = cands[n - 1];
        await api('/ledger/' + encodeURIComponent(tid) + '/' + idx + '/apply-translation', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: chosen.text, nodeId: chosen.nodeId }) });
        showToast('已选用 ' + chosen.nodeId + ' 译文', 'ok');
      } catch (e) { showToast('翻译失败：' + (e && e.message ? e.message : e), 'error'); }
      loadReview(); loadRetranslate();
    });
  });
  tbody.querySelectorAll('button[data-action=keep-original]').forEach(btn => {
    btn.addEventListener('click', async () => {
      const tid = btn.dataset.task; const idx = btn.dataset.idx;
      await api('/ledger/' + encodeURIComponent(tid) + '/' + idx + '/retranslate', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ keepOriginal: true }) }).catch(()=>{});
      showToast('已标记为无需翻译（译文回退原文）', 'ok');
      loadReview(); loadRetranslate();
    });
  });
}
document.getElementById('reviewLoadBtn').addEventListener('click', () => { pageState.review = 1; loadReview(); });
document.getElementById('reviewKeyword').addEventListener('keydown', (e) => { if (e.key === 'Enter') { pageState.review = 1; loadReview(); } });
document.getElementById('reviewStatusFilter').addEventListener('change', () => { pageState.review = 1; loadReview(); });
document.getElementById('reviewTaskSelect')?.addEventListener('change', () => { pageState.review = 1; loadReview(); });

async function loadRetranslate(taskId) {
  const sel = document.getElementById('rtTaskSelect');
  const tasks = await api('/tasks').catch(() => []);
  const cur = taskId || sel.value;
  sel.innerHTML = '';
  (Array.isArray(tasks) ? tasks : []).filter(t => !['pending_delete','deleted','cancelled'].includes(t.status)).forEach(t => {
    const opt = document.createElement('option');
    opt.value = t.id;
    opt.textContent = t.id + ' (' + t.status + ')';
    sel.appendChild(opt);
  });
  if (cur) sel.value = cur;
  const tid = sel.value;
  // F1: 展示“需重译或已有重译版本”的词条（含已重译）
  const data = tid ? await api('/tasks/' + encodeURIComponent(tid) + '/versions').catch(() => ({ entries: [] })) : { entries: [] };
  const entries = (Array.isArray(data.entries) ? data.entries : []).filter(e => {
    const hasVersions = Array.isArray(e.versions) && e.versions.length >= 2;
    const needs = !!e.retranslate && !e.retranslated;
    const done = !!e.retranslated;
    return hasVersions || needs || done;
  });
  const tbody = document.getElementById('rtBody');
  tbody.innerHTML = '';
  const pg = pageState.retranslate;
  const rtPs = pageSizeFor('retranslate');
  const start = (pg - 1) * rtPs;
  entries.slice(start, start + rtPs).forEach(e => {
    const tr = document.createElement('tr');
    const versionsHtml = (e.versions || []).map((v, i) => {
      const selMark = v.selected ? ' ✓' : '';
      const label = esc(v.target || '-');
      return `<div style="margin:2px 0;"><span style="font-size:11px;color:#666;">v${i + 1}</span> ${label} <button data-action="select-version" data-version="${esc(v.id)}" data-task="${esc(tid)}" data-idx="${esc(e.idx)}" style="font-size:11px;">${v.selected ? '已选' : '选择'}</button></div>`;
    }).join('') || '<span style="color:#999;">无历史版本</span>';
    // diff 对比：原文 vs 重译（第一个版本 vs 最新版本）
    const firstVer = (e.versions || [])[0];
    const latestVer = (e.versions || []).length > 1 ? (e.versions || [])[(e.versions || []).length - 1] : null;
    const diffHtml = (firstVer && latestVer && firstVer.target !== latestVer.target)
      ? `<details style="margin-top:4px;"><summary style="font-size:11px;cursor:pointer;color:#2563eb;">对比 v1 vs v${(e.versions||[]).length}</summary>
         <div style="display:flex;gap:8px;margin-top:4px;">
           <div style="flex:1;max-width:160px;white-space:pre-wrap;font-size:11px;background:#fef2f2;padding:4px;border-radius:4px;">${esc(firstVer.target || '-')}</div>
           <div style="flex:1;max-width:160px;white-space:pre-wrap;font-size:11px;background:#f0fdf4;padding:4px;border-radius:4px;">${esc(latestVer.target || '-')}</div>
         </div></details>` : '';
    const st = reviewStatusOf({ ok: !!e.currentTarget, target: e.currentTarget, retranslate: e.retranslate, retranslated: e.retranslated, failed: false, error: null });
    const statusLabel = reviewStatusZh(st);
    tr.innerHTML = `<td>${esc(tid)}</td><td>${esc(e.idx)}</td><td style="max-width:180px;white-space:pre-wrap;">${esc(e.source || '-')}</td><td style="max-width:180px;white-space:pre-wrap;">${esc(e.currentTarget || '-')} <span style="font-size:11px;color:#666;">(${esc(statusLabel)})</span></td><td style="max-width:320px;">${versionsHtml}${diffHtml}</td>
      <td>
        <button data-action="mark-retranslate" data-task="${esc(tid)}" data-idx="${esc(e.idx)}" style="font-size:11px;">需重译</button>
        <button data-action="keep-original" data-task="${esc(tid)}" data-idx="${esc(e.idx)}" style="font-size:11px;">保持原文</button>
        <span style="font-size:11px;color:#999;" title="选择版本后自动替换当前译文并删除其他版本">选择即应用</span>
      </td>`;
    tbody.appendChild(tr);
  });
  pager('rtPager', entries.length, pg, (p) => { pageState.retranslate = p; loadRetranslate(); }, pageSizeFor('retranslate'), 'retranslate');

  tbody.querySelectorAll('button[data-action=select-version]').forEach(btn => {
    btn.addEventListener('click', async () => {
      const t = btn.dataset.task;
      const vid = btn.dataset.version;
      try {
        await api('/tasks/' + encodeURIComponent(t) + '/versions/' + vid + '/select', { method: 'POST' });
        showToast('已替换当前译文', 'ok');
      } catch (e) { showToast('选择失败', 'error'); }
      loadRetranslate(t);
      loadReview();
    });
  });
  tbody.querySelectorAll('button[data-action=mark-retranslate]').forEach(btn => {
    btn.addEventListener('click', async () => {
      const t = btn.dataset.task;
      const idx = btn.dataset.idx;
      try {
        await api('/ledger/' + encodeURIComponent(t) + '/' + idx + '/retranslate', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ retranslate: true }) });
        showToast('已标记需重译', 'ok');
      } catch (e) { showToast('标记失败', 'error'); }
      loadRetranslate(t);
      loadReview();
    });
  });
  tbody.querySelectorAll('button[data-action=keep-original]').forEach(btn => {
    btn.addEventListener('click', async () => {
      const t = btn.dataset.task;
      const idx = btn.dataset.idx;
      try {
        const r = await api('/ledger/' + encodeURIComponent(t) + '/' + idx + '/retranslate', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ keepOriginal: true }) });
        if (r && r.error) throw new Error(r.error);
        showToast('已保持原文（无需翻译）', 'ok');
      } catch (e) { showToast('保持原文失败', 'error'); }
      loadRetranslate(t);
      loadReview();
    });
  });
}
document.getElementById('rtLoadBtn').addEventListener('click', () => { pageState.retranslate = 1; loadRetranslate(); });
// init task select on first show
// add rtTaskSelect change handler
document.getElementById('rtTaskSelect').addEventListener('change', () => { pageState.retranslate = 1; loadRetranslate(); });
async function loadArtifacts() {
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
  const page = pageState.artifacts;
  const pageSize = PAGE_SIZE;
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
  pager('artifactsPager', (data.total ?? items.length), page, (pp) => { pageState.artifacts = pp; loadArtifacts(); });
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
      loadArtifacts();
    });
  });
}

async function loadAll() {
  await Promise.all([loadNodes(), loadTasks(), loadGlossary(), loadAudit(), loadLogs(), loadProxy(), loadReview(), loadRetranslate(), loadArtifacts()]);
}

document.getElementById('createTaskBtn').addEventListener('click', async () => {
  const res = await api('/tasks', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ profile: 'default', entries: [
    { idx: 0, source: 'Hello world, welcome to DeepSeek Translate.' },
    { idx: 1, source: 'This is a test sentence for the translation pipeline.' },
    { idx: 2, source: 'Good morning, Alice and Bob.' },
    { idx: 3, source: 'Alice lives in New York, Bob lives in London.' },
    { idx: 4, source: 'DeepSeek provides a Machine Learning model for translation.' },
    { idx: 5, source: 'The API endpoint accepts JSON and returns translated text.' },
    { idx: 6, source: 'Please keep the term "DeepSeek" untranslated.' },
    { idx: 7, source: 'Repeat DeepSeek to test candidate term extraction.' },
    { idx: 8, source: 'Special chars: <>&\"\' and unicode café naïve.' },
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
  if (res && res.id) showToast('任务 ' + res.id + ' 已创建，确认术语后点击「运行」开始翻译', 'ok');
  loadAll();
});


const importUi = {
  panel: () => document.getElementById('importPanel'),
  title: () => document.getElementById('importTitle'),
  stage: () => document.getElementById('importStage'),
  pct: () => document.getElementById('importPct'),
  bar: () => document.getElementById('importBar'),
  detail: () => document.getElementById('importDetail'),
  err: () => document.getElementById('importError'),
  term: () => document.getElementById('importTermStatus'),
  retry: () => document.getElementById('importRetryBtn'),
  dismiss: () => document.getElementById('importDismissBtn'),
  btn: () => document.getElementById('importFileBtn'),
};
let importJob = null; // { taskId, fileName, payload, autoRun, skipTerm, done, failed }

function setImportBusy(busy) {
  const btn = importUi.btn();
  if (btn) { btn.disabled = !!busy; btn.textContent = busy ? '导入中…' : '导入并创建任务'; }
  const input = document.getElementById('importFileInput');
  if (input) input.disabled = !!busy;
}
function showImportPanel(show) {
  const p = importUi.panel();
  if (p) p.style.display = show ? 'block' : 'none';
}
function setImportProgress({ title, stage, pct, detail, error, termStatus, done, failed, showRetry }) {
  showImportPanel(true);
  if (title != null && importUi.title()) importUi.title().textContent = title;
  if (stage != null && importUi.stage()) importUi.stage().textContent = stage;
  if (pct != null) {
    const v = Math.max(0, Math.min(100, pct));
    if (importUi.pct()) importUi.pct().textContent = v.toFixed(0) + '%';
    if (importUi.bar()) { importUi.bar().style.width = v + '%'; importUi.bar().className = 'progress-bar' + (failed ? ' error' : (done ? ' done' : '')); }
  }
  if (detail != null && importUi.detail()) importUi.detail().textContent = detail;
  if (importUi.err()) { importUi.err().style.display = error ? 'block' : 'none'; importUi.err().textContent = error || ''; }
  if (importUi.term()) { importUi.term().style.display = termStatus ? 'block' : 'none'; importUi.term().innerHTML = termStatus || ''; }
  if (importUi.retry()) importUi.retry().style.display = showRetry ? 'inline-block' : 'none';
}
function nextTick() { return new Promise(resolve => setTimeout(resolve, 0)); }
function readFileAsText(file, onProgress) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(reader.error || new Error('文件读取失败'));
    reader.onprogress = (e) => { if (e && e.lengthComputable && onProgress) onProgress(e.loaded, e.total); };
    reader.onload = () => resolve(String(reader.result || ''));
    reader.readAsText(file);
  });
}
function extLower(name) { return String(name || '').toLowerCase(); }
function parseTxtEntries(text) {
  const lines = String(text || '').split(/\r?\n/);
  const entries = [];
  let idx = 0;
  for (let i = 0; i < lines.length; i++) {
    const s = String(lines[i] || '').trim();
    if (!s) continue;
    const parts = s.split('|||');
    if (parts.length >= 2) entries.push({ idx: idx++, source: parts[0].trim(), target: parts.slice(1).join('|||').trim() });
    else {
      const tabParts = s.split('\t');
      if (tabParts.length >= 2) entries.push({ idx: idx++, source: tabParts[0].trim(), target: tabParts.slice(1).join('\t').trim() });
      else entries.push({ idx: idx++, source: s });
    }
  }
  return entries;
}
function normalizeImportedEntries(raw) {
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
async function parseFileToEntries(file) {
  const name = extLower(file.name);
  setImportProgress({ title: '导入：' + file.name, stage: '读取文件', pct: 0, detail: '正在读取文件（' + formatBytes(file.size) + '）…', error: '', termStatus: '', done: false, failed: false, showRetry: false });
  const text = await readFileAsText(file, (loaded, total) => {
    const pct = total ? (loaded / total * 30) : 10;
    setImportProgress({ stage: '读取文件', pct, detail: '正在读取文件：' + formatBytes(loaded) + ' / ' + formatBytes(total) });
  });
  setImportProgress({ stage: '解析文件', pct: 35, detail: '读取完成，正在解析…' });
  await nextTick();
  let entries = [];
  if (name.endsWith('.json')) {
    let obj;
    try { obj = JSON.parse(text); } catch (e) { throw new Error('JSON 解析失败：' + (e && e.message ? e.message : e)); }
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

async function submitImportPayload(payload, fileName) {
  setImportProgress({ stage: '提交任务', pct: 85, detail: '正在提交到后端（条目 ' + (payload.entries ? payload.entries.length : 0) + '）…' });
  const res = await api('/tasks', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
  if (!res || res.error) {
    const err = (res && res.error) ? res.error : '未知错误';
    throw new Error(err + ((res && res.id) ? (' (id=' + res.id + ')') : ''));
  }
  return res;
}

function termStatusHtml(stage, done, failed) {
  if (stage === 'terms') return '<span class="status-badge status-needs_retranslate">术语分析中</span> 正在提取/生成术语…';
  if (stage === 'ledger') return '<span class="status-badge status-retranslated">写入中</span> 术语分析已完成，正在写入账本/队列…';
  if (stage === 'file') return '<span class="status-badge status-retranslated">收尾中</span> 正在写入任务文件…';
  if (done) return '<span class="status-badge status-completed">术语已就绪</span> 术语分析/导入已完成。';
  if (failed) return '<span class="status-badge status-failed">术语分析失败</span> 导入失败，可重试。';
  return '<span class="status-badge status-untranslated">术语待处理</span> 等待后端导入/术语分析…';
}

async function waitForImportCompletion(taskId, opts) {
  const timeoutMs = (opts && opts.timeoutMs) || 10 * 60 * 1000;
  const started = Date.now();
  let lastStage = 'started';
  while (Date.now() - started < timeoutMs) {
    if (importJob && importJob.taskId === taskId && importJob.failed) throw new Error(importJob.error || '导入失败');
    if (importJob && importJob.taskId === taskId && importJob.done) return { ok: true };
    try {
      const tasks = await api('/tasks').catch(() => []);
      const t = Array.isArray(tasks) ? tasks.find(x => String(x.id) === String(taskId)) : null;
      if (t) {
        if (t.status === 'failed') throw new Error('后端导入失败（任务状态 failed）');
        if (t.status !== 'importing') return { ok: true, status: t.status, task: t };
        // poll progress for detail
        const p = await api('/tasks/' + encodeURIComponent(taskId) + '/progress').catch(() => null);
        if (p && p.stage === 'importing' && p.data) {
          const d = p.data;
          const done = Number(d.done || 0);
          const total = Number(d.total || 0);
          const pct = total > 0 ? (90 + (done / total) * 9) : 92;
          lastStage = d.stage || lastStage;
          setImportProgress({ stage: '后端导入', pct, detail: '后端导入中：' + (d.stage || '处理中') + '（' + done + '/' + total + '）', termStatus: termStatusHtml(d.stage, false, false) });
        } else if (p && p.stage === 'imported') {
          return { ok: true, status: 'imported' };
        }
      }
    } catch (e) {
      // keep polling unless clearly failed
      if (String(e && e.message || '').includes('导入失败')) throw e;
    }
    await new Promise(r => setTimeout(r, 1200));
  }
  throw new Error('等待导入完成超时（可稍后在任务列表确认状态后手动运行）');
}

async function runTaskAfterImport(taskId) {
  // only call run when import is truly finished
  setImportProgress({ stage: '启动翻译', pct: 99, detail: '导入完成，正在启动翻译…', termStatus: termStatusHtml('done', true, false) });
  const r = await api('/tasks/' + encodeURIComponent(taskId) + '/run', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ targetLang: 'zh-CN' }) });
  if (r && r.error) throw new Error('启动翻译失败：' + r.error + (r.message ? ('，' + r.message) : ''));
  return r;
}

async function startImportFlow(file, existingPayload) {
  if (importJob && !importJob.done && !importJob.failed) {
    showToast('已有导入任务进行中，请等待完成', 'error');
    return;
  }
  const btn = importUi.btn();
  const skipTerm = document.getElementById('customSkipTerm').checked;
  const base = document.getElementById('newTaskBase').value;
  const serialized = new Date().toISOString().replace(/[-:]/g, '').split('.')[0];
  let payload = existingPayload;
  setImportBusy(true);
  importJob = { taskId: null, fileName: file ? file.name : (payload && payload.fileName) || '', payload: null, autoRun: false, skipTerm, done: false, failed: false, error: null };
  try {
    let entries;
    if (payload && Array.isArray(payload.entries)) {
      entries = payload.entries;
      setImportProgress({ title: '导入：' + (payload.fileName || '重试任务'), stage: '复用解析结果', pct: 80, detail: '复用上次解析结果（' + entries.length + ' 条），准备提交…', error: '', termStatus: termStatusHtml('', false, false), done: false, failed: false, showRetry: false });
    } else {
      entries = await parseFileToEntries(file);
      entries = entries.filter(e => e && e.source && String(e.source).trim().length > 0);
    }
    if (entries.length === 0) throw new Error('未解析到有效词条');
    const effectiveSkipTerm = !!skipTerm || !!base || entries.every(e => !!e.target);
    const name = (file ? file.name : (payload && payload.fileName) || 'import') + '-' + serialized;
    payload = { profile: 'default', entries, skipTermAnalysis: effectiveSkipTerm, fileName: (file ? file.name : (payload && payload.fileName) || 'import.json'), name };
    if (base) payload.baseTaskId = base;
    importJob.payload = payload;
    importJob.skipTerm = effectiveSkipTerm;
    importJob.autoRun = effectiveSkipTerm && !base; // 跳过术语/全已译时导入后自动开始翻译；基于已有任务创建不自动开始，等用户手动点开始翻译
    setImportProgress({ stage: '提交任务', pct: 85, detail: '正在提交任务（' + entries.length + ' 条）…', termStatus: termStatusHtml('started', false, false) });
    const res = await submitImportPayload(payload, payload.fileName);
    importJob.taskId = res.id;
    setImportProgress({ title: '导入：' + payload.fileName, stage: '后端导入', pct: 90, detail: '任务已创建（' + res.id + '），等待后端异步导入/术语分析…', termStatus: termStatusHtml('started', false, false), showRetry: false });
    showToast('任务 ' + res.id + ' 已创建，正在后台导入…', 'ok');
    await loadAll();
    // wait for backend import to finish (WS will also update panel)
    const done = await waitForImportCompletion(res.id, { timeoutMs: 30 * 60 * 1000 });
    importJob.done = true;
    setImportProgress({ stage: '导入完成', pct: 100, detail: '后端导入完成（任务 ' + res.id + '）。' + (importJob.autoRun ? ' 将自动启动翻译。' : ' 请确认术语后点击「开始翻译」。'), termStatus: termStatusHtml('done', true, false), done: true, failed: false, showRetry: false });
    if (importJob.autoRun) {
      try {
        await runTaskAfterImport(res.id);
        showToast('任务 ' + res.id + ' 导入完成并已开始翻译', 'ok');
      } catch (e) {
        // import itself succeeded; run failed separately
        showToast((e && e.message) ? e.message : '启动翻译失败', 'error');
        setImportProgress({ stage: '导入完成', pct: 100, detail: '导入完成，但自动启动翻译失败：' + ((e && e.message) || e) + '。可在任务列表手动点击“开始翻译”。', termStatus: termStatusHtml('done', true, false), done: true, failed: false, showRetry: false });
      }
    } else {
      showToast('任务 ' + res.id + ' 导入完成，可确认术语后开始翻译', 'ok');
    }
    await loadAll();
  } catch (e) {
    const msg = (e && e.message) ? e.message : String(e);
    if (importJob) { importJob.failed = true; importJob.error = msg; }
    setImportProgress({ stage: '失败', pct: 100, detail: '导入失败。', error: msg, termStatus: termStatusHtml('error', false, true), failed: true, done: false, showRetry: true });
    showToast('导入失败：' + msg, 'error');
  } finally {
    setImportBusy(false);
  }
}

document.getElementById('importFileBtn').addEventListener('click', async () => {
  const input = document.getElementById('importFileInput');
  const file = input.files && input.files[0];
  if (!file) { alert('请选择文件'); return; }
  await startImportFlow(file, null);
});
const _importRetry = document.getElementById('importRetryBtn');
if (_importRetry) _importRetry.addEventListener('click', async () => {
  if (!importJob || !importJob.payload) { showToast('没有可重试的导入任务', 'error'); return; }
  // retry by resubmitting the same payload; new task id will be created
  const payload = JSON.parse(JSON.stringify(importJob.payload));
  // refresh name timestamp to avoid duplicate-id conflict
  const serialized = new Date().toISOString().replace(/[-:]/g, '').split('.')[0];
  payload.name = (payload.fileName || 'import') + '-' + serialized;
  await startImportFlow(null, payload);
});
const _importDismiss = document.getElementById('importDismissBtn');
if (_importDismiss) _importDismiss.addEventListener('click', () => { showImportPanel(false); if (importJob) { importJob.dismissed = true; if (importJob.done || importJob.failed) importJob = null; } });
document.getElementById('refreshBtn').addEventListener('click', loadAll);

document.getElementById('proxyEditBtn').addEventListener('click', () => {
  proxyEditing = !proxyEditing;
  const btn = document.getElementById('proxyEditBtn');
  if (btn) btn.textContent = proxyEditing ? '取消编辑' : '编辑';
  loadProxy();
});

const _proxySaveBtn = document.getElementById('proxySaveSettingsBtn');
if (_proxySaveBtn) _proxySaveBtn.addEventListener('click', async () => {
  const refreshIntervalMs = Math.max(60000, (Number(document.getElementById('proxyRefreshIntervalMin').value) || 60) * 60 * 1000);
  const pingIntervalMs = Number(document.getElementById('proxyPingIntervalMs').value);
  const maxProxyRetries = Number(document.getElementById('proxyMaxProxyRetries').value);
  const thresholds = {
    pingDegraded: Number(document.getElementById('pingDegradedThreshold').value),
    pingUnhealthy: Number(document.getElementById('pingUnhealthyThreshold').value),
    pingRemove: Number(document.getElementById('pingRemoveThreshold').value),
    subscriptionFailRemove: Number(document.getElementById('subscriptionFailRemoveThreshold').value),
  };
  const maxActive = Number(document.getElementById('proxyMaxActive').value);
  const _proxyNums = [pingIntervalMs, maxProxyRetries, maxActive, thresholds.pingDegraded, thresholds.pingUnhealthy, thresholds.pingRemove, thresholds.subscriptionFailRemove];
  if (_proxyNums.some((v) => !Number.isFinite(v))) { showToast('代理参数必须是数字', 'error'); return; }
  try {
    const r = await api('/proxy/settings', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ refreshIntervalMs, pingIntervalMs, maxProxyRetries, thresholds, maxActive }) });
    if (r.error) throw new Error(r.error);
    showToast('设置已保存，下次开始翻译时生效', 'ok');
  } catch (e) { showToast('保存失败：' + e.message, 'error'); }
  proxyEditing = false;
  const eb = document.getElementById('proxyEditBtn');
  if (eb) eb.textContent = '编辑';
  await loadProxy();
});

document.getElementById('entryConcurrencySaveBtn')?.addEventListener('click', async () => {
  const v = Number(document.getElementById('entryConcurrency')?.value);
  if (!Number.isFinite(v) || v < 1) { showToast('全局并发数必须是数字', 'error'); return; }
  const r = await api('/settings/entry-concurrency', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ value: v }) }).catch(() => null);
  if (r && r.ok) showToast('全局并发数已保存：' + r.value + '（下次开始翻译时生效）', 'ok'); else showToast('保存失败', 'error');
});
const _artSave = document.getElementById('artifactRetentionSaveBtn');
if (_artSave) _artSave.addEventListener('click', async () => {
  const n = Number(document.getElementById('artifactRetentionDays').value);
  if (!Number.isFinite(n) || n < 1) { showToast('产物保留期必须是数字（天）', 'error'); return; }
  await api('/settings/artifacts', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ retentionDays: n }) }).catch(() => {});
  showToast('产物保留期已保存', 'ok');
  loadArtifacts();
});
const _logSave = document.getElementById('logRetentionSaveBtn');
if (_logSave) _logSave.addEventListener('click', async () => {
  const n = Number(document.getElementById('logRetentionDays').value);
  if (!Number.isFinite(n) || n < 1) { showToast('日志保留期必须是数字（天）', 'error'); return; }
  await api('/settings/logs', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ retentionDays: n }) }).catch(() => {});
  showToast('日志保留期已保存', 'ok');
});
const _logRefresh = document.getElementById('logRefreshBtn');
if (_logRefresh) _logRefresh.addEventListener('click', async () => {
  await api('/logs/refresh', { method: 'POST' }).catch(() => {});
  pageState.logs = 1;
  loadLogs();
});
const _logLoad = document.getElementById('logLoadBtn');
if (_logLoad) _logLoad.addEventListener('click', () => { pageState.logs = 1; loadLogs(); });
const _logDate = document.getElementById('logDate');
if (_logDate) _logDate.addEventListener('change', () => { pageState.logs = 1; loadLogs(); });
const _logSearch = document.getElementById('logSearch');
if (_logSearch) {
  _logSearch.addEventListener('change', () => { pageState.logs = 1; loadLogs(); });
  _logSearch.addEventListener('keydown', (e) => { if (e.key === 'Enter') { pageState.logs = 1; loadLogs(); } });
}
const _logLevel = document.getElementById('logLevel');
if (_logLevel) _logLevel.addEventListener('change', () => { pageState.logs = 1; loadLogs(); });
const _logRealtime = document.getElementById('logRealtime');
if (_logRealtime) _logRealtime.addEventListener('change', () => {
  stopLogsRealtime();
  if (_logRealtime.checked) {
    pageState.logs = 1;
    loadLogs();
    logsRealtimeTimer = setInterval(() => { if (logsRealtimeOn()) loadLogs(); else stopLogsRealtime(); }, 3000);
  } else {
    loadLogs();
  }
});
const _logPageSize = document.getElementById('logPageSize');
if (_logPageSize) _logPageSize.addEventListener('change', () => {
  logsPageSize = Number(_logPageSize.value) || 20;
  pageState.logs = 1;
  loadLogs();
});

// WebSocket 实时推送：接收 progress 消息并刷新视图
try {
  const wsProto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const ws = new WebSocket(wsProto + '//' + location.host + '/ws');
  ws.onmessage = (ev) => {
    try {
      const msg = JSON.parse(ev.data);
      if (msg.type === 'progress') {
        loadAll();
      } else if (msg.type === 'task-progress') {
        // 兼容旧字段：若后端仍广播 task-progress，显示简单进度（仅导入进行中才更新面板；导入完成后的翻译进度不得再弹出导入面板）
        if (importJob && !importJob.done && !importJob.failed && !importJob.dismissed && msg.id && String(msg.id) === String(importJob.taskId)) {
          const done = Number(msg.done || 0);
          const total = Number(msg.total || 0);
          const pct = total > 0 ? (90 + (done / total) * 9) : 92;
          setImportProgress({ stage: '后端导入', pct, detail: '后端导入中：' + done + '/' + total, termStatus: termStatusHtml('ledger', false, false) });
        }
        loadAll();
      } else if (msg.type === 'task-import-progress') {
        // 后端合同：{type:'task-import-progress', id, stage, done, total}
        if (importJob && !importJob.done && !importJob.failed && !importJob.dismissed && msg.id && String(msg.id) === String(importJob.taskId)) {
          const done = Number(msg.done || 0);
          const total = Number(msg.total || 0);
          const stage = msg.stage || '处理中';
          const pct = total > 0 ? (90 + (done / total) * 9) : (stage === 'started' ? 90 : 92);
          const label = importStageZh(stage);
          const termHtml = termStatusHtml(stage, false, false);
          setImportProgress({
            title: '导入：' + (importJob.fileName || msg.id),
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
      } else if (msg.type === 'task-imported') {
        if (importJob && !importJob.done && !importJob.wsImported && msg.id && String(msg.id) === String(importJob.taskId)) {
          // 仅更新可见状态；完成收尾/自动启动由 startImportFlow 统一处理，避免重复 toast/重复 run
          importJob.wsImported = true;
          const terms = (msg.terms != null) ? msg.terms : null;
          const termMsg = (terms === 0)
            ? '术语分析完成（0 条候选；纯中文源可能无候选，属预期）'
            : (terms != null ? ('术语分析完成（候选 ' + terms + ' 条）') : '术语分析完成');
          setImportProgress({
            stage: '导入完成',
            pct: 100,
            detail: '后端导入完成（任务 ' + msg.id + '）。' + (importJob.autoRun ? ' 正在启动翻译…' : ' 请确认术语后点击“开始翻译”。'),
            termStatus: '<span class="status-badge status-completed">术语已就绪</span> ' + esc(termMsg) + (msg.noTranslation ? ('；无需翻译 ' + msg.noTranslation + ' 条') : ''),
            done: true,
            failed: false,
            showRetry: false,
          });
        }
        loadAll();
      } else if (msg.type === 'task-import-error') {
        if (importJob && !importJob.done && msg.id && String(msg.id) === String(importJob.taskId)) {
          // 标记失败供轮询/主流程感知；UI 立即反馈
          importJob.failed = true;
          importJob.error = msg.error || '导入失败';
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
        loadAll();
      } else if (msg.type === 'glossary-retranslate-done') {
        showToast('已标记 ' + (msg.count ?? 0) + ' 条受影响词条需重译（术语：' + (msg.term || '') + '）', 'ok');
      } else if (msg.type === 'task-term-done') {
        // t3 合同：task-term-done (含 terms=0; 纯中文源 candidates 为 0 系用户拍板不做CJK提取)
        if (importJob && !importJob.done && !importJob.failed && !importJob.dismissed && msg.id && String(msg.id) === String(importJob.taskId)) {
          const terms = (msg.terms != null) ? Number(msg.terms) : null;
          const note = (terms === 0)
            ? '术语生成完成：0 条候选（纯中文源候选为 0 属预期，不做 CJK 提取）'
            : ('术语生成完成：' + terms + ' 条');
          setImportProgress({ termStatus: '<span class="status-badge status-completed">术语完成</span> ' + esc(note) });
        }
        showToast('术语分析完成' + (msg.id ? ('：' + msg.id) : '') + ((msg.terms != null) ? ('（' + msg.terms + ' 条）') : ''), 'ok');
        // 导入中的术语完成不重建列表（task-imported 时统一刷新一次）；手动重分析则立即刷新
        if (!(importJob && !importJob.done && !importJob.failed && !importJob.dismissed && msg.id && String(msg.id) === String(importJob.taskId))) loadAll();
      } else if (msg.type === 'task-term-error') {
        if (importJob && !importJob.done && !importJob.failed && !importJob.dismissed && msg.id && String(msg.id) === String(importJob.taskId)) {
          const err = msg.error || msg.message || '术语分析失败';
          setImportProgress({ termStatus: '<span class="status-badge status-failed">术语失败</span> ' + esc(String(err)) });
        }
        showToast('术语分析失败：' + (msg.error || msg.message || '未知错误'), 'error');
        loadAll();
      } else if (msg.type === 'task-created' || msg.type === 'task-deleted' || msg.type.startsWith('task-')) {
        loadAll();
      }
    } catch {}
  };
  ws.onclose = () => {
    // 断线/漏事件时提示刷新，避免静默不同步
    const banner = document.getElementById('wsBanner');
    if (banner) banner.style.display = 'block';
  };
} catch {}

loadAll();
// 仅作兜底（WS 断线/漏事件时），避免频繁全量重建 DOM 影响编辑
setInterval(loadAll, 30000);
