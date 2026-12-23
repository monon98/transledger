import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';

export function registerStaticWeb(app: FastifyInstance): void {
  const moduleRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
  const distWebRoot = existsSync(path.join(process.cwd(), 'dist-web'))
    ? path.join(process.cwd(), 'dist-web')
    : path.join(moduleRoot, 'dist-web');
  const serveWeb = async (_req: FastifyRequest, reply: FastifyReply) => {
    for (const p of [path.join(distWebRoot, 'index.html')]) {
      try { const html = await readFile(p, 'utf8'); reply.type('text/html').send(html); return; } catch { /* try next */ }
    }
    reply.code(404).send({ error: 'web app not found' });
  };
  app.get('/', { schema: { tags: ['认证与系统'], summary: '跳转到 Web 管理界面', description: '302 重定向到 /ui。' } }, async (_req: FastifyRequest, reply: FastifyReply) => {
    reply.redirect('/ui', 302);
  });
  const webPageSchema = { tags: ['认证与系统'], summary: 'Web 管理界面', description: '返回 dist-web/index.html；未构建前端时 404 {error:\'web app not found\'}。' };
  app.get('/ui', { schema: webPageSchema }, serveWeb);
  app.get('/app', { schema: { ...webPageSchema, summary: 'Web 管理界面（兼容入口）' } }, serveWeb);
  app.get('/web/*', { schema: { tags: ['认证与系统'], summary: 'Web 静态资源', description: '按路径返回 dist-web 下的前端资源，支持 ETag 与 304。', params: { type: 'object', properties: { '*': { type: 'string', description: '静态资源在 dist-web 下的相对路径' } } } } }, async (req: FastifyRequest<{ Params: { '*': string } }>, reply: FastifyReply) => {
    const rel = String((req.params as { '*': string })['*'] || '').replace(/\.\./g, '');
    const webRoot = distWebRoot;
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
