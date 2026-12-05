import Fastify from 'fastify';
import websocket from '@fastify/websocket';
import { createStorage } from '../../infrastructure/storage/storage.js';

const UI_HTML = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8"/>
<title>Translate System</title>
<style>
body{font-family:system-ui,sans-serif;margin:0;background:#f5f7fa;color:#222}
header{background:#1f2937;color:#fff;padding:12px 20px}
main{padding:20px;max-width:1100px;margin:0 auto}
section{background:#fff;border-radius:8px;padding:16px;margin-bottom:16px;box-shadow:0 1px 3px rgba(0,0,0,.08)}
h2{margin-top:0}
table{width:100%;border-collapse:collapse}
th,td{padding:8px;border-bottom:1px solid #eee;text-align:left;font-size:13px}
button{padding:4px 10px;margin:2px;cursor:pointer}
.status{display:inline-block;padding:2px 8px;border-radius:4px;font-size:12px}
.ok{background:#d1fae5;color:#065f46}
.fail{background:#fee2e2;color:#991b1b}
</style>
</head>
<body>
<header><h1>Translate System 管理面板</h1></header>
<main>
<section>
<h2>节点管理</h2>
<table id="nodes"><thead><tr><th>ID</th><th>类型</th><th>启用</th><th>最大字符</th><th>批量</th><th>成人</th><th>操作</th></tr></thead><tbody></tbody></table>
</section>
<section>
<h2>任务列表</h2>
<table id="tasks"><thead><tr><th>ID</th><th>Profile</th><th>状态</th><th>创建时间</th></tr></thead><tbody></tbody></table>
<button onclick="createTask()">创建示例任务</button>
</section>
<section>
<h2>术语管理</h2>
<table id="glossary"><thead><tr><th>术语</th><th>类型</th><th>译文</th><th>操作</th></tr></thead><tbody></tbody></table>
</section>
<section>
<h2>调试开关</h2>
<label><input type="checkbox" id="debugToggle" onchange="toggleDebug(this.checked)"/> 启用调试卡点</label>
</section>
<section>
<h2>审计日志</h2>
<pre id="audit" style="max-height:200px;overflow:auto;font-size:12px"></pre>
</section>
</main>
<script>
async function api(p, opts){ const r = await fetch(p, opts); return r.json(); }
async function loadNodes(){
  const nodes = await api('/nodes');
  const tb = document.querySelector('#nodes tbody');
  tb.innerHTML = nodes.map(function(n){ return '<tr>'
    + '<td>' + n.id + '</td><td>' + n.type + '</td>'
    + '<td><span class="status ' + (n.enabled?'ok':'fail') + '">' + (n.enabled?'启用':'禁用') + '</span></td>'
    + '<td>' + n.max_chars + '</td><td>' + (n.batch?'是':'否') + '</td><td>' + (n.adult?'是':'否') + '</td>'
    + '<td><button onclick="toggleNode(\\'' + n.id + '\\',' + (!n.enabled) + ')">' + (n.enabled?'禁用':'启用') + '</button></td>'
    + '</tr>'; }).join('');
}
async function toggleNode(id, enabled){
  await api('/nodes/'+id+'/enabled',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({enabled})});
  loadNodes();
}
async function loadTasks(){
  const tasks = await api('/tasks');
  const tb = document.querySelector('#tasks tbody');
  tb.innerHTML = tasks.map(function(t){ return '<tr><td>' + t.id + '</td><td>' + t.profile + '</td><td>' + t.status + '</td><td>' + new Date(t.created_at).toLocaleString() + '</td></tr>'; }).join('');
}
async function createTask(){
  await api('/tasks',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({profile:'default'})});
  loadTasks();
}
async function loadAudit(){
  const a = await api('/audit');
  document.getElementById('audit').textContent = a.map(function(x){ return '[' + new Date(x.ts).toLocaleString() + '] ' + x.actor + ' ' + x.action + ' ' + (x.target||''); }).join('\\n');
}
async function loadGlossary(){
  const g = await api('/glossary');
  const tb = document.querySelector('#glossary tbody');
  if (tb) tb.innerHTML = (g||[]).map(function(x){ return '<tr><td>'+x.term+'</td><td>'+x.kind+'</td><td>'+(x.target||'')+'</td><td>-</td></tr>'; }).join('');
}
async function toggleDebug(enabled){
  await api('/debug',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({enabled})});
}
loadNodes(); loadTasks(); loadAudit(); loadGlossary();
setInterval(function(){ loadTasks(); loadAudit(); }, 5000);
</script>
</body>
</html>`;

export async function buildServer(dbPath: string) {
  const app = Fastify({ logger: false });
  await app.register(websocket);
  const storage = createStorage(dbPath);

  const tokens = new Set<string>();
  const authEnabled = process.env.AUTH_ENABLED === 'true';
  app.post('/auth/login', async (req) => {
    const body = req.body as any;
    if (body?.username === (process.env.ADMIN_USER ?? 'admin') && body?.password === (process.env.ADMIN_PASS ?? 'admin')) {
      const t = Math.random().toString(36).slice(2) + Date.now().toString(36);
      tokens.add(t);
      return { token: t };
    }
    return { error: 'invalid credentials' };
  });
  app.addHook('preHandler', async (req, reply) => {
    if (!authEnabled) return;
    if (req.url === '/health' || req.url === '/ui' || req.url === '/auth/login') return;
    const auth = req.headers.authorization ?? '';
    const t = auth.replace(/^Bearer\s+/i, '');
    if (!tokens.has(t)) { reply.code(401).send({ error: 'unauthorized' }); }
  });

  app.get('/health', async () => ({ ok: true }));
  app.get('/ui', async (_req, reply) => { reply.type('text/html').send(UI_HTML); });
  app.get('/app', async (_req, reply) => {
    try {
      const fs = await import('node:fs');
      const html = fs.readFileSync('dist-web/index.html', 'utf8');
      reply.type('text/html').send(html);
    } catch { reply.code(404).send({ error: 'web app not built; run pnpm build:web' }); }
  });

  app.get('/tasks', async () => storage.db.prepare('SELECT * FROM tasks').all());
  app.get('/tasks/:id/progress', async (req) => {
    const { id } = req.params as any;
    try { return storage.db.prepare('SELECT stage, data FROM checkpoint WHERE task_id=?').get(id) ?? { stage: 'none', data: null }; }
    catch { return { stage: 'none', data: null }; }
  });
  app.delete('/tasks/:id', async (req) => {
    const { id } = req.params as any;
    // forced export: write translated entries to output file before delete
    const rows = storage.db.prepare('SELECT idx, source_hash, target, ok FROM ledger WHERE task_id=?').all(id) as any[];
    const exported = rows.filter(r => r.target && r.ok);
    try {
      const fs = await import('node:fs');
      fs.mkdirSync('data/output', { recursive: true });
      fs.writeFileSync(`data/output/${id}.json`, JSON.stringify(exported, null, 2));
    } catch {}
    storage.db.prepare('DELETE FROM tasks WHERE id=?').run(id);
    storage.db.prepare('DELETE FROM queue WHERE task_id=?').run(id);
    storage.db.prepare('DELETE FROM ledger WHERE task_id=?').run(id);
    storage.db.prepare('DELETE FROM checkpoint WHERE task_id=?').run(id);
    broadcast({ type: 'task-deleted', id });
    return { ok: true, exported: exported.length };
  });
  for (const action of ['pause', 'resume', 'cancel']) {
    app.post(`/tasks/:id/${action}`, async (req) => {
      const { id } = req.params as any;
      const status = action === 'pause' ? 'paused' : action === 'cancel' ? 'cancelled' : 'running';
      storage.db.prepare('UPDATE tasks SET status=?, updated_at=? WHERE id=?').run(status, Date.now(), id);
      broadcast({ type: `task-${action}`, id });
      return { ok: true };
    });
  }
  app.post('/tasks', async (req) => {
    const body = req.body as any;
    const id = `task-${Date.now()}`;
    storage.db.prepare('INSERT INTO tasks (id, profile, status, created_at, updated_at) VALUES (?,?,?,?,?)')
      .run(id, body?.profile ?? 'default', 'pending', Date.now(), Date.now());
    broadcast({ type: 'task-created', id });
    return { id };
  });
  app.get('/nodes', async () => storage.db.prepare('SELECT * FROM nodes').all());
  app.post('/nodes/:id/enabled', async (req) => {
    const { id } = req.params as any;
    const body = req.body as any;
    storage.db.prepare('UPDATE nodes SET enabled=? WHERE id=?').run(body?.enabled ? 1 : 0, id);
    return { ok: true };
  });
  app.get('/audit', async () => storage.db.prepare('SELECT * FROM audit_log ORDER BY ts DESC LIMIT 100').all());
  app.get('/logs', async () => {
    try {
      const fs = await import('node:fs');
      const content = fs.readFileSync(process.env.LOG_PATH ?? 'data/daemon.log', 'utf8');
      return content.split('\n').slice(-100);
    } catch { return []; }
  });
  app.get('/glossary', async () => { try { return storage.db.prepare('SELECT * FROM glossary').all(); } catch { return []; } });
  app.post('/debug', async (req) => {
    const body = req.body as any;
    process.env.DEBUG_MODE = body?.enabled ? 'true' : 'false';
    return { enabled: body?.enabled ?? false };
  });

  const wsClients = new Set<any>();
  app.register(async (fastify) => {
    fastify.get('/ws', { websocket: true }, (conn) => {
      wsClients.add(conn.socket);
      conn.socket.send(JSON.stringify({ type: 'hello' }));
      conn.socket.on('close', () => wsClients.delete(conn.socket));
    });
  });
  const broadcast = (msg: any) => {
    const data = JSON.stringify(msg);
    for (const s of wsClients) { try { s.send(data); } catch {} }
  };
  // hook into task creation
  const origPostTasks = app.post.bind(app);
  // emit on new task via wrapping not needed; broadcast manually in route:
  // (already handled below by editing route)

  app.addHook('onClose', async () => { storage.close(); });
  return app;
}

const isMain = process.argv[1] && import.meta.url.endsWith(process.argv[1].replace(/\\/g, '/').split('/').pop()!);
if (isMain) {
  const port = Number(process.env.PORT ?? 3000);
  buildServer(process.env.DB_PATH ?? 'data/translate.sqlite').then(app => {
    app.listen({ port, host: '0.0.0.0' }).then(() => {
      console.log(`daemon listening on ${port}; UI at http://localhost:${port}/ui`);
    });
  });
}
