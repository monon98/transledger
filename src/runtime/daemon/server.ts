import Fastify from 'fastify';
import websocket from '@fastify/websocket';
import { createStorage } from '../../infrastructure/storage/storage.js';

export async function buildServer(dbPath: string) {
  const app = Fastify({ logger: true });
  await app.register(websocket);
  const storage = createStorage(dbPath);

  app.get('/health', async () => ({ ok: true }));

  app.get('/tasks', async () => {
    return storage.db.prepare('SELECT * FROM tasks').all();
  });

  app.post('/tasks', async (req) => {
    const body = req.body as any;
    const id = `task-${Date.now()}`;
    storage.db.prepare('INSERT INTO tasks (id, profile, status, created_at, updated_at) VALUES (?,?,?,?,?)')
      .run(id, body?.profile ?? 'default', 'pending', Date.now(), Date.now());
    return { id };
  });

  app.get('/nodes', async () => {
    return storage.db.prepare('SELECT * FROM nodes').all();
  });

  app.post('/nodes/:id/enabled', async (req) => {
    const { id } = req.params as any;
    const body = req.body as any;
    storage.db.prepare('UPDATE nodes SET enabled=? WHERE id=?').run(body?.enabled ? 1 : 0, id);
    return { ok: true };
  });

  app.get('/audit', async () => {
    return storage.db.prepare('SELECT * FROM audit_log ORDER BY ts DESC LIMIT 100').all();
  });

  app.register(async (fastify) => {
    fastify.get('/ws', { websocket: true }, (conn) => {
      conn.socket.send(JSON.stringify({ type: 'hello' }));
      conn.socket.on('message', (msg: any) => {
        conn.socket.send(JSON.stringify({ type: 'echo', data: msg.toString() }));
      });
    });
  });

  app.addHook('onClose', async () => { storage.close(); });
  return app;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const port = Number(process.env.PORT ?? 3000);
  buildServer(process.env.DB_PATH ?? 'data/translate.sqlite').then(app => {
    app.listen({ port, host: '0.0.0.0' }).then(() => {
      console.log(`daemon listening on ${port}`);
    });
  });
}
