import Fastify from 'fastify';
import websocket from '@fastify/websocket';
import { createStorage } from '../../infrastructure/storage/storage.js';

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
  const serveWeb = async (_req: any, reply: any) => {
    try {
      const fs = await import('node:fs');
      const html = fs.readFileSync('dist-web/index.html', 'utf8');
      reply.type('text/html').send(html);
    } catch { reply.code(404).send({ error: 'web app not built; run pnpm build:web' }); }
  };
  app.get('/ui', serveWeb);
  app.get('/app', serveWeb);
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
  app.post('/nodes/:id', async (req) => {
    const { id } = req.params as any;
    const body = req.body as any;
    const fields: string[] = [];
    const vals: any[] = [];
    if (body?.maxChars !== undefined) { fields.push('max_chars=?'); vals.push(body.maxChars); }
    if (body?.batch !== undefined) { fields.push('batch=?'); vals.push(body.batch ? 1 : 0); }
    if (body?.adult !== undefined) { fields.push('adult=?'); vals.push(body.adult ? 1 : 0); }
    if (body?.enabled !== undefined) { fields.push('enabled=?'); vals.push(body.enabled ? 1 : 0); }
    if (fields.length) {
      vals.push(id);
      storage.db.prepare(`UPDATE nodes SET ${fields.join(',')} WHERE id=?`).run(...vals);
    }
    return { ok: true };
  });
  app.post('/glossary/:term', async (req) => {
    const { term } = req.params as any;
    const body = req.body as any;
    storage.db.prepare(`INSERT INTO glossary (term, kind, target, created_at) VALUES (?,?,?,?)
      ON CONFLICT(term) DO UPDATE SET kind=excluded.kind, target=excluded.target`).run(term, body?.kind ?? 'candidate', body?.target ?? null, Date.now());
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
