import path from 'node:path';
import { readFile } from 'node:fs/promises';

export function registerStaticWeb(app: any): void {
  const serveWeb = async (_req: any, reply: any) => {
    for (const p of ['web/index.html', 'dist-web/index.html']) {
      try { const html = await readFile(p, 'utf8'); reply.type('text/html').send(html); return; } catch { /* try next */ }
    }
    reply.code(404).send({ error: 'web app not found' });
  };
  app.get('/ui', serveWeb);
  app.get('/app', serveWeb);
  app.get('/web/*', async (req: any, reply: any) => {
    const rel = String((req.params as { '*': string })['*'] || '').replace(/\.\./g, '');
    const webRoot = path.resolve(process.cwd(), 'web');
    const fp = path.resolve(webRoot, rel);
    if (fp !== webRoot && !fp.startsWith(webRoot + path.sep)) {
      reply.code(404).send({ error: 'not found' });
      return;
    }
    try {
      const { stat } = await import('node:fs/promises');
      const st = await stat(fp);
      const etag = `"${st.size}-${Math.trunc(st.mtimeMs)}"`;
      const inm = req.headers['if-none-match'];
      reply.header('ETag', etag);
      reply.header('Cache-Control', 'public, max-age=3600');
      reply.header('Last-Modified', new Date(st.mtimeMs).toUTCString());
      if (inm && String(inm) === etag) { reply.code(304).send(); return; }
      const data = await readFile(fp);
      const ext = path.extname(fp).toLowerCase();
      const type = ext === '.css' ? 'text/css' : ext === '.js' ? 'application/javascript' : ext === '.html' ? 'text/html' : ext === '.json' ? 'application/json' : 'application/octet-stream';
      reply.type(type).send(data);
    } catch {
      reply.code(404).send({ error: 'not found' });
    }
  });
}
